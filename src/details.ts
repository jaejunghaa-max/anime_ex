// The extra detail on the manager panel: time left, name lists, who missed the
// deadline, a health check and links. Names and progress only — never who is
// recommending to whom, or which anime, since managers often take part.

import type { Env, EventRow, GuildRow, SignupRow } from './types';
import { dapi, DiscordApiError } from './discord';
import { activeRecos, loadRecos, orderedSignups, pendingRecos, recosOf } from './db';
import { isConnected, sheetUrl } from './google';
import { backupsLeft, folderUrl } from './backup';
import { buildLoops, now, truncate, ts } from './util';

export interface PanelDetails { top: string; body: string }

const LIST_MAX = 500;

/** "Ann, Bob and 3 more", so one long list cannot push the others off. */
export function nameList(names: string[]): string {
  const shown: string[] = [];
  let used = 0;
  for (const name of names) {
    if (used + name.length + 2 > LIST_MAX) break;
    shown.push(name);
    used += name.length + 2;
  }
  const hidden = names.length - shown.length;
  return shown.join(', ') + (hidden ? ` and ${hidden} more` : '');
}

const line = (label: string, people: SignupRow[]): string =>
  `**${label} (${people.length}):** ${people.length ? nameList(people.map((p) => p.display_name)) : 'nobody'}`;

function timeLeft(e: EventRow): string {
  const deadline = e.state === 'SIGNUP_OPEN' ? e.signup_deadline
    : e.state === 'RECOMMENDING' ? e.reco_deadline
    : e.state === 'RUNNING' ? e.review_deadline
    : null;
  if (!deadline) return '';
  const when = deadline > now()
    ? `The deadline ends ${ts(deadline, 'R')}.`
    : `The deadline passed ${ts(deadline, 'R')}.`;
  return `⏳ **${when}** Auto-stop is ${e.auto_stop ? 'on' : 'off'}.`;
}

async function peopleLines(env: Env, e: EventRow): Promise<string[]> {
  if (!['SIGNUP_OPEN', 'RECOMMENDING', 'RUNNING', 'CLOSING', 'REVEALED'].includes(e.state)) return [];
  const all = await orderedSignups(env, e.event_id);
  if (e.state === 'SIGNUP_OPEN') return [line('Signed up', all)];

  const recos = await loadRecos(env, e.event_id);
  const live = (s: SignupRow) => activeRecos(recosOf(recos, s.signup_id));

  if (e.state === 'RECOMMENDING') {
    const loops = buildLoops(all.map((s) => s.group_no));
    return [
      line('Still need to send a pick', all.filter((_, i) => live(all[loops.recipient[i]!]!).length === 0)),
      line('Have no pick yet', all.filter((s) => live(s).length === 0)),
      line('Have not replied to a pick', all.filter((s) => pendingRecos(recosOf(recos, s.signup_id)).length > 0)),
    ];
  }

  const out: string[] = [];
  if (e.state === 'RUNNING') {
    out.push(
      line('Have not started writing', all.filter((s) => live(s).length > 0 && !live(s).some((r) => r.wrote))),
      line('Have written only some of their reviews', all.filter((s) => live(s).some((r) => r.wrote) && live(s).some((r) => !r.wrote))),
    );
  }
  out.push(line('Have not rated everything', all.filter((s) => live(s).some((r) => r.score === null))));
  const deadline = e.review_deadline;
  if (deadline && deadline <= now()) {
    out.push(line('Missed the review deadline, going by their documents',
      all.filter((s) => live(s).some((r) => !r.wrote || (r.last_edited ?? 0) > deadline))));
  }
  return out;
}

async function healthLines(env: Env, guild: GuildRow, e: EventRow): Promise<string[]> {
  // A broken connection is already warned about above, so only confirm a good one.
  const out = isConnected(guild) ? ['✅ Google is connected.'] : [];
  if (['RUNNING', 'CLOSING', 'REVEALED'].includes(e.state) && guild.review_channel_id) {
    try {
      await dapi(env, 'GET', `/channels/${guild.review_channel_id}/messages?limit=1`);
      out.push('✅ The bot can open the review channel.');
    } catch (err) {
      if (err instanceof DiscordApiError && (err.status === 403 || err.status === 404)) {
        out.push('⚠️ The bot cannot open the review channel. Check its permissions there.');
      }
    }
  }
  return out;
}

async function linkLines(env: Env, guild: GuildRow, e: EventRow | null): Promise<string[]> {
  const out: string[] = [];
  if (e?.sheet_id) out.push(`[Spreadsheet](${sheetUrl(e.sheet_id)})`);
  if (e?.folder_url) out.push(`[This exchange's review folder](${e.folder_url})`);
  if (e?.drive_backup_id) out.push(`[Backup copies](${folderUrl(e.drive_backup_id)})`);
  if (e?.backup_requested) {
    const left = await backupsLeft(env, e.event_id);
    if (left) out.push(`💾 ${left} documents are still waiting to be backed up.`);
  }
  const past = await env.DB
    .prepare('SELECT title, sheet_url, folder_url FROM exchange_history WHERE guild_id = ?1 ORDER BY finished_at DESC, id DESC LIMIT 5')
    .bind(guild.guild_id).all<{ title: string; sheet_url: string | null; folder_url: string | null }>();
  for (const p of past.results) {
    const links = [
      p.folder_url ? `[reviews](${p.folder_url})` : null,
      p.sheet_url ? `[spreadsheet](${p.sheet_url})` : null,
    ].filter(Boolean).join(', ');
    out.push(`Past: **${truncate(p.title, 60)}**${links ? ` (${links})` : ''}`);
  }
  return out;
}

export async function panelDetails(env: Env, guild: GuildRow, e: EventRow | null): Promise<PanelDetails> {
  const sections: string[][] = [];
  if (e && e.state !== 'DRAFTING') {
    sections.push(await peopleLines(env, e), await healthLines(env, guild, e));
  }
  sections.push(await linkLines(env, guild, e));
  return {
    top: e ? timeLeft(e) : '',
    body: sections.filter((s) => s.length).map((s) => s.join('\n')).join('\n\n'),
  };
}
