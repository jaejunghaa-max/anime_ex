// 🧪 Taste Test, on the participant panel. Each member links their own list;
// only people who linked one can be compared, and the result is private. It
// never reads who is anyone's Secret Santa.

import { btn, editOriginal, modalText, respond, row, Style } from '../discord';
import { modalFields } from '../types';
import { compareTastes, Match } from '../taste/compare';
import { fetchList, ListRef, listLink, parseListLink, SITE_NAMES, Site, TasteList } from '../taste/lists';
import { truncate } from '../util';
import { bg, HCtx } from './common';

async function linkOf(c: HCtx, userId: string): Promise<ListRef | null> {
  return c.env.DB.prepare('SELECT site, username FROM list_links WHERE guild_id = ?1 AND user_id = ?2')
    .bind(c.guild.guild_id, userId).first<{ site: Site; username: string }>();
}

function view(mine: ListRef | null, body?: string): Record<string, unknown> {
  const intro = mine
    ? `Your list: **${mine.username}** on ${SITE_NAMES[mine.site]}. Pick someone to compare with.`
    : 'Link your MyAnimeList or AniList account to compare tastes with other members.';
  return {
    content: `🧪 **Taste Test**\n${body ?? `${intro}\nMembers can compare with you once your list is linked.`}`,
    components: [
      ...(mine ? [row({ type: 5, custom_id: 'ax:taste_with', placeholder: 'Compare with…', min_values: 1, max_values: 1 })] : []),
      row(btn('ax:taste_link', mine ? 'Change my list' : 'Link my list', Style.PRIMARY)),
    ],
    allowed_mentions: { parse: [] },
  };
}

/** [🧪 Taste Test] */
export async function showTaste(c: HCtx): Promise<Response> {
  return respond.ephemeral(view(await linkOf(c, c.userId)));
}

export async function linkModal(c: HCtx): Promise<Response> {
  const mine = await linkOf(c, c.userId);
  // Suggest the link from their latest sign-up; they still have to save it.
  const signup = mine ? null : await c.env.DB.prepare(
    `SELECT s.list_url FROM signups s JOIN events e ON e.event_id = s.event_id
     WHERE e.guild_id = ?1 AND s.user_id = ?2 ORDER BY s.updated_at DESC LIMIT 1`,
  ).bind(c.guild.guild_id, c.userId).first<{ list_url: string }>();
  const suggested = mine ?? parseListLink(signup?.list_url ?? '');
  return respond.modal('axm:taste_save', 'Link your anime list', [
    modalText('link', 'Your MAL or AniList link', {
      value: suggested ? listLink(suggested) : '', max: 200,
      placeholder: 'https://myanimelist.net/profile/yourname',
      description: 'Your list must be public.',
    }),
  ]);
}

export async function linkSubmit(c: HCtx): Promise<Response> {
  const ref = parseListLink(modalFields(c.i.data?.components).get('link') ?? '');
  if (!ref) {
    return respond.ephemeral({ content: '⚠ Paste your profile link from myanimelist.net or anilist.co.' });
  }
  await c.env.DB.prepare(
    `INSERT INTO list_links (guild_id, user_id, site, username) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(guild_id, user_id) DO UPDATE SET site = excluded.site, username = excluded.username`,
  ).bind(c.guild.guild_id, c.userId, ref.site, ref.username).run();
  return respond.update(view(ref));
}

function problem(list: Exclude<TasteList, { status: 'ok' }>, who: string, ref: ListRef): string {
  if (list.status === 'private') return `${who === 'Your' ? 'Your' : `${who}'s`} list is private.`;
  if (list.status === 'not-found') return `${SITE_NAMES[ref.site]} has no user named ${ref.username}.`;
  return `${SITE_NAMES[ref.site]} is not answering the bot right now.` +
    (ref.site === 'anilist' ? ' A MyAnimeList link may work instead.' : ' Try again in a minute.');
}

export function resultText(other: string, m: Match): string {
  const part = (v: number | null) => (v === null ? '–' : `${v}%`);
  const score = (v: number) => (v > 0 ? String(v) : 'unrated');
  const show = (s: { title: string; a: number; b: number }) =>
    `• ${truncate(s.title, 80)} (you ${score(s.a)}, them ${score(s.b)})`;
  return [
    `**You and ${other}: ${m.percent === null ? m.label : `${m.percent}% · ${m.label}`}**`,
    `${m.counts.shared} shows in common. ${m.counts.ratedTogether} rated by both.${m.lowConfidence ? ' Not much to go on.' : ''}`,
    `In common: ${part(m.parts.inCommon)} · Ratings: ${part(m.parts.ratings)} · Genres and tags: ${part(m.parts.taste)}`,
    ...(m.bothLoved.length ? ['', '**Both loved**', ...m.bothLoved.map(show)] : []),
    ...(m.disagreements.length ? ['', '**Disagree**', ...m.disagreements.map(show)] : []),
  ].join('\n');
}

export async function compareWith(c: HCtx): Promise<Response> {
  const other = c.i.data?.values?.[0];
  const mine = await linkOf(c, c.userId);
  if (!mine || !other) return respond.update(view(mine));
  if (other === c.userId) return respond.update(view(mine, 'Pick someone other than yourself.'));
  const theirs = await linkOf(c, other);
  if (!theirs) {
    return respond.update(view(mine, `<@${other}> has not linked a list yet. Ask them to press **🧪 Taste Test**.`));
  }
  bg(c, async () => {
    const [a, b] = await Promise.all([
      fetchList(mine, c.cfg.malClientId), fetchList(theirs, c.cfg.malClientId),
    ]);
    const body = a.status !== 'ok' ? problem(a, 'Your', mine)
      : b.status !== 'ok' ? problem(b, `<@${other}>`, theirs)
      : resultText(`<@${other}>`, compareTastes(a.entries, b.entries));
    await editOriginal(c.env, c.i.token, view(mine, body));
  });
  return respond.deferUpdate();
}
