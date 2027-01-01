// Signup wizard (v3): Modal A (picks + MAL/AniList link + items 1–3) →
// optional Modal B (items 4–8) → summary card → confirm. No anime is picked at signup
// anymore — the built-in form item is the participant's list link, which their
// Secret Santa later uses to choose FOR them (handlers/reco.ts). Wizard
// progress lives in signup_drafts because every modal/select is a separate
// stateless interaction; drafts expire after 30 minutes.

import type { DraftRow, EventRow, FormItem } from '../types';
import { modalFields } from '../types';
import { animeCard } from '../cards';
import { btn, editMessage, editOriginal, embed, modalSelect, modalText, postMessage, respond, row, Style } from '../discord';
import type { RecoRow, SignupRow } from '../types';
import { activeRecos, answersOf, countSignups, getItems, getSignup, optionsOf, orderedSignups } from '../db';
import { MAX_PICKS, rewriteSheet, sheetSlots, writeRecoCells, writeRecoCellsByUserId, writeSignupRow } from '../sheet';
import { refreshGallery } from '../gallery';
import { buildLoops, normalizeListUrl, now, sanitizeName, truncate } from '../util';
import { bg, HCtx, stale, throttledCountRepaint } from './common';
import { ruleFor } from './blacklist';

const DRAFT_TTL = 30 * 60;
const BLOCKED_MSG = '🔒 You cannot sign up for this exchange. Please ask a manager if you think this is a mistake.';

// The list link travels inside partial_answers_json under this key — item ids
// are numeric strings, so it can never collide.
const LINK_KEY = 'link';

// ----------------------------------------------------------------- drafts

async function loadDraft(c: HCtx, eventId: number): Promise<DraftRow | null> {
  const d = await c.env.DB
    .prepare('SELECT * FROM signup_drafts WHERE event_id = ?1 AND user_id = ?2')
    .bind(eventId, c.userId).first<DraftRow>();
  if (!d) return null;
  if (d.expires_at < now()) {
    await c.env.DB.prepare('DELETE FROM signup_drafts WHERE event_id = ?1 AND user_id = ?2')
      .bind(eventId, c.userId).run();
    return null;
  }
  return d;
}

function saveDraft(c: HCtx, eventId: number, d: Partial<DraftRow> & { step: DraftRow['step'] }): Promise<unknown> {
  return c.env.DB.prepare(
    `INSERT OR REPLACE INTO signup_drafts
       (event_id, user_id, step, keyword, partial_answers_json, candidates_json, chosen_json, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
  ).bind(
    eventId, c.userId, d.step, d.keyword ?? null, d.partial_answers_json ?? '{}',
    d.candidates_json ?? null, d.chosen_json ?? null, now() + DRAFT_TTL,
  ).run();
}

function deleteDraft(c: HCtx, eventId: number): Promise<unknown> {
  return c.env.DB.prepare('DELETE FROM signup_drafts WHERE event_id = ?1 AND user_id = ?2')
    .bind(eventId, c.userId).run();
}

const parseJson = <T>(s: string | null, fallback: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : fallback;
  } catch {
    return fallback;
  }
};

// ----------------------------------------------------------- modal builders

// Modal A holds the picks select + the list link + 3 items (Discord's cap is
// five components per modal); Modal B takes the next five.
const itemsA = (items: FormItem[]) => items.slice(0, 3);
const itemsB = (items: FormItem[]) => items.slice(3, 8);

function itemComponent(it: FormItem, answers: Record<string, string>): Record<string, unknown> {
  const prev = answers[String(it.item_id)];
  const description = it.description ?? undefined;
  if (it.type === 'MCQ') {
    return modalSelect(`item:${it.item_id}`, it.label, optionsOf(it).map((o, idx) => ({
      label: o, value: String(idx), default: prev === o,
    })), { description });
  }
  return modalText(`item:${it.item_id}`, it.label, { paragraph: true, value: prev ?? '', max: 500, description });
}

export const LINK_LABEL_DEFAULT = 'Link of your MAL/AniList';
export const LINK_DESC_DEFAULT =
  'N/A if you have none — your Secret Santa studies this to pick for you';

function modalA(e: EventRow, items: FormItem[], answers: Record<string, string>): Response {
  const picks = picksOf(answers, 1);
  return respond.modal('axm:signup_a', 'Sign up — step 1', [
    modalSelect(PICKS_KEY, 'How many anime do you want?',
      Array.from({ length: MAX_PICKS }, (_, i) => i + 1).map((n) => ({
        label: n === 1 ? '1 anime' : `up to ${n} anime`,
        value: String(n),
        default: n === picks,
      })),
      { description: 'A maximum — your Secret Santa may send fewer' },
    ),
    modalText(LINK_KEY, e.link_label || LINK_LABEL_DEFAULT, {
      value: answers[LINK_KEY] ?? '', max: 300,
      placeholder: 'https://myanimelist.net/profile/you — or anilist.co/user/you',
      description: e.link_desc || LINK_DESC_DEFAULT,
    }),
    ...itemsA(items).map((it) => itemComponent(it, answers)),
  ]);
}

function modalB(items: FormItem[], answers: Record<string, string>): Response {
  return respond.modal('axm:signup_b', 'Sign up — step 2', [
    ...itemsB(items).map((it) => itemComponent(it, answers)),
  ]);
}

/** Map submitted `item:{id}` fields to {item_id: answer text} (MCQ index → option text). */
function collectAnswers(items: FormItem[], fields: Map<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const it of items) {
    const raw = fields.get(`item:${it.item_id}`);
    if (raw === undefined) continue;
    if (it.type === 'MCQ') {
      const opt = optionsOf(it)[Number(raw)];
      if (opt !== undefined) out[String(it.item_id)] = opt;
    } else {
      out[String(it.item_id)] = raw.trim();
    }
  }
  return out;
}

/** Answers to prefill the wizard with: draft first, else the stored signup. */
function prefillAnswers(
  draft: DraftRow | null,
  existing: SignupRow | null,
): Record<string, string> {
  if (draft) return parseJson<Record<string, string>>(draft.partial_answers_json, {});
  if (existing) {
    return {
      ...answersOf(existing),
      [LINK_KEY]: existing.list_url,
      [PICKS_KEY]: String(existing.max_recos),
    };
  }
  return {};
}

// ------------------------------------------------------------ wizard steps

/** [📝 Sign Up/Edit] → Modal A, prefilled from draft ?? existing signup —
 *  one button covers first-time signup and edits alike. */
export async function signupStart(c: HCtx): Promise<Response> {
  const e = c.event;
  if (!e || e.state !== 'SIGNUP_OPEN') {
    return stale(c, e && ['MATCHING', 'PREPARING', 'RECOMMENDING', 'LAUNCHING', 'RUNNING', 'CLOSING', 'REVEALED'].includes(e.state)
      ? 'Sign-ups are closed.' : 'No sign-up is open right now.');
  }
  const existing = await getSignup(c.env, e.event_id, c.userId);
  if (!existing) {
    if (await ruleFor(c) === 'block') return respond.ephemeral({ content: BLOCKED_MSG });
    const n = await countSignups(c.env, e.event_id);
    if (n >= c.cfg.maxParticipants) {
      return respond.ephemeral({ content: `⚠ The event is full (**${c.cfg.maxParticipants}** participants).` });
    }
  }
  const items = await getItems(c.env, e.event_id);
  const draft = await loadDraft(c, e.event_id);
  return modalA(e, items, prefillAnswers(draft, existing));
}

/**
 * Modal A submit — pure D1 work (no search anymore), so it responds directly:
 * link validation error, the Continue (2/2) step, or the summary card.
 * Opened from the panel (public message) → fresh ephemeral; opened from a
 * wizard button (flags 64) → update that ephemeral in place (§13.1).
 */
export async function signupModalA(c: HCtx): Promise<Response> {
  const e = c.event;
  if (!e || e.state !== 'SIGNUP_OPEN') return stale(c, 'Sign-ups are not open.');
  const items = await getItems(c.env, e.event_id);
  const fields = modalFields(c.i.data?.components);
  const rawLink = (fields.get(LINK_KEY) ?? '').trim();
  const prevDraft = await loadDraft(c, e.event_id);
  const answers = {
    ...parseJson<Record<string, string>>(prevDraft?.partial_answers_json ?? null, {}),
    ...collectAnswers(itemsA(items), fields),
    [LINK_KEY]: rawLink,
    [PICKS_KEY]: fields.get(PICKS_KEY) ?? '1',
  };
  const fromEphemeral = ((c.i.message?.flags ?? 0) & 64) !== 0;
  const reply = (payload: Record<string, unknown>) =>
    fromEphemeral ? respond.update(payload) : respond.ephemeral(payload);

  const link = normalizeListUrl(rawLink);
  if (!link) {
    await saveDraft(c, e.event_id, { step: 'A_DONE', partial_answers_json: JSON.stringify(answers) });
    return reply({
      content:
        '⚠ That doesn\'t look like a MAL/AniList link. Use your profile or list URL, e.g.\n' +
        '`https://myanimelist.net/profile/you` · `https://myanimelist.net/animelist/you` · `https://anilist.co/user/you`',
      embeds: [],
      components: [row(
        btn('ax:signup_again', '✏ Fix my sign-up', Style.PRIMARY),
        // Escape hatch for lists that live elsewhere — kept as typed.
        ...(rawLink ? [btn('ax:signup_force', '⚠ Proceed anyway', Style.DANGER)] : []),
      )],
    });
  }
  answers[LINK_KEY] = link;
  await saveDraft(c, e.event_id, { step: 'A_DONE', partial_answers_json: JSON.stringify(answers) });
  return reply(nextStep(items, answers));
}

/** After step 1 is stored: the Continue (2/2) prompt, or straight to summary. */
function nextStep(items: FormItem[], answers: Record<string, string>): Record<string, unknown> {
  if (itemsB(items).length > 0) {
    return {
      content: `🔗 List saved — one more step for the remaining questions.`,
      embeds: [],
      components: [row(
        btn('ax:signup_cont', 'Continue (2/2)', Style.PRIMARY),
        btn('ax:signup_again', '✏ Back to step 1'),
      )],
    };
  }
  return summaryCard(items, answers);
}

/** [⚠ Proceed anyway] — keep the non-MAL/AniList link exactly as typed. */
export async function signupForce(c: HCtx): Promise<Response> {
  const e = c.event;
  if (!e || e.state !== 'SIGNUP_OPEN') return stale(c, 'Sign-ups are not open.');
  const draft = await loadDraft(c, e.event_id);
  const answers = parseJson<Record<string, string>>(draft?.partial_answers_json ?? null, {});
  if (!draft || !(answers[LINK_KEY] ?? '').trim()) {
    return respond.update({ content: '⏳ This wizard expired — press **📝 Sign Up/Edit** to start again.', embeds: [], components: [] });
  }
  const items = await getItems(c.env, e.event_id);
  return respond.update(nextStep(items, answers));
}

/** [Continue (2/2)] → Modal B prefilled. */
export async function signupContinue(c: HCtx): Promise<Response> {
  const e = c.event;
  if (!e || e.state !== 'SIGNUP_OPEN') return stale(c, 'Sign-ups are not open.');
  const draft = await loadDraft(c, e.event_id);
  if (!draft) {
    return respond.ephemeral({ content: '⏳ This wizard expired — press **📝 Sign Up/Edit** to start again.' });
  }
  const items = await getItems(c.env, e.event_id);
  const existing = await getSignup(c.env, e.event_id, c.userId);
  const answers = {
    ...(existing ? answersOf(existing) : {}),
    ...parseJson<Record<string, string>>(draft.partial_answers_json, {}),
  };
  return modalB(items, answers);
}

/** Modal B submit → merged answers → summary card (type 7 swaps the wizard message). */
export async function signupModalB(c: HCtx): Promise<Response> {
  const e = c.event;
  if (!e || e.state !== 'SIGNUP_OPEN') return stale(c, 'Sign-ups are not open.');
  const draft = await loadDraft(c, e.event_id);
  if (!draft) {
    return respond.ephemeral({ content: '⏳ This wizard expired — press **📝 Sign Up/Edit** to start again.' });
  }
  const items = await getItems(c.env, e.event_id);
  const answers = {
    ...parseJson<Record<string, string>>(draft.partial_answers_json, {}),
    ...collectAnswers(itemsB(items), modalFields(c.i.data?.components)),
  };
  await saveDraft(c, e.event_id, { ...draft, step: 'B_DONE', partial_answers_json: JSON.stringify(answers) });
  return respond.update(summaryCard(items, answers));
}

/** [✏ Fix my sign-up / Back to step 1] → Modal A with previous values prefilled. */
export async function signupAgain(c: HCtx): Promise<Response> {
  const e = c.event;
  if (!e || e.state !== 'SIGNUP_OPEN') return stale(c, 'Sign-ups are not open.');
  const draft = await loadDraft(c, e.event_id);
  const existing = await getSignup(c.env, e.event_id, c.userId);
  const items = await getItems(c.env, e.event_id);
  return modalA(e, items, prefillAnswers(draft, existing));
}

/** [↺ Start Over] → wipe the draft → blank Modal A. */
export async function signupRestart(c: HCtx): Promise<Response> {
  const e = c.event;
  if (!e || e.state !== 'SIGNUP_OPEN') return stale(c, 'Sign-ups are not open.');
  await deleteDraft(c, e.event_id);
  const items = await getItems(c.env, e.event_id);
  return modalA(e, items, {});
}

// How many anime the participant is willing to receive — their own call, the
// first field of the form, travelling through the wizard with the answers.
const PICKS_KEY = 'picks';

const picksOf = (answers: Record<string, string>, fallback = 1): number => {
  const n = parseInt(answers[PICKS_KEY] ?? '', 10);
  return n >= 1 && n <= MAX_PICKS ? n : Math.min(MAX_PICKS, Math.max(1, fallback));
};

function summaryCard(
  items: FormItem[], answers: Record<string, string>,
): Record<string, unknown> {
  const link = answers[LINK_KEY] ?? '—';
  const offSite = link !== '—' && !normalizeListUrl(link) ? ' ⚠ *(not a MAL/AniList link)*' : '';
  const picks = picksOf(answers);
  return {
    content: 'Almost done — confirm your sign-up:',
    embeds: [embed({
      title: '📝 Your sign-up',
      description:
        `**Anime you want:** at most **${picks}** — your Secret Santa may send fewer.\n` +
        `**Your list:** ${link}${offSite}\n*Your Secret Santa studies this to pick your anime.*`,
      fields: items.map((it) => ({
        name: `${it.label}${it.visible_to_recommender ? ' 👁' : ' 🔒'}`,
        value: answers[String(it.item_id)] || '—',
      })),
      footer: '👁 = shown to your Secret Santa when they pick for you',
    })],
    components: [row(
      btn('ax:signup_confirm', '✅ Confirm Sign-Up', Style.SUCCESS),
      btn('ax:signup_restart', '↺ Start Over'),
    )],
  };
}

/** [✅ Confirm Sign-Up] → upsert signup + sheet row + throttled panel count. */
export async function signupConfirm(c: HCtx): Promise<Response> {
  const e = c.event;
  if (!e || e.state !== 'SIGNUP_OPEN') return stale(c, 'Sign-ups closed before you confirmed — sorry!');
  const draft = await loadDraft(c, e.event_id);
  const answers = parseJson<Record<string, string>>(draft?.partial_answers_json ?? null, {});
  const raw = (answers[LINK_KEY] ?? '').trim();
  // An off-site link is only reachable via [⚠ Proceed anyway] — keep it as typed.
  const link = normalizeListUrl(raw) ?? truncate(raw, 300);
  if (!draft || !link) {
    return respond.update({ content: '⏳ This wizard expired — press **📝 Sign Up/Edit** to start again.', embeds: [], components: [] });
  }
  const asked = picksOf(answers);
  const itemAnswers = { ...answers };
  delete itemAnswers[LINK_KEY];
  delete itemAnswers[PICKS_KEY];
  const username = sanitizeName(c.i.member?.user.username ?? '', 40);
  bg(c, async () => {
    const existing = await getSignup(c.env, e.event_id, c.userId);
    const rule = await ruleFor(c);
    if (!existing && rule === 'block') {
      await editOriginal(c.env, c.i.token, { content: BLOCKED_MSG, embeds: [], components: [] });
      return;
    }
    const picks = rule === 'limit' ? 1 : asked;
    if (!existing) {
      const n = await countSignups(c.env, e.event_id);
      if (n >= c.cfg.maxParticipants) {
        await editOriginal(c.env, c.i.token, {
          content: `⚠ The event filled up (**${c.cfg.maxParticipants}**) before you confirmed.`,
          embeds: [], components: [],
        });
        return;
      }
    }
    await c.env.DB.prepare(
      `INSERT INTO signups (event_id, user_id, display_name, username, list_url, max_recos,
         answers_json, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
       ON CONFLICT(event_id, user_id) DO UPDATE SET
         display_name = excluded.display_name, username = excluded.username,
         list_url = excluded.list_url, max_recos = excluded.max_recos,
         answers_json = excluded.answers_json, updated_at = excluded.updated_at`,
    ).bind(e.event_id, c.userId, c.displayName, username, link, picks,
      JSON.stringify(itemAnswers), now()).run();
    await deleteDraft(c, e.event_id);

    let sheetNote = '';
    try {
      const items = await getItems(c.env, e.event_id);
      const ordered = await orderedSignups(c.env, e.event_id);
      // Only this participant's row changed. A full rewrite is needed just
      // when the widest pick count moves, because that reshapes every row's
      // slot block (and the header with it).
      const before = existing
        ? ordered.map((s) => (s.user_id === c.userId ? { ...s, max_recos: existing.max_recos } : s))
        : ordered.filter((s) => s.user_id !== c.userId);
      const idx = ordered.findIndex((s) => s.user_id === c.userId);
      if (idx >= 0 && sheetSlots(ordered) === sheetSlots(before)) {
        await writeSignupRow(c.env, c.guild, e, items, ordered, idx);
      } else {
        await rewriteSheet(c.env, c.guild, e, items, ordered);
      }
    } catch (err) {
      console.error('sheet upsert failed (reconciled at Validate)', err);
      sheetNote = '\n*(sheet update pending — the manager\'s Validate reconciles it)*';
    }
    await throttledCountRepaint(c, e.event_id);
    await editOriginal(c.env, c.i.token, {
      content:
        `🎉 **You're in!** Your Secret Santa will recommend ${picks > 1 ? `up to **${picks}** anime` : 'an anime'} for you. ` +
        `You can update your sign-up or withdraw until sign-ups close.${sheetNote}` +
        (picks < asked ? '\nThe manager has limited you to 1 anime for this exchange.' : ''),
      embeds: [], components: [],
    });
  });
  return respond.deferUpdate();
}

// -------------------------------------------------------------------- rate
// The ⭐ Rate button on each anime's own panel (private thread). Ratings are
// keyed to the clicking user's own signup (§13.2 — never trusted from the
// payload), so a button always rates the anime *they* were given, out of 10.

// REVEALED stays open until 🧹 Finish deletes the event.
const RATE_STATES = ['LAUNCHING', 'RUNNING', 'REVEALED'] as const;

const rateOpen = (e: EventRow | null): boolean =>
  !!e && RATE_STATES.includes(e.state as (typeof RATE_STATES)[number]);

/** 🧹 Finish and 🛑 Abort keep the state while their job tears the event down. */
async function tearingDown(c: HCtx, eventId: number): Promise<boolean> {
  return !!(await c.env.DB
    .prepare("SELECT 1 FROM jobs WHERE event_id = ?1 AND kind = 'finish'")
    .bind(eventId).first());
}

const CLOSING_MSG = 'Reviews are closing — try rating again once the reveal is posted.';
const FINISHED_MSG = 'This event is being finished — ratings are locked in.';

/** The participant's own anime, in slot order (max 3 — one panel each). */
async function myRecos(c: HCtx, eventId: number, signupId: number): Promise<RecoRow[]> {
  const res = await c.env.DB
    .prepare('SELECT * FROM recos WHERE event_id = ?1 AND signup_id = ?2 ORDER BY slot')
    .bind(eventId, signupId).all<RecoRow>();
  return activeRecos(res.results);
}

/**
 * [⭐ Rate: {anime}] on that anime's own panel. The reco id in the custom_id is
 * a hint only — the row is re-fetched and checked against the CLICKER's signup
 * (§13.2), so a button pressed in someone else's thread rates nothing.
 */
export async function rateModal(c: HCtx, recoArg: string): Promise<Response> {
  const e = c.event;
  if (!rateOpen(e)) {
    return stale(c, e?.state === 'CLOSING' ? CLOSING_MSG : 'Rating opens once the event is running.');
  }
  if (await tearingDown(c, e!.event_id)) return stale(c, FINISHED_MSG);
  const me = await getSignup(c.env, e!.event_id, c.userId);
  if (!me) return respond.ephemeral({ content: 'Only participants can rate their given anime.' });
  const mine = await myRecos(c, e!.event_id, me.signup_id);
  if (mine.length === 0) return respond.ephemeral({ content: 'You have no anime to rate yet.' });
  // No id (pre-v7 button) → fall back to the whole set in one modal.
  const targets = recoArg
    ? mine.filter((r) => String(r.reco_id) === recoArg)
    : mine.slice(0, 5);
  if (targets.length === 0) {
    return respond.ephemeral({ content: '↻ That anime is not one of yours — check your thread.' });
  }
  const one = targets.length === 1 ? targets[0]! : null;
  return respond.modal('axm:score', one ? `Rate ${truncate(one.title ?? 'your anime', 34)}` : 'Rate your anime',
    targets.map((r) => modalSelect(`score:${r.reco_id}`, truncate(r.title ?? 'Your anime', 45), [
      { label: '— no rating —', value: '0', default: r.score === null },
      ...Array.from({ length: 10 }, (_, i) => 10 - i).map((n) => ({
        label: `${'⭐'.repeat(Math.ceil(n / 2))} ${n} / 10`,
        value: String(n),
        default: r.score === n,
      })),
    ], {
      required: false,
      placeholder: r.score !== null ? `Current: ${r.score}/10` : 'Pick a rating…',
    })),
  );
}

export async function rateSubmit(c: HCtx): Promise<Response> {
  const e = c.event;
  if (!rateOpen(e)) {
    return stale(c, e?.state === 'CLOSING' ? CLOSING_MSG : 'Rating opens once the event is running.');
  }
  if (await tearingDown(c, e!.event_id)) return stale(c, FINISHED_MSG);
  const me = await getSignup(c.env, e!.event_id, c.userId);
  if (!me) return respond.ephemeral({ content: 'Only participants can rate their given anime.' });
  const mine = await myRecos(c, e!.event_id, me.signup_id);
  const fields = modalFields(c.i.data?.components);
  const updates: RecoRow[] = [];
  for (const r of mine) {
    const raw = fields.get(`score:${r.reco_id}`);
    if (raw === undefined || raw === '') continue;          // left untouched
    const v = parseInt(raw, 10);
    if (!(v >= 0 && v <= 10)) continue;
    const score = v === 0 ? null : v;                        // 0 = clear it
    if (score === r.score) continue;
    updates.push({ ...r, score });
  }
  // The form came from that anime's panel, so the panel can be redrawn in place
  // (also when nothing changed, for a panel drawn before ratings showed on it).
  const rated = mine.filter((r) => fields.has(`score:${r.reco_id}`));
  const card = rated.length === 1 ? rated[0]! : null;
  if (card && c.i.channel_id && c.i.message?.id) {
    const latest = updates.find((r) => r.reco_id === card.reco_id) ?? card;
    c.ec.waitUntil(editMessage(c.env, c.i.channel_id, c.i.message.id, animeCard(latest))
      .catch((err: unknown) => console.error('rating panel update failed', err)));
  }
  if (updates.length === 0) {
    return respond.ephemeral({ content: '⭐ Nothing changed — your ratings stay as they were.' });
  }
  await c.env.DB.batch(updates.map((r) =>
    c.env.DB.prepare('UPDATE recos SET score = ?1, updated_at = ?2 WHERE reco_id = ?3')
      .bind(r.score, now(), r.reco_id)));
  const revealed = e!.state === 'REVEALED';
  bg(c, async () => {
    if (me.row_order !== null) {
      // Best-effort row rewrite; while running, a job's self-heal fixes any failure.
      const items = await getItems(c.env, e!.event_id);
      const write = revealed ? writeRecoCellsByUserId : writeRecoCells;
      await write(c.env, c.guild, e!, items, me).catch((err: unknown) => {
        console.error('rating cell write failed', err);
      });
    }
    if (revealed) {
      await refreshGallery(c.env, c.guild, e!).catch((err: unknown) => {
        console.error('gallery refresh failed', err);
      });
      await tellSanta(c, e!, me, updates).catch((err: unknown) => {
        console.error('rating notice to the Santa failed', err);
      });
    }
    const saved = updates
      .map((r) => `**${r.title}** ${r.score === null ? '— cleared' : `**${r.score}/10**`}`)
      .join(' · ');
    await editOriginal(c.env, c.i.token, {
      content: `⭐ Saved — ${saved}. You can change ratings until the manager finishes the event.`,
    });
  });
  return respond.deferEphemeral();
}

/** The reveal card already in the Santa's thread shows the old rating. */
async function tellSanta(c: HCtx, e: EventRow, me: SignupRow, updates: RecoRow[]): Promise<void> {
  const all = await orderedSignups(c.env, e.event_id);
  const idx = all.findIndex((s) => s.signup_id === me.signup_id);
  if (idx < 0) return;
  const santa = all[buildLoops(all.map((s) => s.group_no)).santa[idx]!]!;
  if (!santa.thread_id) return;
  await postMessage(c.env, santa.thread_id, {
    content: updates.map((r) => r.score === null
      ? `⭐ **${me.display_name}** cleared their rating of **${r.title}**.`
      : `⭐ **${me.display_name}** now rates **${r.title}** **${r.score}/10**.`).join('\n'),
  });
}

// ----------------------------------------------------------------- withdraw

export async function withdraw(c: HCtx): Promise<Response> {
  const e = c.event;
  if (!e || e.state !== 'SIGNUP_OPEN') return stale(c, 'Withdrawing is only possible while sign-ups are open — ask a manager.');
  const existing = await getSignup(c.env, e.event_id, c.userId);
  if (!existing) return respond.ephemeral({ content: 'You are not signed up.' });
  return respond.ephemeral({
    content: `🚪 Withdraw from **${e.topic}**? Your sign-up (list link + answers) will be deleted.`,
    components: [row(btn('ax:withdraw:go', 'Confirm — withdraw', Style.DANGER), btn('ax:cancel', 'Cancel'))],
  });
}

export async function withdrawGo(c: HCtx): Promise<Response> {
  const e = c.event;
  if (!e || e.state !== 'SIGNUP_OPEN') return stale(c, 'Sign-ups already closed — ask a manager to remove you (Validate flow).');
  bg(c, async () => {
    await c.env.DB.prepare('DELETE FROM signups WHERE event_id = ?1 AND user_id = ?2')
      .bind(e.event_id, c.userId).run();
    await deleteDraft(c, e.event_id);
    try {
      const items = await getItems(c.env, e.event_id);
      const ordered = await orderedSignups(c.env, e.event_id);
      await rewriteSheet(c.env, c.guild, e, items, ordered);
    } catch (err) {
      console.error('sheet rewrite on withdraw failed', err);
    }
    await throttledCountRepaint(c, e.event_id);
    await editOriginal(c.env, c.i.token, { content: '🚪 You\'ve withdrawn from the event.', components: [] });
  });
  return respond.deferUpdate();
}
