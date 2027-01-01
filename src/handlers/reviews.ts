// The review channel check: some people post their review in a Discord channel
// and never fill in their doc. This lists who has an empty doc and whether they
// have posted there. It looks at who posted and when, never at what was said
// (so the privileged Message Content intent is not needed).

import type { EventRow, RecoRow } from '../types';
import { dapi, DiscordApiError, editOriginal, followUp, respond } from '../discord';
import { driveFileMeta } from '../google';
import { activeRecos, loadRecos, orderedSignups, recosOf } from '../db';
import { chunkLines, now, parseIdList, ts, truncate } from '../util';
import { bg, HCtx, repaint, stale } from './common';

/** 100 messages each. Bounded by the Workers 50-subrequest budget. */
const MAX_PAGES = 30;

/** Discord ids carry their creation time. */
const DISCORD_EPOCH_MS = 1420070400000n;
const snowflakeAt = (seconds: number) => String((BigInt(seconds) * 1000n - DISCORD_EPOCH_MS) << 22n);
const snowflakeTime = (id: string) => Number(((BigInt(id) >> 22n) + DISCORD_EPOCH_MS) / 1000n);

/**
 * From launch to the end of reviews: the deadline, or the close if that came
 * first. An exchange that launched or closed before those times were recorded
 * is dated from a review doc (made at launch) and the gallery (posted at close).
 */
async function reviewWindow(
  c: HCtx, e: EventRow, recos: RecoRow[],
): Promise<{ since: number; until: number }> {
  let since = e.launched_at ?? null;
  const doc = since === null ? recos.find((r) => r.doc_id) : undefined;
  if (doc) {
    const meta = await driveFileMeta(c.env, c.guild, doc.doc_id!).catch(() => null);
    if (meta?.createdTime) since = Math.floor(Date.parse(meta.createdTime) / 1000);
  }
  // Last resort: the first pick, which is a little before launch.
  since ??= recos.length ? Math.min(...recos.map((r) => r.created_at)) : e.created_at;

  const gallery = parseIdList(e.gallery_msg_ids)[0];
  const closed = e.closed_at ?? (gallery ? snowflakeTime(gallery) : now());
  return { since, until: Math.min(closed, e.review_deadline ?? closed) };
}

interface ChannelMessage { id: string; timestamp: string; author: { id: string } }

const checkable = (e: EventRow | null): e is EventRow =>
  !!e && (e.state === 'RUNNING' || e.state === 'CLOSING' || e.state === 'REVEALED');

/** [channel select] on the manager panel. */
export async function setReviewChannel(c: HCtx): Promise<Response> {
  const channel = c.i.data?.values?.[0];
  if (!checkable(c.event) || !channel) return stale(c);
  await c.env.DB.prepare('UPDATE guilds SET review_channel_id = ?1 WHERE guild_id = ?2')
    .bind(channel, c.guild.guild_id).run();
  c.guild.review_channel_id = channel;
  bg(c, async () => {
    await repaint(c);
    await editOriginal(c.env, c.i.token, {
      content: `📮 Review channel set to <#${channel}>. The bot needs **View Channel** and **Read Message History** there.`,
    });
  });
  return respond.deferEphemeral();
}

/** [🔎 Check Reviews] */
export async function checkReviews(c: HCtx): Promise<Response> {
  const e = c.event;
  if (!checkable(e)) return stale(c);
  const channel = c.guild.review_channel_id;
  if (!channel) {
    return respond.ephemeral({ content: '📮 Pick the review channel first, in the menu on the manager panel.' });
  }
  bg(c, async () => {
    const lines = await report(c, e, channel);
    const [first, ...rest] = chunkLines(lines, 1900, 40);
    await editOriginal(c.env, c.i.token, { content: first, allowed_mentions: { parse: [] } });
    for (const content of rest) {
      await followUp(c.env, c.i.token, { content, allowed_mentions: { parse: [] } });
    }
  });
  return respond.deferEphemeral();
}

async function report(c: HCtx, e: EventRow, channel: string): Promise<string[]> {
  const all = await orderedSignups(c.env, e.event_id);
  const recos = await loadRecos(c.env, e.event_id);
  const missing = all
    .map((s) => ({ s, empty: activeRecos(recosOf(recos, s.signup_id)).filter((r) => !r.wrote) }))
    .filter((m) => m.empty.length > 0);
  if (missing.length === 0) return ['📮 No empty review docs — everyone has written something.'];

  const { since, until } = await reviewWindow(c, e, [...recos.values()].flat());

  const posts = new Map<string, { count: number; latest: string }>();
  // Start at the end of the window, so later chatter costs no pages.
  let before = snowflakeAt(until + 1);
  let complete = false;
  try {
    for (let page = 0; page < MAX_PAGES && !complete; page++) {
      // Newest first.
      const batch = await dapi<ChannelMessage[]>(
        c.env, 'GET', `/channels/${channel}/messages?limit=100&before=${before}`);
      for (const m of batch) {
        const at = Date.parse(m.timestamp) / 1000;
        if (at < since) { complete = true; break; }
        if (at > until) continue;
        const p = posts.get(m.author.id);
        if (p) p.count++;
        else posts.set(m.author.id, { count: 1, latest: m.id });
      }
      if (batch.length < 100) complete = true;
      else before = batch[batch.length - 1]!.id;
    }
  } catch (err) {
    if (!(err instanceof DiscordApiError && (err.status === 403 || err.status === 404))) throw err;
    return [`⚠ I can't read <#${channel}>. Give the bot **View Channel** and **Read Message History** there, or pick another channel.`];
  }

  const synced = Math.max(0, ...missing.flatMap((m) => m.empty.map((r) => r.synced_at ?? 0)));
  const lines = [
    `📮 **Empty review docs vs. <#${channel}>** `,
    `Counting posts from ${ts(since)} to ${ts(until)}.`,
    synced ? `Docs last checked ${ts(synced, 'R')}.` : 'Docs not checked yet — press 🔄 Refresh first.',
  ];
  for (const { s, empty } of missing) {
    const p = posts.get(s.user_id);
    const titles = empty.map((r) => truncate(r.title ?? '?', 60)).join(', ');
    const posted = p
      ? `✅ posted ${p.count} message${p.count > 1 ? 's' : ''} ([latest](https://discord.com/channels/${c.guild.guild_id}/${channel}/${p.latest}))`
      : complete ? '❌ nothing posted' : '❔ nothing in the messages searched';
    lines.push(`• **${s.display_name}** — ${posted} — empty: ${titles}`);
  }
  if (!complete) lines.push(`⚠ Only the last ${MAX_PAGES * 100} messages of that period were searched.`);
  return lines;
}
