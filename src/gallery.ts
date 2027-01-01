// The public reveal gallery (§6.4): posted by the close job, and edited in
// place when someone changes a rating after the reveal.

import type { Env, EventRow, GuildRow, RecoRow, SignupRow } from './types';
import { deleteMessage, DiscordApiError, editMessage, embed, postMessage } from './discord';
import { ratingLine } from './cards';
import { activeRecos, loadRecos, orderedSignups, recosOf, type RecoMap } from './db';
import { buildLoops, chunkLines, now, parseIdList } from './util';

/** The gallery as message payloads, in posting order. */
export function galleryMessages(
  event: EventRow, all: SignupRow[], recos: RecoMap,
): Array<Record<string, unknown>> {
  // One section per loop (§6.4): "**Loop 1** (10)" then one line per member in
  // block order; single-group events get one untitled section.
  const loops = buildLoops(all.map((s) => s.group_no));
  const multi = loops.groups.size > 1;
  const lines: string[] = [];
  for (const [g, members] of loops.groups) {
    if (multi) lines.push(`**Loop ${g}** (${members.length})`);
    for (const i of members) {
      const s = all[i]!;
      const santa = all[loops.santa[i]!]!;
      // "🎁 J (@J) was the Secret Santa of rabbit (@rabbit)" + one bullet per
      // anime, carrying rabbit's rating and their review link.
      lines.push(
        `🎁 **${santa.display_name}** (<@${santa.user_id}>) was the Secret Santa of ` +
        `**${s.display_name}** (<@${s.user_id}>)`,
      );
      const picks = activeRecos(recosOf(recos, s.signup_id));
      lines.push(...(picks.length ? picks.map((r) => ratingLine(s, r)) : ['• —']));
    }
  }
  // ≤20 lines per embed, ≤10 embeds per message (§6.4), and ≤6000 total embed
  // chars per message; mentions inside embeds don't ping.
  const batches: string[][] = [];
  let used = 0;
  for (const d of chunkLines(lines, 3900, 20)) {
    const batch = batches[batches.length - 1];
    if (!batch || batch.length >= 10 || used + d.length > 5500) {
      batches.push([d]);
      used = d.length;
    } else {
      batch.push(d);
      used += d.length;
    }
  }
  return batches.map((batch, i) => ({
    content: i === 0 ? `🎉 **${event.topic}** — the full loop, revealed:` : '',
    embeds: batch.map((d) => embed({ description: d })),
  }));
}

/**
 * Bring the posted gallery up to date. A message someone deleted stays deleted.
 * Longer ratings can push the text into one more message (or one fewer), so
 * the stored id list is kept in step for Abort's teardown.
 */
export async function refreshGallery(env: Env, guild: GuildRow, event: EventRow): Promise<void> {
  const channel = guild.participant_channel_id;
  const ids = parseIdList(event.gallery_msg_ids);
  if (!channel || ids.length === 0) return;
  const all = await orderedSignups(env, event.event_id);
  const payloads = galleryMessages(event, all, await loadRecos(env, event.event_id));
  const gone = (e: unknown) => {
    if (!(e instanceof DiscordApiError && e.status === 404)) throw e;
  };

  const kept: string[] = [];
  for (let i = 0; i < Math.max(ids.length, payloads.length); i++) {
    const id = ids[i];
    const payload = payloads[i];
    if (id && payload) {
      await editMessage(env, channel, id, payload).catch(gone);
      kept.push(id);
    } else if (id) {
      await deleteMessage(env, channel, id).catch(gone);
    } else {
      kept.push((await postMessage(env, channel, payload)).id);
    }
  }
  if (kept.join() !== ids.join()) {
    await env.DB.prepare('UPDATE events SET gallery_msg_ids = ?1, updated_at = ?2 WHERE event_id = ?3')
      .bind(JSON.stringify(kept), now(), event.event_id).run();
  }
}
