// 📚 History, on the participant panel: a private list of the shows from past
// exchanges and which of them got a review, with links to the review folders.
// The running exchange appears only once it is revealed, and spreadsheets are
// never linked here because they hold hidden sign-up answers.

import { editOriginal, followUp, respond } from '../discord';
import { activeRecos, loadRecos } from '../db';
import { chunkLines, truncate } from '../util';
import { showsOf, type Show } from '../shows';
import { bg, HCtx } from './common';

const EXCHANGES = 5;
const MESSAGES = 5;

interface Entry { title: string; folder: string | null; shows: Show[] }

export function historyLines(entries: Entry[]): string[] {
  const lines: string[] = [];
  for (const e of entries) {
    const reviewed = e.shows.filter((s) => s.r).length;
    lines.push(`📚 **${truncate(e.title, 80)}**: ${e.shows.length} shows exchanged, ${reviewed} reviewed`);
    if (e.folder) lines.push(`[Open the review folder](${e.folder})`);
    lines.push(...e.shows.map((s) => `${s.r ? '✅' : '▫️'} ${truncate(s.t, 100)}`));
  }
  return lines;
}

export async function showHistory(c: HCtx): Promise<Response> {
  bg(c, async () => {
    const entries: Entry[] = [];
    const e = c.event;
    if (e && e.state === 'REVEALED') {
      const recos = await loadRecos(c.env, e.event_id);
      entries.push({
        title: e.topic ?? 'This exchange', folder: e.folder_url ?? null,
        shows: showsOf(activeRecos([...recos.values()].flat())),
      });
    }
    const past = await c.env.DB.prepare(
      'SELECT title, folder_url, shows_json FROM exchange_history WHERE guild_id = ?1 ORDER BY finished_at DESC, id DESC LIMIT ?2',
    ).bind(c.guild.guild_id, EXCHANGES).all<{ title: string; folder_url: string | null; shows_json: string }>();
    for (const p of past.results) {
      entries.push({ title: p.title, folder: p.folder_url, shows: JSON.parse(p.shows_json) as Show[] });
    }
    if (entries.length === 0) {
      await editOriginal(c.env, c.i.token, { content: '📚 There is no history yet. It appears after an exchange is revealed.' });
      return;
    }
    const chunks = chunkLines(historyLines(entries), 1900, 60);
    const shown = chunks.slice(0, MESSAGES);
    if (chunks.length > MESSAGES) shown[MESSAGES - 1] += '\nOlder shows are not listed here.';
    const [first, ...rest] = shown;
    await editOriginal(c.env, c.i.token, { content: first, allowed_mentions: { parse: [] } });
    for (const content of rest) {
      await followUp(c.env, c.i.token, { content, allowed_mentions: { parse: [] } });
    }
  });
  return respond.deferEphemeral();
}
