// Validate (spec §5.4, rev. 3): read the sheet, key on the immutable User ID
// column, take the loop order from the Row # column when the manager typed
// new numbers there (otherwise from the rows' positions), parse the
// manager-editable Group column, enforce per-group rules (a 1-member group
// blocks — self-assignment; a 2-member group warns — mutual pair),
// stable-sort rows into contiguous group blocks, adopt order + membership
// (and any "Anime wanted" edits) into D1, and rewrite the derived block per
// group. Shared by the Validate button and the Start Recommending confirm
// (§7.5).

import type { Env, EventRow, FormItem, GuildRow, SignupRow } from './types';
import { dbBatchChunked, orderedSignups } from './db';
import { sheetSortWarning } from './google';
import {
  cellAt, isDiscordId, parseWants, readSheetGrid, rewriteSheet, sheetColumns,
} from './sheet';
import { loopsPhrase, now } from './util';

export type OrderSource = 'numbers' | 'positions';

export interface ValidateResult {
  ok: boolean;
  n: number;
  /** Sizes of each loop in block order (empty until ok). */
  sizes: number[];
  errors: string[];
  warnings: string[];
  notes: string[];
  /** Signed-up users whose row vanished from the sheet → removal/restore flow. */
  missing: Array<{ userId: string; name: string }>;
  /** Display names in the order actually adopted, so the manager can see at a
   *  glance whether it matches the order they arranged. */
  order: string[];
  /** Where that order came from: the numbers typed into the Row # column, or
   *  the rows' positions in the sheet. */
  orderSource: OrderSource;
}

export interface GroupParse {
  ok: boolean;
  /** Per row: group normalized to 1..G in order of first appearance. */
  normalized: number[];
  errors: string[];
  renumbered: boolean;
}

/**
 * Parse raw Group cells (§5.4 step 2): blank counts as 1; otherwise the cell
 * must be a positive integer — anything else fails naming the offending rows.
 * Distinct values are normalized to 1..G in order of first appearance.
 */
export function parseGroupCells(cells: Array<{ raw: string; sheetRow: number }>): GroupParse {
  const errors: string[] = [];
  const rawGroups: number[] = [];
  for (const { raw, sheetRow } of cells) {
    const g = parseGroupCell(raw);
    if (g === null) {
      errors.push(`Row ${sheetRow}: Group must be a positive integer, got \`${raw.trim()}\`.`);
      rawGroups.push(1);
      continue;
    }
    rawGroups.push(g);
  }
  const remap = new Map<number, number>();
  for (const g of rawGroups) {
    if (!remap.has(g)) remap.set(g, remap.size + 1);
  }
  const normalized = rawGroups.map((g) => remap.get(g)!);
  const renumbered = [...remap.entries()].some(([orig, norm]) => orig !== norm);
  return { ok: errors.length === 0, normalized, errors, renumbered };
}

/** One Group cell: blank = 1, a positive integer as itself, anything else null. */
export function parseGroupCell(raw: string): number | null {
  const t = raw.trim();
  if (t === '') return 1;
  if (!/^\d+$/.test(t) || parseInt(t, 10) < 1) return null;
  return parseInt(t, 10);
}

/**
 * One data row as the order logic sees it: the Row # cell, the number the bot
 * last wrote there (row_order + 1; null if the row was never adopted) and the
 * row's position in the sheet.
 */
export interface OrderInput {
  /** 1-based sheet row, for messages. */
  sheetRow: number;
  /** Position among the data rows, top to bottom. */
  sheetPos: number;
  rowNoRaw: string;
  expected: number | null;
}

export interface OrderResult {
  /** Indices into the input, in adopted order. */
  indices: number[];
  source: OrderSource;
  errors: string[];
}

/**
 * The loop order the sheet expresses. There are two ways to reorder in a
 * spreadsheet, and both have to work:
 *
 *  - Dragging whole rows changes their POSITIONS. The Row # cells travel with
 *    the rows, so every cell still holds the number the bot wrote — nothing
 *    reads as edited, and the positions are the order.
 *  - Typing new numbers into the Row # column changes the CELLS, not the
 *    positions. Any cell that differs from what the bot wrote means the
 *    manager is ordering by number, so the numbers are the order: decimals
 *    slot between integers ("2.5"), an edited cell beats an untouched one at
 *    the same value (typing "1" on a row makes it first and the old row 1
 *    follows), and positions break the remaining ties.
 *
 * Reading positions alone — what Validate used to do — made the second way
 * silently do nothing: the numbers were ignored and the rewrite put them back
 * to 1..n, so the sheet looked like it had snapped back.
 */
export function sheetOrder(rows: OrderInput[]): OrderResult {
  const errors: string[] = [];
  const parsed = rows.map((r, i) => {
    const t = r.rowNoRaw.trim();
    let num: number | null = null;
    if (t !== '') {
      if (!/^-?\d+(\.\d+)?$/.test(t)) {
        errors.push(`Row ${r.sheetRow}: Row # must be a number, got \`${t}\`.`);
      } else {
        num = parseFloat(t);
      }
    }
    const edited = num !== null && r.expected !== null && num !== r.expected;
    return {
      i, edited, pos: r.sheetPos,
      key: num ?? r.expected ?? Number.POSITIVE_INFINITY,
    };
  });
  const byPosition = parsed.slice().sort((a, b) => a.pos - b.pos).map((p) => p.i);
  if (errors.length > 0 || !parsed.some((p) => p.edited)) {
    return { indices: byPosition, source: 'positions', errors };
  }
  const byNumber = parsed.slice().sort((a, b) =>
    a.key - b.key || Number(b.edited) - Number(a.edited) || a.pos - b.pos);
  return { indices: byNumber.map((p) => p.i), source: 'numbers', errors };
}

export async function runValidate(
  env: Env, guild: GuildRow, event: EventRow, items: FormItem[],
): Promise<ValidateResult> {
  const signups = await orderedSignups(env, event.event_id);
  const byId = new Map(signups.map((s) => [s.user_id, s]));
  const errors: string[] = [];
  const warnings: string[] = [];
  const notes: string[] = [];
  const missing: Array<{ userId: string; name: string }> = [];
  const failed = (): ValidateResult => ({
    ok: false, n: 0, sizes: [], errors, warnings, notes, missing, order: [], orderSource: 'positions',
  });

  const grid = await readSheetGrid(env, guild, event, items);
  const cols = sheetColumns(grid.header, items);
  // `values.get` reads the stored order; a filter view shows a different one.
  if (event.sheet_id && event.sheet_gid !== null) {
    const sortWarning = await sheetSortWarning(env, guild, event.sheet_id, event.sheet_gid)
      .catch(() => null);
    if (sortWarning) warnings.push(sortWarning);
  }
  const seen = new Set<string>();
  const valid: Array<{
    signup: SignupRow; sheetRow: number; sheetPos: number;
    rowNoRaw: string; groupRaw: string; wantsRaw: string;
  }> = [];

  for (const [i, row] of grid.rows.entries()) {
    const userId = cellAt(row, cols.userId);
    if (!userId && row.every((c) => !(c ?? '').toString().trim())) continue; // blank line
    const rowNo = i + 2;
    if (!isDiscordId(userId)) {
      // An empty key with other cells still filled is almost always a row left
      // behind by cut-and-paste, not someone editing the key column — say so,
      // because the fix (delete the leftover row) is different.
      errors.push(userId
        ? `Row ${rowNo}: User ID column is not a valid Discord id (\`${userId}\`) — the 🔑 column must not be edited.`
        : `Row ${rowNo}: no User ID, but the row is not empty — if you moved rows by cut-and-paste, delete the leftover row (right-click → Delete row) rather than just clearing it.`);
      continue;
    }
    if (seen.has(userId)) {
      errors.push(`Row ${rowNo}: duplicate user <@${userId}>.`);
      continue;
    }
    seen.add(userId);
    const signup = byId.get(userId);
    if (!signup) {
      errors.push(
        `Row ${rowNo}: unknown user id \`${userId}\` — not a signed-up participant. ` +
        'Use **↩ Reopen Sign-Ups** to let them sign up (rows can be added directly once recommending has started).',
      );
      continue;
    }
    valid.push({
      signup, sheetRow: rowNo, sheetPos: i,
      rowNoRaw: cellAt(row, cols.rowNo),
      groupRaw: cellAt(row, cols.group),
      wantsRaw: cellAt(row, cols.wants),
    });
  }

  for (const s of signups) {
    if (!seen.has(s.user_id)) missing.push({ userId: s.user_id, name: s.display_name });
  }
  for (const m of missing) {
    errors.push(`**${m.name}** (<@${m.userId}>) signed up but has no sheet row — confirm their removal or restore the row.`);
  }

  // Order (§5.4 step 1): the rows' positions, or the Row # numbers if edited.
  const order = sheetOrder(valid.map((v) => ({
    sheetRow: v.sheetRow, sheetPos: v.sheetPos, rowNoRaw: v.rowNoRaw,
    expected: v.signup.row_order === null ? null : v.signup.row_order + 1,
  })));
  errors.push(...order.errors);
  const arranged = order.indices.map((i) => valid[i]!);

  // Group column (§5.4 steps 2–3), parsed in the arranged order so that
  // normalization follows the loop order the manager set.
  const parse = parseGroupCells(arranged.map((v) => ({ raw: v.groupRaw, sheetRow: v.sheetRow })));
  errors.push(...parse.errors);

  // "Anime wanted" edits — the participant's pick maximum, adjustable here
  // while nothing has been picked yet.
  const wants = new Map<number, number>();
  for (const v of arranged) {
    const w = parseWants(v.wantsRaw);
    if (w.error) {
      errors.push(`Row ${v.sheetRow}: ${w.error}`);
      continue;
    }
    if (w.value !== null && w.value !== v.signup.max_recos) wants.set(v.signup.signup_id, w.value);
  }

  const n = valid.length;
  if (errors.length === 0 && n < 2) errors.push(`Need at least 2 participants to run an exchange (currently ${n}).`);

  let sizes: number[] = [];
  if (errors.length === 0) {
    const members = new Map<number, Array<{ signup: SignupRow; sheetRow: number }>>();
    arranged.forEach((v, i) => {
      const g = parse.normalized[i]!;
      const list = members.get(g);
      if (list) list.push(v);
      else members.set(g, [v]);
    });
    for (const [g, list] of members) {
      if (list.length === 1) {
        errors.push(`Group ${g} has only **1** member (**${list[0]!.signup.display_name}**) — a one-person loop is a self-assignment. Move them to another group or remove them.`);
      } else if (list.length === 2) {
        warnings.push(`Group ${g} is a **mutual pair** (${list[0]!.signup.display_name} ↔ ${list[1]!.signup.display_name}) — each is the other's santa *and* recipient. Fine if intended.`);
      }
    }
    sizes = [...members.keys()].sort((a, b) => a - b).map((g) => members.get(g)!.length);
  }
  if (parse.ok && parse.renumbered) {
    notes.push(`Group numbers were normalized to 1..${new Set(parse.normalized).size} in order of first appearance.`);
  }

  if (errors.length > 0) return { ...failed(), n };

  // Normalize (§5.4 step 4): stable-sort into contiguous group blocks —
  // within-group relative order preserved, blocks in normalized group order.
  const buckets = new Map<number, SignupRow[]>();
  arranged.forEach((v, i) => {
    const g = parse.normalized[i]!;
    const list = buckets.get(g);
    if (list) list.push(v.signup);
    else buckets.set(g, [v.signup]);
  });
  const canonical: Array<{ signup: SignupRow; group: number }> = [];
  for (const g of [...buckets.keys()].sort((a, b) => a - b)) {
    for (const signup of buckets.get(g)!) canonical.push({ signup, group: g });
  }

  const stmts = canonical.map(({ signup, group }, i) =>
    env.DB.prepare('UPDATE signups SET row_order = ?1, group_no = ?2, updated_at = ?3 WHERE signup_id = ?4')
      .bind(i, group, now(), signup.signup_id),
  );
  for (const [signupId, max] of wants) {
    stmts.push(env.DB.prepare('UPDATE signups SET max_recos = ?1, updated_at = ?2 WHERE signup_id = ?3')
      .bind(max, now(), signupId));
  }
  stmts.push(
    env.DB.prepare('UPDATE events SET validated_at = ?1, updated_at = ?1 WHERE event_id = ?2')
      .bind(now(), event.event_id),
  );
  await dbBatchChunked(env, stmts);
  if (wants.size > 0) {
    const changed = canonical
      .filter(({ signup }) => wants.has(signup.signup_id))
      .map(({ signup }) => `${signup.display_name} ${signup.max_recos} → ${wants.get(signup.signup_id)}`);
    notes.push(`Anime wanted updated: ${changed.join(', ')}.`);
  }

  // Rewrite the sheet in canonical order; Santa/Given recompute per group
  // (next-row-within-block is an invariant by construction — decision #7).
  const fresh = canonical.map(({ signup, group }, i) => ({
    ...signup, row_order: i, group_no: group,
    max_recos: wants.get(signup.signup_id) ?? signup.max_recos,
  }));
  await rewriteSheet(env, guild, event, items, fresh);

  return {
    ok: true, n, sizes, errors, warnings, notes, missing,
    order: fresh.map((s) => s.display_name),
    orderSource: order.source,
  };
}

/**
 * Adopt the current loop order + membership as row_order 0..n-1 (stable by
 * group block) and rewrite the sheet. Sheet write is best-effort — Validate
 * reconciles later; used by Stop Sign-Ups and the auto-stop cron (§4), where
 * everyone starts in group 1.
 */
export async function adoptSignupOrder(
  env: Env, guild: GuildRow, event: EventRow, items: FormItem[],
): Promise<number> {
  const ordered = await orderedSignups(env, event.event_id);
  if (ordered.length > 0) {
    await dbBatchChunked(env, ordered.map((s, idx) =>
      env.DB.prepare('UPDATE signups SET row_order = ?1, updated_at = ?2 WHERE signup_id = ?3')
        .bind(idx, now(), s.signup_id)));
  }
  const fresh = ordered.map((s, idx) => ({ ...s, row_order: idx }));
  await rewriteSheet(env, guild, event, items, fresh).catch((e) => {
    console.error('sheet rewrite failed (will reconcile at Validate)', e);
  });
  return ordered.length;
}

export function validateReport(r: ValidateResult): string {
  const extras = [
    ...r.notes.map((x) => `ℹ ${x}`),
    ...r.warnings.map((w) => `⚠ ${w}`),
  ];
  if (r.ok) {
    const loops = r.sizes.length <= 1
      ? 'single loop · Santa column = next-row rule ✔'
      : `${loopsPhrase(r.sizes)} · Santa = next row within each group ✔`;
    // Spell out the order that was adopted and where it came from. "✅
    // validated" alone gave the manager no way to tell that the bot had read
    // a different order than the one they arranged — the sheet just appeared
    // to snap back.
    const shown = r.order.slice(0, 12).join(' → ');
    const source = r.orderSource === 'numbers'
      ? 'from the Row # numbers you typed'
      : 'from the row positions';
    const orderLine = r.order.length
      ? `**Order adopted** (${source}): ${shown}${r.order.length > 12 ? ` → …(+${r.order.length - 12})` : ''}\n` +
        '*Not what you arranged? Type the order you want into the **Row #** column (2.5 slots ' +
        'between 2 and 3) and Validate again — or drag whole rows (click the row number first) ' +
        'with any filter view closed.*'
      : '';
    return [`✅ **${r.n}** participants · ${loops}`, orderLine, ...extras]
      .filter(Boolean).join('\n');
  }
  return [`❌ Validation failed:`, ...r.errors.map((e) => `• ${e}`), ...extras].join('\n');
}
