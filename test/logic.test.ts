import { describe, expect, it } from 'vitest';
import { defaultTitle,
  buildLoops, chunkLines, dealSizes, epochToZoned, isValidTz, loopsPhrase, normalizeListUrl,
  sanitizeName, shuffled, timingSafeEqual, zonedToEpoch,
} from '../src/util';
import { dice, fromMalOfficial, normalizeQuery, rankCandidates, type AnimeCandidate } from '../src/mal';
import {
  a1, colLetter, declinesLeftCell, headerRow, layoutOf, MAX_ITEMS, MAX_PICKS, parseWants, recoCell,
  recoStatusCell, SHEET_COLUMNS, sheetColumns, sheetSlots, slotCol,
} from '../src/sheet';
import { activeRecos, declinedRecos, finalRecos, pendingRecos, picksLeft, type RecoMap } from '../src/db';
import { animeCard, assignmentHeader, recoCard, revealCard, statusPanel } from '../src/cards';
import { parseGroupCells, sheetOrder, validateReport } from '../src/validate';
import { planRoster, planSignature, rosterReport, type RosterSheetRow } from '../src/roster';
import { cleanNote } from '../src/handlers/reco';
import { parseCleanup } from '../src/jobs';
import { modalFields } from '../src/types';
import type { EventRow, FormItem, RecoRow, SignupRow } from '../src/types';

describe('timezone conversion (Intl-based, no offset tables)', () => {
  it('converts Seoul wall time (no DST)', () => {
    expect(zonedToEpoch('2026-09-01 21:00', 'Asia/Seoul')).toBe(Date.UTC(2026, 8, 1, 12, 0) / 1000);
  });
  it('handles US DST summer and winter', () => {
    expect(zonedToEpoch('2026-07-04 12:00', 'America/New_York')).toBe(Date.UTC(2026, 6, 4, 16, 0) / 1000);
    expect(zonedToEpoch('2026-01-15 12:00', 'America/New_York')).toBe(Date.UTC(2026, 0, 15, 17, 0) / 1000);
  });
  it('round-trips through epochToZoned', () => {
    const epoch = zonedToEpoch('2026-03-03 08:30', 'Asia/Tokyo')!;
    expect(epochToZoned(epoch, 'Asia/Tokyo')).toBe('2026-03-03 08:30');
  });
  it('rejects garbage', () => {
    expect(zonedToEpoch('2026-13-01 10:00', 'Asia/Seoul')).toBeNull();
    expect(zonedToEpoch('2026-02-30 10:00', 'Asia/Seoul')).toBeNull();
    expect(zonedToEpoch('tomorrow', 'Asia/Seoul')).toBeNull();
    expect(zonedToEpoch('2026-01-01 10:00', 'Mars/OlympusMons')).toBeNull();
    expect(isValidTz('Asia/Seoul')).toBe(true);
    expect(isValidTz('nope')).toBe(false);
  });
});

describe('loop math (santa = next row within the group)', () => {
  it('single loop matches the spec §1 consistency check (A B C D)', () => {
    const { santa, recipient } = buildLoops([1, 1, 1, 1]);
    expect(santa[0]).toBe(1);      // A watches B's anime
    expect(recipient[0]).toBe(3);  // A's recommendation went to D
    expect(santa[3]).toBe(0);      // wraps
  });
  it('two blocks never cross the boundary (§1: A B C | D E F)', () => {
    const { santa, recipient, groups } = buildLoops([1, 1, 1, 2, 2, 2]);
    expect(santa[0]).toBe(1);      // A → B
    expect(santa[2]).toBe(0);      // C wraps to A
    expect(santa[3]).toBe(4);      // D → E
    expect(santa[5]).toBe(3);      // F wraps to D
    expect(recipient[0]).toBe(2);  // A's recommendation went to C
    expect(recipient[3]).toBe(5);
    expect(groups.get(1)).toEqual([0, 1, 2]);
    expect(groups.get(2)).toEqual([3, 4, 5]);
  });
  it('a 2-member group is a mutual pair (§1)', () => {
    const { santa, recipient } = buildLoops([1, 1]);
    expect(santa[0]).toBe(1);
    expect(recipient[0]).toBe(1);  // same person both ways
    expect(santa[1]).toBe(0);
  });
  it('v3 direction: your Santa (next row) picks FOR you; you pick for the previous row', () => {
    const { santa, recipient } = buildLoops([1, 1, 1]);
    // Row 0's pick lands on recipient[0] = row 2; row 0's own anime comes from santa[0] = row 1.
    expect(recipient[0]).toBe(2);
    expect(santa[2]).toBe(0);      // …and row 2 agrees: their Santa is row 0
  });
  it('handles non-contiguous same-group rows in row order', () => {
    const { santa } = buildLoops([1, 2, 1, 2]);
    expect(santa[0]).toBe(2);      // group 1 = rows 0,2
    expect(santa[2]).toBe(0);
    expect(santa[1]).toBe(3);      // group 2 = rows 1,3
  });
  it('deals group sizes that never differ by more than 1 (§7.1)', () => {
    expect(dealSizes(20, 2)).toEqual([10, 10]);
    expect(dealSizes(7, 3)).toEqual([3, 2, 2]);
    expect(dealSizes(5, 2)).toEqual([3, 2]);
    expect(dealSizes(4, 1)).toEqual([4]);
    expect(dealSizes(9, 4)).toEqual([3, 2, 2, 2]);
  });
  it('loopsPhrase wording', () => {
    expect(loopsPhrase([4])).toBe('single loop');
    expect(loopsPhrase([])).toBe('single loop');
    expect(loopsPhrase([10, 10])).toBe('2 loops (10 + 10)');
  });
  it('shuffle is a permutation', () => {
    const input = Array.from({ length: 50 }, (_, i) => i);
    const out = shuffled(input);
    expect(out).toHaveLength(50);
    expect([...out].sort((a, b) => a - b)).toEqual(input);
  });
});

describe('Group column parsing (§5.4 step 2)', () => {
  const cells = (raws: string[]) => raws.map((raw, i) => ({ raw, sheetRow: i + 2 }));
  it('blank counts as 1; integers pass', () => {
    const p = parseGroupCells(cells(['', '1', '2', '2']));
    expect(p.ok).toBe(true);
    expect(p.normalized).toEqual([1, 1, 2, 2]);
    expect(p.renumbered).toBe(false);
  });
  it('rejects non-integers naming the exact rows (§14)', () => {
    const p = parseGroupCells(cells(['1', '2a', 'group 2', '0']));
    expect(p.ok).toBe(false);
    expect(p.errors).toHaveLength(3);
    expect(p.errors[0]).toContain('Row 3');
    expect(p.errors[1]).toContain('Row 4');
    expect(p.errors[2]).toContain('Row 5');
  });
  it('normalizes sparse labels to 1..G in order of first appearance', () => {
    const p = parseGroupCells(cells(['5', '5', '2', '2', '9']));
    expect(p.ok).toBe(true);
    expect(p.normalized).toEqual([1, 1, 2, 2, 3]);
    expect(p.renumbered).toBe(true);
  });
});

const cand = (over: Partial<AnimeCandidate>): AnimeCandidate => ({
  mal_id: 1, title: 'X', title_en: null, title_jp: null, synonyms: [], year: 2020,
  type: 'TV', episodes: 12, url: 'https://myanimelist.net/anime/1', image: null,
  members: 1000, score: 0, ...over,
});

describe('MAL re-ranking (§9.2: EN, romaji and native script land the same #1)', () => {
  const frieren = cand({
    mal_id: 52991,
    title: 'Sousou no Frieren',
    title_en: "Frieren: Beyond Journey's End",
    title_jp: '葬送のフリーレン',
    synonyms: ['Sousou no Frieren', "Frieren: Beyond Journey's End", '葬送のフリーレン', 'Frieren at the Funeral'],
    members: 1_200_000,
  });
  const decoy1 = cand({ mal_id: 2, title: 'Freezing', title_en: 'Freezing', members: 300_000, synonyms: ['Freezing'] });
  const decoy2 = cand({ mal_id: 3, title: 'Fruits Basket', title_en: 'Fruits Basket', members: 900_000, synonyms: ['Fruits Basket'] });
  const pool = [decoy1, frieren, decoy2];

  for (const q of ['frieren', 'Sousou no Frieren', '葬送のフリーレン']) {
    it(`ranks Frieren #1 for "${q}"`, () => {
      const { norm, cjk } = normalizeQuery(q);
      const ranked = rankCandidates(norm, cjk, pool);
      expect(ranked[0]?.mal_id).toBe(52991);
    });
  }
  it('drops results below the score threshold', () => {
    const { norm, cjk } = normalizeQuery('zzzzqqqq');
    expect(rankCandidates(norm, cjk, pool)).toHaveLength(0);
  });
  it('dice similarity behaves', () => {
    expect(dice('frieren', 'frieren')).toBe(1);
    expect(dice('ab', 'cd')).toBe(0);
    expect(dice('night', 'nacht')).toBeGreaterThan(0);
  });
  it('maps official MAL API nodes and ranks them the same', () => {
    const node = fromMalOfficial({
      id: 52991,
      title: 'Sousou no Frieren',
      alternative_titles: { en: "Frieren: Beyond Journey's End", ja: '葬送のフリーレン', synonyms: ['Frieren at the Funeral'] },
      main_picture: { medium: 'https://img/m.jpg', large: 'https://img/l.jpg' },
      media_type: 'tv',
      num_episodes: 28,
      start_date: '2023-09-29',
      num_list_users: 1_200_000,
    });
    expect(node.mal_id).toBe(52991);
    expect(node.title_jp).toBe('葬送のフリーレン');
    expect(node.year).toBe(2023);
    expect(node.type).toBe('TV');
    expect(node.image).toBe('https://img/l.jpg');
    expect(node.url).toBe('https://myanimelist.net/anime/52991');
    expect(node.synonyms).toContain("Frieren: Beyond Journey's End");
    const zeroEps = fromMalOfficial({ id: 1, num_episodes: 0, media_type: 'movie' });
    expect(zeroEps.episodes).toBeNull(); // MAL uses 0 for unknown
    expect(zeroEps.type).toBe('Movie');
    for (const q of ['frieren', '葬送のフリーレン']) {
      const { norm, cjk } = normalizeQuery(q);
      expect(rankCandidates(norm, cjk, [node])[0]?.mal_id).toBe(52991);
    }
  });
});

describe('sheet layout (§8.3)', () => {
  const items = [
    { item_id: 10, event_id: 1, position: 1, label: 'Genre', type: 'MCQ', options_json: '["a","b"]', visible_to_recommender: 1 },
    { item_id: 11, event_id: 1, position: 2, label: 'Why', type: 'FIB', options_json: null, visible_to_recommender: 0 },
  ] as FormItem[];
  it('column letters', () => {
    expect(colLetter(1)).toBe('A');
    expect(colLetter(26)).toBe('Z');
    expect(colLetter(27)).toBe('AA');
  });
  it("quotes the tab title in A1 ranges (hyphen breaks Google's parser unquoted)", () => {
    expect(a1('A1:T21')).toBe("'Sign-Ups'!A1:T21");
  });
  it('header marks hidden items, places Group before the derived block (v3 layout)', () => {
    const h = headerRow(items);
    expect(h[0]).toBe('Row #');
    expect(h[1]).toContain('User ID');
    expect(h[3]).toBe('MAL/AniList');    // v3: one list-link column replaces Anime + MAL
    expect(h[4]).toBe('Anime wanted');   // v7.2: the pick maximum, editable
    expect(h[5]).toBe('Genre');          // visible → no lock
    expect(h[6]).toBe('Why 🔒');         // hidden → lock suffix
    const layout = layoutOf(items);
    expect(h[layout.groupCol - 1]).toBe('Group');       // manager-editable (rev. 3)
    expect(h[layout.santaCol - 1]).toBe('Secret Santa');
    expect(h[layout.recoCol - 1]).toBe('Recommendation'); // single-pick events stay unnumbered
    expect(h[layout.recoCol]).toBe('Rec. Status');
    expect(h[layout.recoCol + 1]).toBe('Rating');
    expect(h[layout.linkCol - 1]).toBe('Review Link');
    expect(h[layout.lengthCol - 1]).toBe('Review Length');
    expect(h).not.toContain('Anime');
    expect(h).not.toContain('Given Anime');
    expect(layout.wantsCol).toBe(5);
    expect(layout.groupCol).toBe(8);     // A-E fixed + 2 items + Group
    expect(h).toHaveLength(layout.lastCol);
  });
  it('every slot carries its own review doc columns (v6)', () => {
    const h = headerRow(items, 3);
    const layout = layoutOf(items, 3);
    expect(h[layout.recoCol - 1]).toBe('Recommendation 1');
    expect(h[slotCol(layout, 2) - 1]).toBe('Recommendation 2');
    expect(h[slotCol(layout, 3) - 1]).toBe('Recommendation 3');
    expect(h[slotCol(layout, 3)]).toBe('Rec. Status 3');
    expect(h[slotCol(layout, 3) + 1]).toBe('Rating 3');
    expect(h[slotCol(layout, 3) + 2]).toBe('Review Link 3');
    expect(h[slotCol(layout, 3) + 3]).toBe('Review Length 3');
    expect(h).toHaveLength(layout.lastCol);
    // Each extra slot adds its own five columns.
    expect(layout.lastCol).toBe(layoutOf(items).lastCol + 10);
    expect(slotCol(layout, 1)).toBe(layout.recoCol);
  });
  it('reco cells mirror the approve/decline state machine', () => {
    expect(recoCell({ title: 'Frieren', year: 2023 })).toBe('Frieren (2023)');
    expect(recoCell({ title: 'Frieren', year: null })).toBe('Frieren');
    expect(recoCell({ title: null, year: null })).toBe('');
    expect(recoCell(undefined)).toBe('');
    // An empty slot stays empty — declines are the person's story, not a
    // slot's, and they live on 📊 View Status.
    expect(recoStatusCell(undefined)).toBe('');
    expect(recoStatusCell({ status: 'PENDING', final_via: null })).toBe('⏳ awaiting reply');
    expect(recoStatusCell({ status: 'FINAL', final_via: 'APPROVED' })).toBe('✅ accepted');
    expect(recoStatusCell({ status: 'FINAL', final_via: 'FORCED' })).toBe('⏩ locked at launch');
    expect(recoStatusCell({ status: 'DECLINED', final_via: null })).toBe('😞 declined');
  });
});

describe('per-participant pick maxima (v5)', () => {
  const reco = (over: Partial<RecoRow>): RecoRow => ({
    reco_id: 1, event_id: 1, signup_id: 1, slot: 1, mal_id: 1, title: 'X', title_en: null,
    year: 2020, type: 'TV', episodes: 12, url: null, image: null, status: 'PENDING',
    final_via: null, score: null, msg_id: null, note: null, doc_id: null, doc_url: null, perm_id: null,
    template_chars: 0, doc_missing: 0, doc_readonly: 0, wrote: 0, char_count: 0,
    last_edited: null, synced_at: null, created_at: 0, updated_at: 0, ...over,
  });
  it('declined picks are history — they free the slot back up', () => {
    const rows = [
      reco({ reco_id: 1, slot: 1, status: 'DECLINED' }),
      reco({ reco_id: 2, slot: 2, status: 'FINAL' }),
      reco({ reco_id: 3, slot: 3, status: 'PENDING' }),
    ];
    expect(activeRecos(rows).map((r) => r.reco_id)).toEqual([2, 3]);
    expect(finalRecos(rows).map((r) => r.reco_id)).toEqual([2]);
    expect(pendingRecos(rows).map((r) => r.reco_id)).toEqual([3]);
    expect(declinedRecos(rows).map((r) => r.reco_id)).toEqual([1]);
    // Two live picks against a maximum of three leaves room for one more.
    expect(picksLeft({ max_recos: 3 }, rows)).toBe(1);
    expect(picksLeft({ max_recos: 2 }, rows)).toBe(0);
    expect(picksLeft({ max_recos: 1 }, rows)).toBe(0);   // never negative
  });
  it('the sheet sizes its slot block to the greediest participant, capped at 3', () => {
    expect(sheetSlots([{ max_recos: 1 }, { max_recos: 3 }, { max_recos: 2 }])).toBe(3);
    expect(sheetSlots([{ max_recos: 9 }])).toBe(3);      // never past the cap
    expect(sheetSlots([])).toBe(1);
    expect(sheetSlots([{ max_recos: 0 }])).toBe(1);      // guards bad data
  });
});

describe('thread cards (v6: one embed, one review doc per anime)', () => {
  const reco = (over: Partial<RecoRow>): RecoRow => ({
    reco_id: 1, event_id: 1, signup_id: 1, slot: 1, mal_id: 1, title: 'X', title_en: null,
    year: 2020, type: 'TV', episodes: 12, url: null, image: null, status: 'FINAL',
    final_via: 'APPROVED', score: null, msg_id: null, note: null, doc_id: null, doc_url: null, perm_id: null,
    template_chars: 0, doc_missing: 0, doc_readonly: 0, wrote: 0, char_count: 0,
    last_edited: null, synced_at: null, created_at: 0, updated_at: 0, ...over,
  });
  const signup = (over: Partial<SignupRow>): SignupRow => ({
    signup_id: 1, event_id: 1, user_id: 'u1', display_name: 'A', username: 'a',
    list_url: 'https://myanimelist.net/profile/a', answers_json: '{}', row_order: 0, group_no: 1,
    declines_used: 0, reco_card_posted: 0, thread_id: null,
    mission_msg_id: null, dm_channel_id: null,
    assignment_posted: 0, reveal_posted: 0, synced_at: null,
    doc_missing: 0, wrote: 0, char_count: 0, max_recos: 3,
    created_at: 0, updated_at: 0, ...over,
  });
  const event = {
    event_id: 1, state: 'RECOMMENDING', topic: 'S', theme: null, max_declines: 2,
    reco_deadline: null, review_deadline: 1800000000,
  } as unknown as EventRow;

  const me = signup({ signup_id: 1, user_id: 'u1', display_name: 'A' });
  const giftee = signup({ signup_id: 2, user_id: 'u2', display_name: 'B', max_recos: 2 });

  type Panel = {
    embeds: Array<{ title?: string; description: string }>;
    components: Array<{ components: Array<{ custom_id?: string; label?: string }> }>;
  };

  it('is one panel with two numbered missions', () => {
    const panel = statusPanel(event, me, giftee, [], [], [
      reco({ reco_id: 9, signup_id: 1, title: 'Kaiba' }),
    ]) as Panel;
    expect(panel.embeds).toHaveLength(1);
    const d = panel.embeds[0]!.description;
    expect(panel.embeds[0]!.title).toBe('🎯 Your missions');
    expect(d).toContain('**1. Recommend anime to B**');
    expect(d).toContain('**2. Approve anime you want to review**');
    expect(d).toContain('Recommendations you got');
    // Exactly one blank line, and only where the two missions meet.
    expect(d).toContain('\n\n**2. Approve anime you want to review**');
    expect(d.split('\n\n')).toHaveLength(3);
    // No blank line between a section header and its first content line.
    expect(d).toMatch(/\*\*1\. Recommend anime to B\*\*\n[^\n]/);
    expect(d).toMatch(/\*\*2\. Approve anime you want to review\*\*\n🎁/);
  });

  it('bullets received picks with their status, declines included', () => {
    const panel = statusPanel(event, me, giftee, [], [], [
      reco({ reco_id: 9, signup_id: 1, title: 'Sousou no Frieren', status: 'DECLINED' }),
      reco({ reco_id: 10, signup_id: 1, slot: 2, title: 'Kaiba', status: 'PENDING' }),
      reco({ reco_id: 11, signup_id: 1, slot: 3, title: 'Dandadan' }),
    ]) as Panel;
    const d = panel.embeds[0]!.description;
    expect(d).toContain('• Sousou no Frieren (2020) — declined 😞');
    expect(d).toContain('• Kaiba (2020) — waiting for your reply ⏳');
    expect(d).toContain('• Dandadan (2020) — approved 😊');
    // The header counts approvals against the reader's own maximum…
    expect(d).toContain('🎁 **Recommendations you got** (1 approved / 3 at most)');
    // …and the budget closes the list rather than heading it.
    expect(d.trimEnd().endsWith('**2** Sorry😞s left')).toBe(true);
  });

  it('trims the giftee answers, never the reader own section, when over the cap', () => {
    const items: FormItem[] = Array.from({ length: 8 }, (_, i) => ({
      item_id: i + 1, event_id: 1, position: i + 1, label: `Q${i + 1}`,
      type: 'FIB', description: null, options_json: null, visible_to_recommender: 1,
    }));
    const answers = Object.fromEntries(items.map((it) => [String(it.item_id), 'x'.repeat(500)]));
    const chatty = signup({
      signup_id: 2, user_id: 'u2', display_name: 'B', max_recos: 2,
      answers_json: JSON.stringify(answers),
    });
    const panel = statusPanel(event, me, chatty, items, [], [
      reco({ reco_id: 9, signup_id: 1, title: 'Kaiba' }),
    ]) as Panel;
    const d = panel.embeds[0]!.description;
    expect(d.length).toBeLessThanOrEqual(4096);
    expect(d).toContain('**2. Approve anime you want to review**');
    expect(d).toContain('Kaiba');
    expect(d).toContain('Sorry😞s left');
  });

  it('carries no per-pick accept buttons — the pick card is where you answer', () => {
    const panel = statusPanel(event, me, giftee, [], [], [
      reco({ reco_id: 9, signup_id: 1, title: 'Kaiba', status: 'PENDING' }),
    ]) as Panel;
    const ids = panel.components.flatMap((r) => r.components.map((b) => b.custom_id));
    expect(ids.some((id) => id?.startsWith('ax:reco_ok:'))).toBe(false);
  });

  it('the assignment header bullets the picks the same way for 1 and for many', () => {
    const one = assignmentHeader(event, me, giftee, [], [
      reco({ reco_id: 5, signup_id: 2, title: 'Kaiba' }),
    ]) as { embeds: Array<{ title: string; description: string }> };
    const many = assignmentHeader(event, me, giftee, [], [
      reco({ reco_id: 5, signup_id: 2, title: 'Kaiba' }),
      reco({ reco_id: 6, signup_id: 2, slot: 2, title: 'Dandadan' }),
    ]) as { embeds: Array<{ title: string; description: string }> };
    expect(one.embeds[0]!.title).toBe('🎁 Your pick');
    expect(many.embeds[0]!.title).toBe('🎁 Your pick');
    expect(one.embeds[0]!.description).toContain('• **Kaiba (2020)**');
    expect(many.embeds[0]!.description).toContain('• **Kaiba (2020)**\n• **Dandadan (2020)**');
    expect(one.embeds[1]!.title).toBe('🎬 Your anime');
    expect(one.embeds[1]!.description).not.toMatch(/share your review/i);
    expect(many.embeds[1]!.description).not.toMatch(/share your review/i);
    // No buttons on the header — they live on each anime's own panel.
    expect((one as { components?: unknown }).components).toBeUndefined();
  });

  it('carries the Santa note on the pick card, both panel lists and the reveal', () => {
    const noted = reco({
      reco_id: 9, signup_id: 1, title: 'Kaiba', status: 'PENDING', final_via: null,
      note: 'Start with **episode 3**\nthe first two are setup',
    });
    const card = recoCard(event, me, noted) as { embeds: Array<{ description: string }> };
    // Full text, quoted line by line so its own markdown stays inside the quote.
    expect(card.embeds[0]!.description).toContain('💬 **A note from your Secret Santa:**');
    expect(card.embeds[0]!.description).toContain('> Start with **episode 3**\n> the first two are setup');
    // The panel keeps one line per pick; the reader's own list and the Santa's.
    const panel = statusPanel(event, me, giftee, [], [noted], [noted]) as Panel;
    const d = panel.embeds[0]!.description;
    expect(d.match(/> 💬 Start with \*\*episode 3\*\* the first two are setup/g)).toHaveLength(2);
    const plain = statusPanel(event, me, giftee, [], [], [reco({ reco_id: 9, signup_id: 1 })]) as Panel;
    expect(plain.embeds[0]!.description).not.toContain('💬');
    // The reveal shows the notes under the anime the reader received.
    const reveal = revealCard(me, signup({ signup_id: 3, user_id: 'u3', display_name: 'C' }),
      giftee, [noted], []) as { embeds: Array<{ description: string }> };
    expect(reveal.embeds[0]!.description).toContain('• **Kaiba (2020)**\n> 💬 Start with');
  });

  it('each anime panel carries its own Review + Rate buttons', () => {
    const card = animeCard(reco({
      reco_id: 7, signup_id: 1, title: 'Kaiba', doc_url: 'https://d/7',
    })) as {
      embeds: Array<{ title: string; url?: string }>;
      components: Array<{ components: Array<{ url?: string; custom_id?: string; label: string }> }>;
    };
    expect(card.embeds[0]!.title).toBe('Kaiba (2020)');
    expect(card.embeds[0]!.url).toBeUndefined();          // title stays unclickable
    const [review, rate] = card.components[0]!.components;
    expect(review!.url).toBe('https://d/7');
    expect(rate!.custom_id).toBe('ax:score:7');           // rates THIS anime only
    expect(rate!.label).toContain('Rate');
    // A doc that never got made just drops its button.
    const noDoc = animeCard(reco({ reco_id: 8, signup_id: 1, doc_url: null })) as {
      components: Array<{ components: Array<{ custom_id?: string }> }>;
    };
    expect(noDoc.components[0]!.components).toHaveLength(1);
    expect(noDoc.components[0]!.components[0]!.custom_id).toBe('ax:score:8');
  });

  it('the reveal bullets both sides and links each anime own review', () => {
    const theirs = [
      reco({ reco_id: 3, signup_id: 2, title: 'Kaiba', score: 8, doc_url: 'https://d/3' }),
      reco({ reco_id: 4, signup_id: 2, slot: 2, title: 'Dandadan', score: null, doc_url: null }),
    ];
    const mine = [reco({ reco_id: 9, signup_id: 1, title: 'Frieren' })];
    const card = revealCard(me, signup({ signup_id: 3, user_id: 'u3', display_name: 'C' }),
      giftee, mine, theirs) as { embeds: Array<{ description: string }> };
    const d = card.embeds[0]!.description;
    expect(d).toContain('**C** (<@u3>) was your Secret Santa.');
    expect(d).toContain('• **Frieren (2020)**');
    expect(d).toContain('appreciated your picks');
    expect(d).toContain('• B rated **Kaiba (2020)** ⭐ 8 ([review](https://d/3))');
    expect(d).toContain("• B didn't rate **Dandadan (2020)**");
  });
});

describe('MAL/AniList link validation (v3 built-in signup item)', () => {
  it('accepts profile and list URLs on both sites', () => {
    expect(normalizeListUrl('https://myanimelist.net/profile/Xinil')).toBe('https://myanimelist.net/profile/Xinil');
    expect(normalizeListUrl('https://myanimelist.net/animelist/Xinil')).toBe('https://myanimelist.net/animelist/Xinil');
    expect(normalizeListUrl('https://anilist.co/user/somebody/animelist')).toBe('https://anilist.co/user/somebody/animelist');
  });
  it('normalizes scheme-less and www-prefixed input to https', () => {
    expect(normalizeListUrl('myanimelist.net/profile/you')).toBe('https://myanimelist.net/profile/you');
    expect(normalizeListUrl('www.anilist.co/user/you')).toBe('https://www.anilist.co/user/you');
    expect(normalizeListUrl('http://myanimelist.net/profile/you')).toBe('https://myanimelist.net/profile/you');
    expect(normalizeListUrl('  https://anilist.co/user/you  ')).toBe('https://anilist.co/user/you');
  });
  it('rejects other hosts, bare domains and garbage', () => {
    expect(normalizeListUrl('https://example.com/profile/you')).toBeNull();
    expect(normalizeListUrl('https://myanimelist.net')).toBeNull();     // root path tells the Santa nothing
    expect(normalizeListUrl('https://myanimelist.net/')).toBeNull();
    expect(normalizeListUrl('https://evil.myanimelist.net.example.com/x')).toBeNull();
    expect(normalizeListUrl('not a url')).toBeNull();
    expect(normalizeListUrl('')).toBeNull();
    expect(normalizeListUrl('x'.repeat(400))).toBeNull();
  });
});

describe('small utils', () => {  it('sanitizeName strips control chars and caps length', () => {
    expect(sanitizeName('a bc')).toBe('abc');
    expect(sanitizeName('  spaced   out  ')).toBe('spaced out');
    expect(sanitizeName('x'.repeat(100))).toHaveLength(60);
    expect(sanitizeName(' ')).toBe('participant');
  });
  it('chunkLines respects both caps', () => {
    const lines = Array.from({ length: 25 }, (_, i) => `line ${i}`);
    const chunks = chunkLines(lines, 10_000, 10);
    expect(chunks).toHaveLength(3);
    expect(chunks[0]!.split('\n')).toHaveLength(10);
    const byChars = chunkLines(['aaaa', 'bbbb', 'cccc'], 9, 10);
    expect(byChars).toHaveLength(2);
  });
  it('modalFields flattens Labels and legacy Action Rows', () => {
    const fields = modalFields([
      { type: 18, component: { type: 4, custom_id: 'kw', value: 'frieren' } },
      { type: 18, component: { type: 3, custom_id: 'item:1', values: ['2'] } },
      { type: 1, components: [{ type: 4, custom_id: 'legacy', value: 'x' }] },
    ]);
    expect(fields.get('kw')).toBe('frieren');
    expect(fields.get('item:1')).toBe('2');
    expect(fields.get('legacy')).toBe('x');
  });
});

describe('timingSafeEqual (shared-secret comparison)', () => {
  it('matches only on exact equality', () => {
    expect(timingSafeEqual('s3cret', 's3cret')).toBe(true);
    expect(timingSafeEqual('s3cret', 's3crev')).toBe(false);
    expect(timingSafeEqual('s3cret', 's3cre')).toBe(false);
    expect(timingSafeEqual('', '')).toBe(true);
    expect(timingSafeEqual('', 'x')).toBe(false);
  });
});

describe('the Sorry😞s-left column (the decline count has no other home)', () => {
  const items: FormItem[] = [{
    item_id: 1, event_id: 1, position: 1, label: 'Genre',
    type: 'FIB', description: null, options_json: null, visible_to_recommender: 1,
  }];

  it('sits after Secret Santa, so Validate reads the same Group column as before', () => {
    const layout = layoutOf(items, 2);
    // A Row#, B User ID, C Display name, D MAL/AniList, E Anime wanted, F Genre, G Group, H Santa …
    expect(layout.groupCol).toBe(7);
    expect(layout.santaCol).toBe(8);
    expect(layout.declinesCol).toBe(9);
    expect(layout.recoCol).toBe(10);
  });

  it('is headed and positioned to match the data row', () => {
    const header = headerRow(items, 1);
    expect(header[layoutOf(items, 1).declinesCol - 1]).toBe('Sorry😞s left');
  });

  it('reports the remaining budget and never goes negative', () => {
    expect(declinesLeftCell({ declines_used: 0 }, { max_declines: 2 })).toBe(2);
    expect(declinesLeftCell({ declines_used: 2 }, { max_declines: 2 })).toBe(0);
    expect(declinesLeftCell({ declines_used: 5 }, { max_declines: 2 })).toBe(0);
  });
});

describe('sheet grid width (Sheets rejects a range starting past the last column)', () => {
  const widest: FormItem[] = Array.from({ length: MAX_ITEMS }, (_, i) => ({
    item_id: i + 1, event_id: 1, position: i + 1, label: `Q${i + 1}`,
    type: 'FIB', description: null, options_json: null, visible_to_recommender: 1,
  }));

  it('covers the widest layout AND the sweep that reaches past it', () => {
    const layout = layoutOf(widest, MAX_PICKS);
    // The data block must fit…
    expect(layout.lastCol).toBeLessThanOrEqual(SHEET_COLUMNS);
    // …and so must the trailing-column sweep, which starts at lastCol + 1.
    // A range that merely overlaps the grid is clamped by Sheets; one that
    // starts beyond it is a hard 400, which used to break every sheet write.
    expect(layout.lastCol + 12).toBeLessThanOrEqual(SHEET_COLUMNS);
  });

  it('is wider than Google\'s 26-column default, which the layout overruns', () => {
    expect(layoutOf(widest, MAX_PICKS).lastCol).toBeGreaterThan(26);
    expect(SHEET_COLUMNS).toBeGreaterThan(26);
  });
});

describe('the validate report shows what order was adopted', () => {
  const base = {
    ok: true as const, n: 3, sizes: [3], errors: [], warnings: [], notes: [], missing: [],
    orderSource: 'positions' as const,
  };

  it('spells out the adopted order and where it came from, so a mismatch is visible', () => {
    const out = validateReport({ ...base, order: ['A', 'B', 'C'] });
    expect(out).toContain('✅ **3** participants');
    expect(out).toContain('**Order adopted** (from the row positions): A → B → C');
    const typed = validateReport({ ...base, order: ['B', 'A', 'C'], orderSource: 'numbers' });
    expect(typed).toContain('**Order adopted** (from the Row # numbers you typed): B → A → C');
  });

  it('truncates a long order rather than flooding the reply', () => {
    const many = Array.from({ length: 20 }, (_, i) => `P${i + 1}`);
    const out = validateReport({ ...base, n: 20, sizes: [20], order: many });
    expect(out).toContain('P1 → P2');
    expect(out).toContain('(+8)');
    expect(out).not.toContain('P13');
  });

  it('surfaces a filter-view warning alongside the success line', () => {
    const out = validateReport({
      ...base, order: ['A', 'B', 'C'], warnings: ['This tab has a **filter view**.'],
    });
    expect(out).toContain('✅ **3** participants');
    expect(out).toContain('⚠ This tab has a **filter view**.');
  });

  it('says nothing about order when validation failed', () => {
    const out = validateReport({
      ok: false, n: 0, sizes: [], errors: ['boom'], warnings: [], notes: [], missing: [], order: [],
      orderSource: 'positions',
    });
    expect(out).toContain('❌ Validation failed');
    expect(out).not.toContain('Order adopted');
  });
});

describe('the loop order the sheet expresses (Row # numbers vs. row positions)', () => {
  // Rows as the bot last wrote them: A=1, B=2, C=3, D=4.
  const row = (sheetPos: number, rowNoRaw: string, expected: number | null) =>
    ({ sheetRow: sheetPos + 2, sheetPos, rowNoRaw, expected });

  it('untouched numbers → the positions are the order (whole-row drags carry their numbers along)', () => {
    // D was dragged up to second place: positions changed, every cell still
    // holds the number the bot wrote.
    const r = sheetOrder([row(0, '1', 1), row(1, '4', 4), row(2, '2', 2), row(3, '3', 3)]);
    expect(r.source).toBe('positions');
    expect(r.indices).toEqual([0, 1, 2, 3]);
    expect(r.errors).toEqual([]);
  });

  it('an edited number → the numbers are the order', () => {
    // The manager typed 0.5 on D to move it first — nothing moved on the sheet.
    const r = sheetOrder([row(0, '1', 1), row(1, '2', 2), row(2, '3', 3), row(3, '0.5', 4)]);
    expect(r.source).toBe('numbers');
    expect(r.indices).toEqual([3, 0, 1, 2]);
  });

  it('decimals slot between integers', () => {
    const r = sheetOrder([row(0, '1', 1), row(1, '2', 2), row(2, '3', 3), row(3, '1.5', 4)]);
    expect(r.indices).toEqual([0, 3, 1, 2]);
  });

  it('the number you type takes that spot — the untouched row at the same value follows', () => {
    // Typing "1" on D means "D first", not "D after A".
    const r = sheetOrder([row(0, '1', 1), row(1, '2', 2), row(2, '3', 3), row(3, '1', 4)]);
    expect(r.indices).toEqual([3, 0, 1, 2]);
  });

  it('a row never adopted, or a blank cell, keeps its place among the numbers', () => {
    const r = sheetOrder([row(0, '2', 1), row(1, '', 2), row(2, '3', 3)]);
    expect(r.source).toBe('numbers');
    // A moved to 2 (edited, wins the tie with B whose blank cell reads as its old 2).
    expect(r.indices).toEqual([0, 1, 2]);
    const never = sheetOrder([row(0, '3', null), row(1, '1', 1)]);
    // A's number cannot be compared to anything (never adopted) → not an edit.
    expect(never.source).toBe('positions');
  });

  it('rejects garbage naming the row, and falls back to positions', () => {
    const r = sheetOrder([row(0, '1', 1), row(1, 'first', 2)]);
    expect(r.errors).toEqual(['Row 3: Row # must be a number, got `first`.']);
    expect(r.source).toBe('positions');
    expect(r.indices).toEqual([0, 1]);
  });
});

describe('input columns are found by header name, with the layout as fallback', () => {
  const items: FormItem[] = [
    { item_id: 10, event_id: 1, position: 1, label: 'Genre', type: 'MCQ', description: null, options_json: '["a","b"]', visible_to_recommender: 1 },
    { item_id: 11, event_id: 1, position: 2, label: 'Why', type: 'FIB', description: null, options_json: null, visible_to_recommender: 0 },
  ];

  it('reads the current layout', () => {
    const cols = sheetColumns(headerRow(items, 2), items);
    expect(cols.rowNo).toBe(0);
    expect(cols.userId).toBe(1);
    expect(cols.wants).toBe(4);
    expect(cols.items.get(10)).toBe(5);
    expect(cols.items.get(11)).toBe(6);     // "Why 🔒"
    expect(cols.group).toBe(layoutOf(items).groupCol - 1);
  });

  it('reads a sheet written by the previous layout (no Anime wanted column)', () => {
    const old = ['Row #', 'User ID 🔑', 'Display name', 'MAL/AniList', 'Genre', 'Why 🔒', 'Group', 'Secret Santa'];
    const cols = sheetColumns(old, items);
    expect(cols.wants).toBeNull();          // never read as an item's answers
    expect(cols.group).toBe(6);             // where that sheet has it, not where the layout would
    expect(cols.items.get(10)).toBe(4);
  });

  it('falls back to the layout when the header is missing or renamed', () => {
    const cols = sheetColumns([], items);
    expect(cols.group).toBe(layoutOf(items).groupCol - 1);
    expect(cols.items.get(10)).toBe(5);
    expect(cols.wants).toBeNull();
    const renamed = sheetColumns(['#', 'ID', 'Name', 'List', 'Anime wanted', 'Genre', 'Why 🔒', 'Team'], items);
    expect(cols.userId).toBe(1);
    expect(renamed.group).toBe(7);          // layout fallback lands on the same column
    expect(renamed.wants).toBe(4);
  });

  it('parses the Anime wanted cell', () => {
    expect(parseWants('')).toEqual({ value: null, error: null });
    expect(parseWants(' 2 ')).toEqual({ value: 2, error: null });
    expect(parseWants('3')).toEqual({ value: 3, error: null });
    expect(parseWants('0').error).toContain('1–3');
    expect(parseWants('4').error).toContain('1–3');
    expect(parseWants('two').error).toContain('two');
  });
});

describe('roster edits during recommending (planRoster)', () => {
  const signup = (over: Partial<SignupRow>): SignupRow => ({
    signup_id: 1, event_id: 1, user_id: '100000000000000001', display_name: 'A', username: 'a',
    list_url: '', answers_json: '{}', row_order: 0, group_no: 1, declines_used: 0,
    reco_card_posted: 1, thread_id: 't', mission_msg_id: 'm', dm_channel_id: null,
    assignment_posted: 0, reveal_posted: 0, synced_at: null, doc_missing: 0, wrote: 0,
    char_count: 0, max_recos: 2, created_at: 0, updated_at: 0, ...over,
  });
  const reco = (over: Partial<RecoRow>): RecoRow => ({
    reco_id: 1, event_id: 1, signup_id: 1, slot: 1, mal_id: 1, title: 'X', title_en: null,
    year: 2020, type: 'TV', episodes: 12, url: null, image: null, status: 'PENDING',
    final_via: null, score: null, msg_id: 'c', note: null, doc_id: null, doc_url: null, perm_id: null,
    template_chars: 0, doc_missing: 0, doc_readonly: 0, wrote: 0, char_count: 0,
    last_edited: null, synced_at: null, created_at: 0, updated_at: 0, ...over,
  });
  const uid = (n: number) => `10000000000000000${n}`;
  // One loop of four: A B C D. B is A's Santa, C is B's, D is C's, A is D's.
  const A = signup({ signup_id: 1, user_id: uid(1), display_name: 'A', row_order: 0 });
  const B = signup({ signup_id: 2, user_id: uid(2), display_name: 'B', row_order: 1 });
  const C = signup({ signup_id: 3, user_id: uid(3), display_name: 'C', row_order: 2 });
  const D = signup({ signup_id: 4, user_id: uid(4), display_name: 'D', row_order: 3 });
  const loop = [A, B, C, D];
  const sheetRow = (s: { user_id: string }, i: number, over: Partial<RosterSheetRow> = {}): RosterSheetRow =>
    ({ userId: s.user_id, sheetRow: i + 2, groupRaw: '1', wantsRaw: '2', listUrl: '', answers: {}, ...over });
  const sheetOf = (rows: Array<{ user_id: string } | RosterSheetRow>) =>
    rows.map((r, i) => ('userId' in r ? { ...r, sheetRow: i + 2 } : sheetRow(r, i)));
  const noRecos: RecoMap = new Map();
  const members = new Map([[uid(9), { displayName: 'E', username: 'e' }]]);

  it('an unchanged sheet applies nothing', () => {
    const plan = planRoster(loop, sheetOf(loop), noRecos, members);
    expect(plan.ok).toBe(true);
    expect(plan.hasChanges).toBe(false);
    expect(plan.santaChanges).toEqual([]);
    expect(plan.refresh.size).toBe(0);
    expect(plan.order.map((e) => e.name)).toEqual(['A', 'B', 'C', 'D']);
    expect(rosterReport(plan)).toContain('nothing to apply');
  });

  it('a deleted row removes the person and closes the loop around them', () => {
    // C had sent B two picks (one accepted) and B had declined one.
    const recos: RecoMap = new Map([[B.signup_id, [
      reco({ reco_id: 1, signup_id: 2, status: 'FINAL', final_via: 'APPROVED' }),
      reco({ reco_id: 2, signup_id: 2, slot: 2, status: 'DECLINED' }),
      reco({ reco_id: 3, signup_id: 2, slot: 3 }),
    ]]]);
    const plan = planRoster(loop, sheetOf([A, B, D]), recos, members);
    expect(plan.ok).toBe(true);
    expect(plan.removed.map((s) => s.display_name)).toEqual(['C']);
    expect(plan.order.map((e) => [e.name, e.group])).toEqual([['A', 1], ['B', 1], ['D', 1]]);
    // B's Santa was C → now D; everything B had received goes, budget resets.
    expect(plan.santaChanges).toHaveLength(1);
    const change = plan.santaChanges[0]!;
    expect(change.who.name).toBe('B');
    expect(change.from?.name).toBe('C');
    expect(change.to.name).toBe('D');
    expect(change.picksLost).toBe(3);
    // D used to pick for C and now picks for B.
    expect(plan.missionChanges.map((m) => [m.who.name, m.to.name])).toEqual([['D', 'B']]);
    expect([...plan.refresh].sort()).toEqual([2, 4]);
    const report = rosterReport(plan);
    expect(report).toContain('**D** now picks for **B** (was **C**) — B loses 3 picks');
    expect(report).toContain('**Remove (1):** **C**');
  });

  it('a new row joins the loop right after the existing row above it', () => {
    // E inserted between B and C: A B E C D.
    const E = { userId: uid(9), sheetRow: 0, groupRaw: '', wantsRaw: '3', listUrl: 'https://anilist.co/user/e', answers: { '10': 'mecha' } };
    const plan = planRoster(loop, sheetOf([A, B, E, C, D]), noRecos, members);
    expect(plan.ok).toBe(true);
    expect(plan.added).toHaveLength(1);
    expect(plan.added[0]).toMatchObject({ userId: uid(9), displayName: 'E', maxRecos: 3, listUrl: 'https://anilist.co/user/e', answers: { '10': 'mecha' } });
    expect(plan.order.map((e) => e.name)).toEqual(['A', 'B', 'E', 'C', 'D']);
    // B's Santa was C → now E; E's Santa is C (new); C now picks for E.
    expect(plan.santaChanges.map((c) => [c.who.name, c.from?.name ?? null, c.to.name]))
      .toEqual([['B', 'C', 'E'], ['E', null, 'C']]);
    expect(plan.missionChanges.map((m) => [m.who.name, m.to.name])).toEqual([['C', 'E']]);
    expect([...plan.refresh].sort()).toEqual([2, 3]);
    expect(rosterReport(plan)).toContain('**E** now picks for **B** (was **C**)');
    expect(rosterReport(plan)).toContain('**C** now picks for **E** (new)');
  });

  it('a new row at the top of the sheet joins the front of its loop', () => {
    const E = { userId: uid(9), sheetRow: 0, groupRaw: '', wantsRaw: '', listUrl: '', answers: {} };
    const plan = planRoster(loop, sheetOf([E, A, B, C, D]), noRecos, members);
    expect(plan.order.map((e) => e.name)).toEqual(['E', 'A', 'B', 'C', 'D']);
    expect(plan.added[0]!.maxRecos).toBe(1);        // blank Anime wanted → 1
    // E's Santa is A; D's Santa was A → now E. (Listed in loop order.)
    expect(plan.santaChanges.map((c) => [c.who.name, c.to.name])).toEqual([['E', 'A'], ['D', 'E']]);
  });

  it('refuses a removal that leaves a one-person loop, and a sheet with too few people', () => {
    const pair = [
      signup({ signup_id: 1, user_id: uid(1), display_name: 'A', group_no: 1 }),
      signup({ signup_id: 2, user_id: uid(2), display_name: 'B', group_no: 1, row_order: 1 }),
      signup({ signup_id: 3, user_id: uid(3), display_name: 'C', group_no: 2, row_order: 2 }),
      signup({ signup_id: 4, user_id: uid(4), display_name: 'D', group_no: 2, row_order: 3 }),
    ];
    const plan = planRoster(pair, sheetOf([pair[0]!, pair[1]!, pair[2]!]), noRecos, members);
    expect(plan.ok).toBe(false);
    expect(plan.errors[0]).toContain('Loop 2 would have only **1** member (**C**)');
    const two = planRoster(loop, sheetOf([A]), noRecos, members);
    expect(two.ok).toBe(false);
    expect(two.errors.some((e) => e.includes('at least 2'))).toBe(true);
  });

  it('a new group number on a new row needs company too', () => {
    const E = { userId: uid(9), sheetRow: 0, groupRaw: '2', wantsRaw: '', listUrl: '', answers: {} };
    const plan = planRoster(loop, sheetOf([A, B, C, D, E]), noRecos, members);
    expect(plan.ok).toBe(false);
    expect(plan.errors[0]).toContain('Loop 2 would have only **1** member (**E**)');
  });

  it('an id that belongs to nobody in the server is an error, and so is a mangled key', () => {
    const stranger = { userId: uid(8), sheetRow: 0, groupRaw: '', wantsRaw: '', listUrl: '', answers: {} };
    const plan = planRoster(loop, sheetOf([A, B, C, D, stranger]), noRecos, members);
    expect(plan.ok).toBe(false);
    expect(plan.errors[0]).toContain('is not a member of this server');
    const mangled = planRoster(loop, sheetOf([A, B, C, sheetRow(D, 3, { userId: 'abc' })]), noRecos, members);
    expect(mangled.ok).toBe(false);
    expect(mangled.errors[0]).toContain('not a valid Discord id');
  });

  it('order and Group are locked: edits there only warn and are restored', () => {
    const plan = planRoster(loop, sheetOf([B, A, sheetRow(C, 2, { groupRaw: '2' }), D]), noRecos, members);
    expect(plan.ok).toBe(true);
    expect(plan.hasChanges).toBe(false);
    expect(plan.lockedEdits).toBe(true);
    expect(plan.order.map((e) => [e.name, e.group])).toEqual([['A', 1], ['B', 1], ['C', 1], ['D', 1]]);
    expect(plan.warnings.some((w) => w.includes('Row order is locked'))).toBe(true);
    expect(plan.warnings.some((w) => w.includes('Group column is locked') && w.includes('**C**'))).toBe(true);
  });

  it('Anime wanted can change, never below the picks already live', () => {
    const recos: RecoMap = new Map([[A.signup_id, [
      reco({ reco_id: 1, signup_id: 1, status: 'FINAL', final_via: 'APPROVED' }),
      reco({ reco_id: 2, signup_id: 1, slot: 2, status: 'DECLINED' }),
    ]]]);
    const up = planRoster(loop, sheetOf([sheetRow(A, 0, { wantsRaw: '3' }), B, C, D]), recos, members);
    expect(up.ok).toBe(true);
    expect(up.hasChanges).toBe(true);
    expect(up.wants).toMatchObject([{ from: 2, to: 3 }]);
    expect(up.santaChanges).toEqual([]);
    expect([...up.refresh].sort()).toEqual([1, 2]);   // A and A's Santa (B)
    const down = planRoster(loop, sheetOf([sheetRow(A, 0, { wantsRaw: '1' }), B, C, D]), recos, members);
    expect(down.ok).toBe(true);                        // one live pick fits in 1
    expect(down.wants).toMatchObject([{ from: 2, to: 1 }]);
    const tooLow = planRoster(loop, sheetOf([sheetRow(A, 0, { wantsRaw: '1' }), B, C, D]),
      new Map([[A.signup_id, [reco({ reco_id: 1, signup_id: 1 }), reco({ reco_id: 2, signup_id: 1, slot: 2 })]]]),
      members);
    expect(tooLow.ok).toBe(false);
    expect(tooLow.errors[0]).toContain('already has 2 live picks');
  });

  it('closes the gap when a whole loop is removed, keeping the others in order', () => {
    const two = [
      signup({ signup_id: 1, user_id: uid(1), display_name: 'A', group_no: 1, row_order: 0 }),
      signup({ signup_id: 2, user_id: uid(2), display_name: 'B', group_no: 1, row_order: 1 }),
      signup({ signup_id: 3, user_id: uid(3), display_name: 'C', group_no: 2, row_order: 2 }),
      signup({ signup_id: 4, user_id: uid(4), display_name: 'D', group_no: 2, row_order: 3 }),
    ];
    const plan = planRoster(two, sheetOf([two[2]!, two[3]!]), noRecos, members);
    expect(plan.ok).toBe(true);
    expect(plan.order.map((e) => [e.name, e.group])).toEqual([['C', 1], ['D', 1]]);
    expect(plan.sizes).toEqual([2]);
    expect(plan.santaChanges).toEqual([]);    // the pair is untouched
  });

  it('the signature pins exactly what the confirm applies', () => {
    const a = planRoster(loop, sheetOf([A, B, D]), noRecos, members);
    const b = planRoster(loop, sheetOf([A, B, D]), noRecos, members);
    const c = planRoster(loop, sheetOf([A, D]), noRecos, members);
    expect(planSignature(a)).toBe(planSignature(b));
    expect(planSignature(a)).not.toBe(planSignature(c));
  });
});

describe('a note travels with a recommendation', () => {
  it('cleanNote trims, strips control characters, keeps line breaks, caps at 200', () => {
    expect(cleanNote('  hello\r\nworld\u0007  ')).toBe('hello\nworld');
    expect(cleanNote('   ')).toBeNull();
    expect(cleanNote('')).toBeNull();
    expect(cleanNote('x'.repeat(600))).toHaveLength(200);
  });

  it('the prepare job reads its cleanup payload defensively', () => {
    expect(parseCleanup('')).toEqual({ cards: [], posts: [] });
    expect(parseCleanup('{"gallery":true}')).toEqual({ cards: [], posts: [] });
    expect(parseCleanup('not json')).toEqual({ cards: [], posts: [] });
    expect(parseCleanup(JSON.stringify({ cleanup: { cards: [{ ch: 'a', id: 'b' }, { ch: 1 }], posts: [{ ch: 'a', content: 'hi' }, null] } })))
      .toEqual({ cards: [{ ch: 'a', id: 'b' }], posts: [{ ch: 'a', content: 'hi' }] });
  });
});

describe('default event title', () => {
  const at = (iso: string) => defaultTitle(Date.parse(iso) / 1000, 'America/Chicago');
  it('is year-first, numbered, with no winter', () => {
    expect(at('2027-01-15T12:00:00Z')).toBe('2027-1 Spring');
    expect(at('2027-05-15T12:00:00Z')).toBe('2027-2 Summer');
    expect(at('2027-12-15T12:00:00Z')).toBe('2027-3 Fall');
    // Still New Year's Eve in Chicago.
    expect(at('2027-01-01T03:00:00Z')).toBe('2026-3 Fall');
  });
});
