// Roster edits during RECOMMENDING (v7.2): the sheet is the interface. Delete
// a participant's row to remove them; add a row carrying a Discord User ID to
// bring someone in; edit "Anime wanted" to change a maximum. 👥 Apply Sheet
// Edits reads the sheet, diffs it against D1, shows every assignment the
// change breaks, and applies it on confirm.
//
// The loop is rigid — every row has exactly one Secret Santa (the next row in
// its group) and recommends for exactly one person (the previous row) — so a
// removal or an insertion changes who picks for whom at that point of the
// loop. Picks that crossed a changed link are removed rather than silently
// re-attributed to the new Santa: the reveal names who picked what, and it
// has to be true. The person who received them gets their Sorry😞 budget back.
//
// The plan is a pure function of (D1 rows, sheet rows, member lookups) so it
// can be unit-tested; the handler resolves members, hashes the plan into the
// confirm button, and re-plans on confirm so a sheet edited in between is
// never half-applied. Discord fan-out (stale pick cards, notices, new
// threads, panel refreshes) rides the batched `prepare` job (§13.1); only the
// removed participants' thread deletions run inline, capped.

import type { Cfg, Env, EventRow, GuildRow, PrepareCleanup, SignupRow } from './types';
import {
  activeRecos, dbBatchChunked, getItems, loadRecos, orderedSignups, recosOf, type RecoMap,
} from './db';
import { deleteChannel, DiscordApiError, getGuildMember } from './discord';
import { enqueuePrepare } from './jobs';
import {
  cellAt, isDiscordId, parseWants, readSheetGrid, rewriteSheetFromDb, sheetColumns,
} from './sheet';
import { buildLoops, displayNameOf, loopsPhrase, now, sanitizeName, sha256hex } from './util';
import { parseGroupCell } from './validate';

/** How many people one apply may add or remove: each add costs a member
 *  lookup and each removal a thread deletion, inline, and the invocation has
 *  to stay inside the free plan's subrequest budget (§2.4). */
export const ROSTER_MAX_ADDS = 10;
export const ROSTER_MAX_REMOVALS = 10;

/** One sheet row as the planner sees it. */
export interface RosterSheetRow {
  userId: string;
  sheetRow: number;
  groupRaw: string;
  wantsRaw: string;
  listUrl: string;
  /** item_id → answer text, from the item columns. */
  answers: Record<string, string>;
}

export interface MemberInfo {
  displayName: string;
  username: string;
}

export interface RosterAdd extends MemberInfo {
  userId: string;
  listUrl: string;
  maxRecos: number;
  answers: Record<string, string>;
}

/** A position in the new loop: a surviving row, or a person being added. */
export interface RosterEntry {
  /** `s{signup_id}` or `u{user_id}` — stable across re-plans. */
  key: string;
  name: string;
  userId: string;
  /** Normalized group (1..G) in the new order. */
  group: number;
  signup?: SignupRow;
  add?: RosterAdd;
}

export interface SantaChange {
  /** Whose Secret Santa changes. */
  who: RosterEntry;
  /** Who it was — a removed row shows up here too; null for a new person. */
  from: { key: string; name: string } | null;
  to: RosterEntry;
  /** Picks `who` had received (live and declined), all of which go. */
  picksLost: number;
}

export interface RosterPlan {
  ok: boolean;
  errors: string[];
  warnings: string[];
  removed: SignupRow[];
  /** In sheet order. */
  added: RosterAdd[];
  wants: Array<{ signup: SignupRow; from: number; to: number }>;
  /** The whole new loop order (row_order 0..n-1) with normalized groups. */
  order: RosterEntry[];
  /** Loop sizes in block order. */
  sizes: number[];
  santaChanges: SantaChange[];
  /** Survivors who now recommend for someone else. */
  missionChanges: Array<{ who: RosterEntry; to: RosterEntry }>;
  /** Survivors whose thread panel must be re-rendered. */
  refresh: Set<number>;
  /** Something is actually applied (removal, addition, or a maximum). */
  hasChanges: boolean;
  /** Locked cells (row order, Group) were edited on existing rows — restored. */
  lockedEdits: boolean;
}

const failed = (errors: string[], warnings: string[]): RosterPlan => ({
  ok: false, errors, warnings, removed: [], added: [], wants: [], order: [], sizes: [],
  santaChanges: [], missionChanges: [], refresh: new Set(), hasChanges: false, lockedEdits: false,
});

/**
 * Diff the sheet against the roster and work out what applying it means.
 * `members` carries the lookup result for every unknown id on the sheet:
 * null = no such member in this server.
 */
export function planRoster(
  current: SignupRow[], sheet: RosterSheetRow[], recos: RecoMap,
  members: Map<string, MemberInfo | null>,
): RosterPlan {
  const errors: string[] = [];
  const warnings: string[] = [];
  const byId = new Map(current.map((s) => [s.user_id, s]));
  const seen = new Set<string>();
  const survivorsInSheet: Array<{ signup: SignupRow; row: RosterSheetRow; sheetIdx: number }> = [];
  const addsInSheet: Array<{ row: RosterSheetRow; sheetIdx: number; member: MemberInfo }> = [];

  sheet.forEach((row, sheetIdx) => {
    if (!isDiscordId(row.userId)) {
      errors.push(row.userId
        ? `Row ${row.sheetRow}: User ID column is not a valid Discord id (\`${row.userId}\`) — the 🔑 column must not be edited.`
        : `Row ${row.sheetRow}: no User ID, but the row is not empty — a new participant needs their Discord User ID in the 🔑 column; a leftover row should be deleted (right-click → Delete row).`);
      return;
    }
    if (seen.has(row.userId)) {
      errors.push(`Row ${row.sheetRow}: duplicate user <@${row.userId}>.`);
      return;
    }
    seen.add(row.userId);
    const signup = byId.get(row.userId);
    if (signup) {
      survivorsInSheet.push({ signup, row, sheetIdx });
      return;
    }
    const member = members.get(row.userId);
    if (!member) {
      errors.push(`Row ${row.sheetRow}: \`${row.userId}\` is not a member of this server — check the User ID (Discord: Settings → Advanced → Developer Mode, then right-click the member → Copy User ID).`);
      return;
    }
    addsInSheet.push({ row, sheetIdx, member });
  });

  const removed = current.filter((s) => !seen.has(s.user_id));
  const removedIds = new Set(removed.map((s) => s.signup_id));
  const survivors = current.filter((s) => !removedIds.has(s.signup_id)); // D1 order
  if (removed.length > ROSTER_MAX_REMOVALS) {
    errors.push(`Remove at most ${ROSTER_MAX_REMOVALS} people per apply (${removed.length} rows are gone from the sheet).`);
  }
  if (addsInSheet.length > ROSTER_MAX_ADDS) {
    errors.push(`Add at most ${ROSTER_MAX_ADDS} people per apply (${addsInSheet.length} new rows).`);
  }

  // Locked cells: row order and Group ARE the assignment, frozen since Start
  // Recommending. Edits there are ignored and the rewrite restores them.
  const d1Order = survivors.map((s) => s.signup_id);
  const reordered = survivorsInSheet.some((v, i) => v.signup.signup_id !== d1Order[i]);
  const groupEdited = survivorsInSheet.filter((v) => parseGroupCell(v.row.groupRaw) !== v.signup.group_no);
  if (reordered) {
    warnings.push('Row order is locked while recommending — existing rows are put back in loop order (use ↩ Back to Matching to rearrange).');
  }
  if (groupEdited.length > 0) {
    warnings.push(`The Group column is locked while recommending — ignored for ${groupEdited.map((v) => `**${v.signup.display_name}**`).join(', ')} (restored).`);
  }
  const lockedEdits = reordered || groupEdited.length > 0;

  // "Anime wanted" edits on existing rows.
  const wants: RosterPlan['wants'] = [];
  for (const v of survivorsInSheet) {
    const w = parseWants(v.row.wantsRaw);
    if (w.error) {
      errors.push(`Row ${v.row.sheetRow}: ${w.error}`);
      continue;
    }
    if (w.value === null || w.value === v.signup.max_recos) continue;
    const live = activeRecos(recosOf(recos, v.signup.signup_id)).length;
    if (w.value < live) {
      errors.push(`Row ${v.row.sheetRow}: **${v.signup.display_name}** already has ${live} live pick${live > 1 ? 's' : ''} — Anime wanted cannot go below that.`);
      continue;
    }
    wants.push({ signup: v.signup, from: v.signup.max_recos, to: w.value });
  }

  // Additions: the row's own Group (blank = 1) and Anime wanted (blank = 1).
  const added: RosterAdd[] = [];
  const addEntries: Array<{ add: RosterAdd; group: number; sheetIdx: number }> = [];
  for (const a of addsInSheet) {
    const group = parseGroupCell(a.row.groupRaw);
    if (group === null) {
      errors.push(`Row ${a.row.sheetRow}: Group must be a positive integer, got \`${a.row.groupRaw.trim()}\`.`);
      continue;
    }
    const w = parseWants(a.row.wantsRaw);
    if (w.error) {
      errors.push(`Row ${a.row.sheetRow}: ${w.error}`);
      continue;
    }
    const add: RosterAdd = {
      userId: a.row.userId, displayName: a.member.displayName, username: a.member.username,
      listUrl: a.row.listUrl.slice(0, 300), maxRecos: w.value ?? 1, answers: a.row.answers,
    };
    added.push(add);
    addEntries.push({ add, group, sheetIdx: a.sheetIdx });
  }

  if (errors.length > 0) return failed(errors, warnings);

  // The new order: survivors keep their loop order; each new row slots in
  // after the nearest existing row ABOVE it in the sheet that belongs to the
  // same group (at the front of the group when there is none — in a cycle
  // that is next to the last member anyway).
  const lists = new Map<number, RosterEntry[]>();
  for (const s of survivors) {
    const entry: RosterEntry = {
      key: `s${s.signup_id}`, name: s.display_name, userId: s.user_id, group: s.group_no, signup: s,
    };
    const list = lists.get(s.group_no);
    if (list) list.push(entry);
    else lists.set(s.group_no, [entry]);
  }
  const survivorAt = new Map(survivorsInSheet.map((v) => [v.sheetIdx, v.signup]));
  const insertedAfter = new Map<string, number>();
  const prepended = new Map<number, number>();
  const touched = new Set<number>(removed.map((s) => s.group_no));
  for (const { add, group, sheetIdx } of addEntries) {
    const entry: RosterEntry = {
      key: `u${add.userId}`, name: add.displayName, userId: add.userId, group, add,
    };
    let list = lists.get(group);
    if (!list) {
      list = [];
      lists.set(group, list);
    }
    touched.add(group);
    let anchor: RosterEntry | undefined;
    for (let i = sheetIdx - 1; i >= 0 && !anchor; i--) {
      const s = survivorAt.get(i);
      if (s && s.group_no === group) anchor = list.find((e) => e.signup?.signup_id === s.signup_id);
    }
    if (anchor) {
      const k = insertedAfter.get(anchor.key) ?? 0;
      list.splice(list.indexOf(anchor) + 1 + k, 0, entry);
      insertedAfter.set(anchor.key, k + 1);
    } else {
      const k = prepended.get(group) ?? 0;
      list.splice(k, 0, entry);
      prepended.set(group, k + 1);
    }
  }

  // Group numbering: existing groups keep their order (gaps closed), brand-new
  // ones follow. A removal can only shrink a loop; a 1-member loop is a
  // self-assignment and blocks, a pair only gets the usual warning — and only
  // when this edit touched it.
  const existing = [...new Set(survivors.map((s) => s.group_no))].sort((a, b) => a - b);
  const fresh = [...lists.keys()].filter((g) => !existing.includes(g)).sort((a, b) => a - b);
  const order: RosterEntry[] = [];
  const sizes: number[] = [];
  let gi = 0;
  for (const g of [...existing, ...fresh]) {
    const list = lists.get(g);
    if (!list || list.length === 0) continue;
    gi++;
    for (const e of list) {
      e.group = gi;
      order.push(e);
    }
    sizes.push(list.length);
    if (list.length === 1) {
      errors.push(`Loop ${gi} would have only **1** member (**${list[0]!.name}**) — a one-person loop is a self-assignment. Remove them as well, or give a new row the Group of a loop that has members.`);
    } else if (list.length === 2 && touched.has(g)) {
      warnings.push(`Loop ${gi} becomes a **mutual pair** (${list[0]!.name} ↔ ${list[1]!.name}) — each is the other's Santa *and* recipient. Fine if intended.`);
    }
  }
  if (order.length < 2) errors.push(`Need at least 2 participants to run an exchange (this would leave ${order.length}).`);
  if (errors.length > 0) return failed(errors, warnings);

  // Who picks for whom, before and after.
  const oldLoops = buildLoops(current.map((s) => s.group_no));
  const oldSanta = new Map<number, SignupRow>();
  const oldRecipient = new Map<number, SignupRow>();
  current.forEach((s, i) => {
    oldSanta.set(s.signup_id, current[oldLoops.santa[i]!]!);
    oldRecipient.set(s.signup_id, current[oldLoops.recipient[i]!]!);
  });
  const newLoops = buildLoops(order.map((e) => e.group));
  const santaChanges: SantaChange[] = [];
  const missionChanges: RosterPlan['missionChanges'] = [];
  const refresh = new Set<number>();
  order.forEach((e, i) => {
    const santa = order[newLoops.santa[i]!]!;
    const recipient = order[newLoops.recipient[i]!]!;
    if (e.signup) {
      const was = oldSanta.get(e.signup.signup_id)!;
      if (`s${was.signup_id}` !== santa.key) {
        santaChanges.push({
          who: e, from: { key: `s${was.signup_id}`, name: was.display_name }, to: santa,
          picksLost: recosOf(recos, e.signup.signup_id).length,
        });
        refresh.add(e.signup.signup_id);
      }
      const wasFor = oldRecipient.get(e.signup.signup_id)!;
      if (`s${wasFor.signup_id}` !== recipient.key) {
        missionChanges.push({ who: e, to: recipient });
        refresh.add(e.signup.signup_id);
      }
    } else {
      santaChanges.push({ who: e, from: null, to: santa, picksLost: 0 });
    }
  });
  for (const w of wants) {
    refresh.add(w.signup.signup_id);
    const i = order.findIndex((e) => e.signup?.signup_id === w.signup.signup_id);
    const santa = order[newLoops.santa[i]!];
    if (santa?.signup) refresh.add(santa.signup.signup_id);
  }

  return {
    ok: true, errors, warnings, removed, added, wants, order, sizes, santaChanges, missionChanges,
    refresh, hasChanges: removed.length > 0 || added.length > 0 || wants.length > 0, lockedEdits,
  };
}

/** What the confirm button commits to — re-planned and compared on confirm. */
export function planSignature(plan: RosterPlan): string {
  return JSON.stringify({
    r: plan.removed.map((s) => s.signup_id).sort((a, b) => a - b),
    a: plan.added.map((a) => [a.userId, a.maxRecos, a.listUrl, a.answers]),
    w: plan.wants.map((w) => [w.signup.signup_id, w.to]),
    o: plan.order.map((e) => [e.key, e.group]),
  });
}

/** The review the manager confirms, as an embed description. */
export function rosterReport(plan: RosterPlan): string {
  const lines: string[] = [];
  if (!plan.ok) {
    lines.push('❌ **These sheet edits cannot be applied:**', ...plan.errors.map((e) => `• ${e}`));
  } else if (!plan.hasChanges) {
    lines.push('✅ The sheet matches the roster — nothing to apply.');
  } else {
    if (plan.removed.length) {
      lines.push(`**Remove (${plan.removed.length}):** ${plan.removed.map((s) => `**${s.display_name}**`).join(', ')} — their threads are deleted; picks they sent or received are removed.`);
    }
    if (plan.added.length) {
      lines.push(`**Add (${plan.added.length}):** ` + plan.added.map((a) => {
        const entry = plan.order.find((e) => e.add === a);
        return `**${a.displayName}** (<@${a.userId}>) → loop ${entry?.group ?? '?'}, wants up to ${a.maxRecos}${a.listUrl ? '' : ', no list link'}`;
      }).join('; '));
    }
    if (plan.wants.length) {
      lines.push(`**Anime wanted (${plan.wants.length}):** ${plan.wants.map((w) => `**${w.signup.display_name}** ${w.from} → ${w.to}`).join(', ')}`);
    }
    if (plan.santaChanges.length) {
      lines.push('', '**Who picks for whom changes here** — picks that crossed a changed link are removed, and the person who received them gets their Sorry😞 budget back:');
      for (const c of plan.santaChanges) {
        lines.push(
          `• **${c.to.name}** now picks for **${c.who.name}**` +
          (c.from ? ` (was **${c.from.name}**)` : ' (new)') +
          (c.picksLost ? ` — ${c.who.name} loses ${c.picksLost} pick${c.picksLost > 1 ? 's' : ''}` : ''),
        );
      }
      if (plan.added.length) {
        lines.push('*A new row costs the least when it sits right below someone whose picks have not been sent yet.*');
      }
    }
    lines.push('', `Loops afterwards: ${loopsPhrase(plan.sizes)} · ${plan.order.length} participants.`);
  }
  lines.push(...plan.warnings.map((w) => `⚠ ${w}`));
  return lines.join('\n');
}

/**
 * Read the sheet and resolve every unknown id against the server, then plan.
 * Member lookups are one REST call each, so they are capped (the plan reports
 * the excess as an error rather than looking up a hundred ids).
 */
export async function buildRosterPlan(
  env: Env, guild: GuildRow, event: EventRow,
): Promise<{ plan: RosterPlan; hash: string }> {
  const items = await getItems(env, event.event_id);
  const [current, recos, grid] = await Promise.all([
    orderedSignups(env, event.event_id),
    loadRecos(env, event.event_id),
    readSheetGrid(env, guild, event, items),
  ]);
  const cols = sheetColumns(grid.header, items);
  const sheet: RosterSheetRow[] = [];
  grid.rows.forEach((row, i) => {
    const userId = cellAt(row, cols.userId);
    if (!userId && row.every((c) => !(c ?? '').toString().trim())) return; // blank line
    const answers: Record<string, string> = {};
    for (const it of items) {
      const v = cellAt(row, cols.items.get(it.item_id) ?? null);
      if (v) answers[String(it.item_id)] = v.slice(0, 500);
    }
    sheet.push({
      userId, sheetRow: i + 2,
      groupRaw: cellAt(row, cols.group), wantsRaw: cellAt(row, cols.wants),
      listUrl: cellAt(row, cols.link), answers,
    });
  });
  const known = new Set(current.map((s) => s.user_id));
  const unknown = [...new Set(sheet.map((r) => r.userId).filter((id) => isDiscordId(id) && !known.has(id)))];
  const members = new Map<string, MemberInfo | null>();
  for (const id of unknown.slice(0, ROSTER_MAX_ADDS)) {
    const m = await getGuildMember(env, event.guild_id, id);
    members.set(id, m ? { displayName: displayNameOf(m), username: sanitizeName(m.user.username, 40) } : null);
  }
  // Past the cap, planRoster reports the count; the ids it never looked up
  // must not read as "not a member".
  for (const id of unknown.slice(ROSTER_MAX_ADDS)) {
    members.set(id, { displayName: 'participant', username: '' });
  }
  const plan = planRoster(current, sheet, recos, members);
  const hash = (await sha256hex(planSignature(plan))).slice(0, 12);
  return { plan, hash };
}

export interface RosterApplied {
  removed: number;
  added: number;
  wants: number;
  /** Cron ticks (≈ minutes) until threads and panels are all updated. */
  ticks: number;
}

/**
 * Commit a plan: D1 first (so a stale click fails safe from here on), then
 * the prepare job for the Discord fan-out, then the removed threads and the
 * sheet, both best-effort — the job's completion rewrite heals the sheet.
 */
export async function applyRosterPlan(
  env: Env, cfg: Cfg, guild: GuildRow, event: EventRow, plan: RosterPlan,
): Promise<RosterApplied> {
  const t = now();
  const recos = await loadRecos(env, event.event_id);
  const wipedGiftees = plan.santaChanges.filter((c) => c.who.signup).map((c) => c.who.signup!.signup_id);
  const removedIds = plan.removed.map((s) => s.signup_id);

  // Discord cleanup the job carries: the cards of every wiped pick, and a
  // one-line notice to everyone whose Santa or mission changed. A removed
  // person's cards go down with their thread — no need to list them.
  const cleanup: PrepareCleanup = { cards: [], posts: [] };
  for (const c of plan.santaChanges) {
    const s = c.who.signup;
    if (!s?.thread_id) continue;
    for (const r of recosOf(recos, s.signup_id)) {
      if (r.msg_id) cleanup.cards.push({ ch: s.thread_id, id: r.msg_id });
    }
    cleanup.posts.push({
      ch: s.thread_id,
      content: `<@${s.user_id}> 👥 Your Secret Santa has changed.` +
        (c.picksLost ? ' The picks you had received are cleared and your Sorry😞 budget is back in full;' : '') +
        ' a fresh pick is on its way — your status panel above is up to date.',
    });
  }
  for (const m of plan.missionChanges) {
    const s = m.who.signup;
    if (!s?.thread_id) continue;
    cleanup.posts.push({
      ch: s.thread_id,
      content: `<@${s.user_id}> 👥 Your mission changed — you now recommend for **${m.to.name}**. Your status panel above has their list.`,
    });
  }

  const stmts: D1PreparedStatement[] = [];
  for (const id of new Set([...removedIds, ...wipedGiftees])) {
    stmts.push(env.DB.prepare('DELETE FROM recos WHERE signup_id = ?1').bind(id));
  }
  for (const id of wipedGiftees) {
    stmts.push(env.DB.prepare('UPDATE signups SET declines_used = 0, updated_at = ?1 WHERE signup_id = ?2').bind(t, id));
  }
  for (const s of plan.removed) {
    stmts.push(env.DB.prepare('DELETE FROM signups WHERE signup_id = ?1').bind(s.signup_id));
    stmts.push(env.DB.prepare('DELETE FROM reminders WHERE event_id = ?1 AND user_id = ?2 AND sent_at IS NULL')
      .bind(event.event_id, s.user_id));
    stmts.push(env.DB.prepare('DELETE FROM signup_drafts WHERE event_id = ?1 AND user_id = ?2')
      .bind(event.event_id, s.user_id));
  }
  // A Santa mid-wizard for the old giftee: the draft's pick would otherwise go
  // to the new one.
  for (const m of plan.missionChanges) {
    stmts.push(env.DB.prepare('DELETE FROM signup_drafts WHERE event_id = ?1 AND user_id = ?2')
      .bind(event.event_id, m.who.userId));
  }
  plan.order.forEach((e, i) => {
    if (e.signup) {
      stmts.push(env.DB.prepare(
        'UPDATE signups SET row_order = ?1, group_no = ?2, updated_at = ?3 WHERE signup_id = ?4',
      ).bind(i, e.group, t, e.signup.signup_id));
    } else if (e.add) {
      stmts.push(env.DB.prepare(
        `INSERT INTO signups (event_id, user_id, display_name, username, list_url, max_recos,
           answers_json, row_order, group_no, reco_card_posted, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10, ?10)`,
      ).bind(
        event.event_id, e.add.userId, e.add.displayName, e.add.username, e.add.listUrl,
        e.add.maxRecos, JSON.stringify(e.add.answers), i, e.group, t,
      ));
    }
  });
  for (const w of plan.wants) {
    stmts.push(env.DB.prepare('UPDATE signups SET max_recos = ?1, updated_at = ?2 WHERE signup_id = ?3')
      .bind(w.to, t, w.signup.signup_id));
  }
  for (const id of plan.refresh) {
    stmts.push(env.DB.prepare('UPDATE signups SET reco_card_posted = 0, updated_at = ?1 WHERE signup_id = ?2')
      .bind(t, id));
  }
  await dbBatchChunked(env, stmts);

  await enqueuePrepare(env, event.event_id, cleanup);

  for (const s of plan.removed) {
    if (!s.thread_id) continue;
    await deleteChannel(env, s.thread_id).catch((e) => {
      if (e instanceof DiscordApiError && e.status === 404) return;
      console.error(`thread delete failed for removed participant ${s.user_id}`, e);
    });
  }
  await rewriteSheetFromDb(env, guild, event).catch((e) => {
    console.error('sheet rewrite after roster edit failed (heals when the job completes)', e);
  });

  const batch = Math.max(1, cfg.jobBatch);
  const ticks = Math.ceil((cleanup.cards.length + cleanup.posts.length) / batch) +
    Math.ceil((plan.refresh.size + plan.added.length) / batch);
  return {
    removed: plan.removed.length, added: plan.added.length, wants: plan.wants.length,
    ticks: Math.max(1, ticks),
  };
}
