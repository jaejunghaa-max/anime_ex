// Batched job engine (spec §7.4): every participant-scaling fan-out (prepare,
// launch, close, sync, finish) drains at most JOB_BATCH units per cron tick,
// with per-unit completion markers on the signups row — re-entry is trivially
// safe and a redeploy mid-job loses nothing. The dispatcher never gives up; it
// retries every tick and surfaces last_error on the panel after 5 failures.

import type { Cfg, Env, EventRow, GuildRow, JobRow, PrepareCleanup, RecoRow, SignupRow } from './types';
import {
  addThreadMember, createPrivateThread, deleteChannel, deleteMessage, DiscordApiError, editMessage,
  embed, postMessage,
} from './discord';
import { activeRecos, getItems, loadRecos, orderedSignups, recosOf, transition } from './db';
import { animeCard, assignmentHeader, ratingLine, revealCard, statusPanel } from './cards';
import {
  createDoc, docUrl, driveDelete, driveExportText, driveFileMeta, driveFlipAnyoneToReader,
  driveShareAnyone, GoogleApiError, GoogleAuthError, writeDocTemplate,
} from './google';
import { repaintPanels, repostPanels } from './panels';
import { rewriteSheetFromDb, writeRecoRows } from './sheet';
import { buildLoops, chunkLines, epochToZoned, now, truncate } from './util';

/** Convergence self-heal: one full sheet rewrite from D1, best-effort. Run at
 *  job completion so any drift (failed cell writes, layout changes, manual
 *  edits mid-run) corrects itself without manager action. */
async function healSheet(env: Env, guild: GuildRow, event: EventRow): Promise<void> {
  await rewriteSheetFromDb(env, guild, event).catch((e) => {
    console.error('sheet self-heal failed (non-fatal)', e);
  });
}

// "Started writing" = at least this many chars beyond the template. The
// spec's extra `modifiedTime > createdTime + 60s` grace clause is deliberately
// NOT applied: template inflation is already neutralized by subtracting
// template_chars, and the clause permanently false-negatived anyone whose
// last edit fell within a minute of doc creation.
const WROTE_MIN_CHARS = 20;

/** Message ids stored as a JSON array; a malformed value is simply "none". */
function parseIdList(json: string): string[] {
  try {
    const v = JSON.parse(json || '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

// ------------------------------------------------------------- dispatcher

/**
 * Drain one JOB_BATCH of the most eligible active job (§10.3 step "else").
 * FIFO within an event (sync enqueued before close must finish first); across
 * events the least-recently-attempted eligible job wins, so one guild's
 * stalled job cannot starve another guild (§10.3 "per-guild errors isolated").
 */
export async function drainJobs(env: Env, cfg: Cfg): Promise<void> {
  const active = await env.DB
    .prepare('SELECT * FROM jobs WHERE done_at IS NULL ORDER BY id')
    .all<JobRow>();
  if (active.results.length === 0) return;

  const firstPerEvent = new Map<number, JobRow>();
  for (const j of active.results) {
    if (!firstPerEvent.has(j.event_id)) firstPerEvent.set(j.event_id, j);
  }
  const job = [...firstPerEvent.values()]
    .sort((a, b) => (a.attempted_at ?? 0) - (b.attempted_at ?? 0) || a.id - b.id)[0]!;

  const event = await env.DB.prepare('SELECT * FROM events WHERE event_id = ?1')
    .bind(job.event_id).first<EventRow>();
  if (!event) {
    await env.DB.prepare('UPDATE jobs SET done_at = ?1 WHERE id = ?2').bind(now(), job.id).run();
    return;
  }
  const guild = await env.DB.prepare('SELECT * FROM guilds WHERE guild_id = ?1')
    .bind(event.guild_id).first<GuildRow>();
  if (!guild) {
    // Retire it like the missing-event case above. Returning bare left the job
    // with its original attempted_at, so it re-sorted first every tick and no
    // other guild's jobs could ever run — and with attempts stuck at 0 the
    // panel's stall banner would never appear either.
    console.error(`job ${job.id} (${job.kind}): guild ${event.guild_id} is gone — retiring`);
    await env.DB.prepare("UPDATE jobs SET done_at = ?1, last_error = 'guild row missing' WHERE id = ?2")
      .bind(now(), job.id).run();
    return;
  }

  try {
    switch (job.kind) {
      case 'prepare': await prepareTick(env, cfg, guild, event, job); break;
      case 'launch': await launchTick(env, cfg, guild, event, job); break;
      case 'close': await closeTick(env, cfg, guild, event, job); break;
      case 'sync': await syncTick(env, cfg, guild, event, job); break;
      case 'finish': await finishTick(env, cfg, guild, event, job); break;
    }
    await env.DB.prepare('UPDATE jobs SET attempts = 0, last_error = NULL, attempted_at = ?1 WHERE id = ?2 AND done_at IS NULL')
      .bind(now(), job.id).run();
  } catch (e) {
    const msg = e instanceof GoogleAuthError
      ? 'Google disconnected — press Connect Google on the manager panel; the job resumes automatically.'
      : e instanceof Error ? e.message : String(e);
    console.error(`job ${job.id} (${job.kind}) tick failed:`, e);
    await env.DB.prepare('UPDATE jobs SET attempts = attempts + 1, last_error = ?1, attempted_at = ?2 WHERE id = ?3')
      .bind(truncate(msg, 500), now(), job.id).run();
    // Surface the stall on the panel once attempts cross the threshold (§5.4b).
    await repaintPanels(env, cfg, guild.guild_id).catch(() => {});
  }
}

function markDone(env: Env, job: JobRow): Promise<unknown> {
  return env.DB.prepare('UPDATE jobs SET done_at = ?1 WHERE id = ?2').bind(now(), job.id).run();
}

/** Create-or-reuse the participant's private thread and add them to it. */
async function ensureThread(env: Env, guild: GuildRow, s: SignupRow): Promise<string> {
  if (!s.thread_id) {
    const thread = await createPrivateThread(env, guild.participant_channel_id!, `🎁 ${s.display_name}`);
    s.thread_id = thread.id;
    await env.DB.prepare('UPDATE signups SET thread_id = ?1, updated_at = ?2 WHERE signup_id = ?3')
      .bind(thread.id, now(), s.signup_id).run();
  }
  await addThreadMember(env, s.thread_id, s.user_id).catch((e) => {
    // Member left the server → keep the row, the loop stays intact (§14).
    console.error(`thread member add failed for ${s.user_id}`, e);
  });
  return s.thread_id;
}

// ---------------------------------------------------------------- prepare
// MATCHING → PREPARING → RECOMMENDING, and the roster edits made during
// RECOMMENDING (roster.ts). Per unit: create the private thread (threads
// exist for the whole recommending phase, so approvals and declines can ping
// people) and post the status panel — who the participant recommends for,
// their list link, and the Recommend button — or, when the panel already
// exists and a roster edit made it stale (reco_card_posted reset to 0),
// refresh it in place. A roster edit also hands over Discord cleanup in the
// payload (stale pick cards, one-line notices), drained ahead of the panels.

export function parseCleanup(payloadJson: string): PrepareCleanup {
  try {
    const v = (JSON.parse(payloadJson || '{}') as { cleanup?: Partial<PrepareCleanup> }).cleanup ?? {};
    return {
      cards: Array.isArray(v.cards)
        ? v.cards.filter((c) => !!c && typeof c.ch === 'string' && typeof c.id === 'string') : [],
      posts: Array.isArray(v.posts)
        ? v.posts.filter((x) => !!x && typeof x.ch === 'string' && typeof x.content === 'string') : [],
    };
  } catch {
    return { cards: [], posts: [] };
  }
}

export const cleanupSize = (c: PrepareCleanup): number => c.cards.length + c.posts.length;

/**
 * Change a job's payload under an optimistic check, so a handler appending
 * cleanup items and a tick removing the ones it processed can never overwrite
 * each other. `mutate` runs on the payload as currently stored.
 */
export async function updateJobPayload(
  env: Env, jobId: number, mutate: (current: Record<string, unknown>) => Record<string, unknown>,
): Promise<boolean> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const row = await env.DB.prepare('SELECT payload_json FROM jobs WHERE id = ?1')
      .bind(jobId).first<{ payload_json: string }>();
    if (!row) return false;
    let current: Record<string, unknown> = {};
    try {
      current = JSON.parse(row.payload_json || '{}') as Record<string, unknown>;
    } catch {
      current = {};
    }
    const res = await env.DB
      .prepare('UPDATE jobs SET payload_json = ?1 WHERE id = ?2 AND payload_json = ?3')
      .bind(JSON.stringify(mutate(current)), jobId, row.payload_json).run();
    if ((res.meta.changes ?? 0) > 0) return true;
  }
  return false;
}

/**
 * Queue a prepare job carrying roster-edit cleanup — or, when one is already
 * active (a second edit within a minute or two), fold the new items into it.
 * The partial unique index on active jobs is what tells the two cases apart.
 */
export async function enqueuePrepare(env: Env, eventId: number, cleanup: PrepareCleanup): Promise<void> {
  try {
    await env.DB.prepare(
      "INSERT INTO jobs (event_id, kind, payload_json, created_at) VALUES (?1, 'prepare', ?2, ?3)",
    ).bind(eventId, JSON.stringify({ cleanup }), now()).run();
    return;
  } catch {
    /* an active prepare job exists — merge below */
  }
  const active = await env.DB
    .prepare("SELECT id FROM jobs WHERE event_id = ?1 AND kind = 'prepare' AND done_at IS NULL")
    .bind(eventId).first<{ id: number }>();
  if (!active) throw new Error('the prepare job could not be queued');
  const merged = await updateJobPayload(env, active.id, (current) => {
    const have = parseCleanup(JSON.stringify(current));
    return {
      ...current,
      cleanup: { cards: [...have.cards, ...cleanup.cards], posts: [...have.posts, ...cleanup.posts] },
    };
  });
  if (!merged) throw new Error('the prepare job payload could not be updated');
}

async function prepareTick(env: Env, cfg: Cfg, guild: GuildRow, event: EventRow, job: JobRow): Promise<void> {
  // Phase 0 — cleanup handed over by a roster edit. Each item is one
  // subrequest; JOB_BATCH of them per tick.
  const cleanup = parseCleanup(job.payload_json);
  if (cleanupSize(cleanup) > 0) {
    const gone = (e: unknown) => e instanceof DiscordApiError && (e.status === 404 || e.status === 403);
    const doneCards = new Set<string>();
    const donePosts = new Set<string>();
    let budget = cfg.jobBatch;
    for (const c of cleanup.cards) {
      if (budget-- <= 0) break;
      await deleteMessage(env, c.ch, c.id).catch((e) => {
        if (!gone(e)) throw e;
      });
      doneCards.add(`${c.ch}/${c.id}`);
    }
    for (const x of cleanup.posts) {
      if (budget-- <= 0) break;
      await postMessage(env, x.ch, { content: x.content }).catch((e) => {
        if (!gone(e)) throw e;
        console.error(`roster notice skipped — thread ${x.ch} is gone`, e);
      });
      donePosts.add(`${x.ch}\n${x.content}`);
    }
    // Strike what was processed from whatever the payload holds NOW — a
    // handler may have appended more while this tick ran.
    await updateJobPayload(env, job.id, (current) => {
      const have = parseCleanup(JSON.stringify(current));
      return {
        ...current,
        cleanup: {
          cards: have.cards.filter((c) => !doneCards.has(`${c.ch}/${c.id}`)),
          posts: have.posts.filter((x) => !donePosts.has(`${x.ch}\n${x.content}`)),
        },
      };
    });
    await repaintPanels(env, cfg, guild.guild_id);
    return;
  }

  // The panel pass belongs to the recommending phase. A roster edit's job
  // that outlives it (↩ Back to Matching, 🚀 Launch) is done once its cleanup
  // is — the next phase posts its own thread messages.
  if (event.state !== 'PREPARING' && event.state !== 'RECOMMENDING') {
    await markDone(env, job);
    return;
  }

  const all = await orderedSignups(env, event.event_id);
  const loops = buildLoops(all.map((s) => s.group_no));
  const pending = all
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => !s.reco_card_posted)
    .slice(0, cfg.jobBatch);

  if (pending.length === 0) {
    await transition(env, event.event_id, 'PREPARING', 'RECOMMENDING');
    await markDone(env, job);
    await healSheet(env, guild, event);
    await repaintPanels(env, cfg, guild.guild_id);
    return;
  }

  const items = await getItems(env, event.event_id);
  const recos = await loadRecos(env, event.event_id);
  const stmts: D1PreparedStatement[] = [];
  for (const { s, idx } of pending) {
    // giftee = the row this participant recommends for (previous row in the loop).
    const giftee = all[loops.recipient[idx]!]!;
    const threadId = await ensureThread(env, guild, s);
    const payload = statusPanel(
      event, s, giftee, items, recosOf(recos, giftee.signup_id), recosOf(recos, s.signup_id),
    );
    // One consolidated status panel per thread, edited in place from here on.
    // After a roster edit the panel already exists and is merely stale, so it
    // is refreshed where it is; one that someone deleted is re-posted.
    let msgId = s.mission_msg_id;
    if (msgId) {
      const stillThere = await editMessage(env, threadId, msgId, payload).then(
        () => true,
        (e: unknown) => {
          if (e instanceof DiscordApiError && e.status === 404) return false;
          throw e;
        },
      );
      if (!stillThere) msgId = null;
    }
    if (!msgId) msgId = (await postMessage(env, threadId, payload)).id;
    stmts.push(env.DB.prepare(
      'UPDATE signups SET reco_card_posted = 1, mission_msg_id = ?1, updated_at = ?2 WHERE signup_id = ?3',
    ).bind(msgId, now(), s.signup_id));
  }
  await env.DB.batch(stmts);

  const left = await env.DB
    .prepare('SELECT COUNT(*) AS n FROM signups WHERE event_id = ?1 AND reco_card_posted = 0')
    .bind(event.event_id).first<{ n: number }>();
  if ((left?.n ?? 0) === 0) {
    await transition(env, event.event_id, 'PREPARING', 'RECOMMENDING');
    await markDone(env, job);
    // A roster edit moved rows around, and a pick written mid-edit may have
    // landed on the wrong row — one full rewrite settles the sheet.
    await healSheet(env, guild, event);
  }
  await repaintPanels(env, cfg, guild.guild_id); // PREPARING panel counts up
}

// ----------------------------------------------------------------- launch
// RECOMMENDING → LAUNCHING → RUNNING. Every pick is FINAL by now; per unit:
// review doc for the locked-in anime + assignment card in the existing thread.

async function launchTick(env: Env, cfg: Cfg, guild: GuildRow, event: EventRow, job: JobRow): Promise<void> {
  const all = await orderedSignups(env, event.event_id);
  const byId = new Map(all.map((s) => [s.signup_id, s]));
  const loops = buildLoops(all.map((s) => s.group_no));
  const items = await getItems(env, event.event_id);
  const deadlineText = epochToZoned(event.review_deadline ?? now(), event.tz ?? 'UTC');

  // Pass 1 — one review doc per accepted anime. Doc work is the expensive
  // part (≈4 external calls each), so it gets the whole tick budget.
  const needDocs = await env.DB.prepare(
    `SELECT r.* FROM recos r
     WHERE r.event_id = ?1 AND r.status = 'FINAL' AND r.doc_id IS NULL
     ORDER BY r.signup_id, r.slot LIMIT ?2`,
  ).bind(event.event_id, cfg.jobBatch).all<RecoRow>();

  if (needDocs.results.length > 0) {
    const touched = new Set<number>();
    for (const r of needDocs.results) {
      const owner = byId.get(r.signup_id);
      if (!owner) continue;
      const anime = r.title ?? 'their anime';
      const id = await createDoc(env, guild, `Review of ${anime} by ${owner.display_name}`);
      await env.DB.prepare('UPDATE recos SET doc_id = ?1, doc_url = ?2, updated_at = ?3 WHERE reco_id = ?4')
        .bind(id, docUrl(id), now(), r.reco_id).run();
      // "given to J(@j_handle)" — falls back to the display name alone for
      // rows signed up before the username column existed.
      const givenTo = owner.username ? `${owner.display_name}(@${owner.username})` : owner.display_name;
      await writeDocTemplate(env, guild, id, {
        heading: `Review of ${anime}`, givenTo, deadlineText,
      });
      const template = await driveExportText(env, guild, id);
      const perm = await driveShareAnyone(env, guild, id, 'writer'); // link-as-capability (§8.4)
      await env.DB.prepare(
        'UPDATE recos SET perm_id = ?1, template_chars = ?2, updated_at = ?3 WHERE reco_id = ?4',
      ).bind(perm, template.length, now(), r.reco_id).run();
      touched.add(r.signup_id);
    }
    // Mirror the fresh links into each touched participant's row.
    const rows = await Promise.all([...touched].map(async (signupId) => ({
      row: byId.get(signupId)!,
      recos: (await env.DB.prepare('SELECT * FROM recos WHERE signup_id = ?1 ORDER BY slot')
        .bind(signupId).all<RecoRow>()).results,
    })));
    await writeRecoRows(env, guild, event, items, rows.filter((r) => r.row))
      .catch((e) => console.error('review link cells failed (non-fatal)', e));
    await repaintPanels(env, cfg, guild.guild_id);
    return;
  }

  // Pass 2 — the assignment messages, once every one of that person's docs
  // exists. A participant now costs 1 + (their anime) posts, so the batch is
  // measured in MESSAGES, not people: the subrequest budget is what's scarce
  // (§2.4). At least one person per tick, so a 3-anime thread never starves.
  const recos = await loadRecos(env, event.event_id);
  const waiting = all.map((s, idx) => ({ s, idx })).filter(({ s }) => !s.assignment_posted);
  const pending: typeof waiting = [];
  let posts = 0;
  for (const unit of waiting) {
    const cost = 1 + activeRecos(recosOf(recos, unit.s.signup_id)).length;
    if (pending.length > 0 && posts + cost > cfg.jobBatch) break;
    pending.push(unit);
    posts += cost;
  }

  if (pending.length === 0) {
    await transition(env, event.event_id, 'LAUNCHING', 'RUNNING');
    await markDone(env, job);
    await healSheet(env, guild, event);
    await repaintPanels(env, cfg, guild.guild_id);
    return;
  }

  const stmts: D1PreparedStatement[] = [];
  for (const { s, idx } of pending) {
    const myGiftee = all[loops.recipient[idx]!]!;
    const mine = activeRecos(recosOf(recos, s.signup_id));
    const threadId = await ensureThread(env, guild, s);
    // The recommendation-phase status panel is history now; the assignment
    // messages take over as the thread's live surface.
    if (s.mission_msg_id) {
      await deleteMessage(env, threadId, s.mission_msg_id).catch(() => {});
      await env.DB.prepare('UPDATE signups SET mission_msg_id = NULL WHERE signup_id = ?1')
        .bind(s.signup_id).run();
    }
    // Header first, then one message per anime — a message renders ALL its
    // embeds before ANY of its buttons, so per-anime buttons need per-anime
    // messages.
    await postMessage(env, threadId,
      assignmentHeader(event, s, myGiftee, mine, recosOf(recos, myGiftee.signup_id)));
    for (const r of mine) await postMessage(env, threadId, animeCard(r));
    stmts.push(env.DB.prepare(
      'UPDATE signups SET assignment_posted = 1, updated_at = ?1 WHERE signup_id = ?2',
    ).bind(now(), s.signup_id));
  }
  await env.DB.batch(stmts);

  const left = await env.DB
    .prepare('SELECT COUNT(*) AS n FROM signups WHERE event_id = ?1 AND assignment_posted = 0')
    .bind(event.event_id).first<{ n: number }>();
  if ((left?.n ?? 0) === 0) {
    await transition(env, event.event_id, 'LAUNCHING', 'RUNNING');
    await markDone(env, job);
    await healSheet(env, guild, event); // review links + any drift, in one pass
  }
  await repaintPanels(env, cfg, guild.guild_id); // LAUNCHING panel counts up (§5.4b)
}

// ------------------------------------------------------------------ close

async function postGallery(
  env: Env, guild: GuildRow, event: EventRow, all: SignupRow[],
  recos: Map<number, RecoRow[]>,
): Promise<string[]> {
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
  const chunks = chunkLines(lines, 3900, 20);
  let batch: string[] = [];
  let used = 0;
  let first = true;
  const posted: string[] = [];
  const flush = async () => {
    if (!batch.length) return;
    const msg = await postMessage(env, guild.participant_channel_id!, {
      content: first ? `🎉 **${event.topic}** — the full loop, revealed:` : '',
      embeds: batch.map((d) => embed({ description: d })),
    });
    posted.push(msg.id);
    first = false;
    batch = [];
    used = 0;
  };
  for (const d of chunks) {
    if (batch.length >= 10 || used + d.length > 5500) await flush();
    batch.push(d);
    used += d.length;
  }
  await flush();
  return posted;
}

async function closeTick(env: Env, cfg: Cfg, guild: GuildRow, event: EventRow, job: JobRow): Promise<void> {
  const all = await orderedSignups(env, event.event_id);
  const n = all.length;
  const loops = buildLoops(all.map((s) => s.group_no));
  const recos = await loadRecos(env, event.event_id);
  const payload = JSON.parse(job.payload_json || '{}') as { gallery?: boolean };

  // Phase 1 — ALL docs flip read-only before ANY reveal link is posted (§7.6,
  // M6: reveal cards link the *giftee's* doc, so per-unit interleaving
  // would leak an editable doc).
  const toFlip = await env.DB.prepare(
    `SELECT * FROM recos WHERE event_id = ?1 AND status != 'DECLINED' AND doc_readonly = 0
     ORDER BY signup_id, slot LIMIT ?2`,
  ).bind(event.event_id, cfg.jobBatch).all<RecoRow>();
  if (toFlip.results.length > 0) {
    const stmts: D1PreparedStatement[] = [];
    for (const r of toFlip.results) {
      if (r.doc_id && !r.doc_missing) {
        try {
          await driveFlipAnyoneToReader(env, guild, r.doc_id, r.perm_id);
        } catch (e) {
          if (e instanceof GoogleApiError && e.status === 404) {
            stmts.push(env.DB.prepare('UPDATE recos SET doc_missing = 1 WHERE reco_id = ?1').bind(r.reco_id));
          } else {
            throw e; // auth/5xx: retry next tick, panel surfaces after 5 fails
          }
        }
      }
      stmts.push(env.DB.prepare('UPDATE recos SET doc_readonly = 1, updated_at = ?1 WHERE reco_id = ?2')
        .bind(now(), r.reco_id));
    }
    await env.DB.batch(stmts);
    await repaintPanels(env, cfg, guild.guild_id);
    return;
  }

  // Phase 2 — reveal cards.
  const toReveal = all
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => !s.reveal_posted)
    .slice(0, cfg.jobBatch);
  if (toReveal.length > 0) {
    const stmts: D1PreparedStatement[] = [];
    for (const { s, idx } of toReveal) {
      const santa = all[loops.santa[idx]!]!;
      const myGiftee = all[loops.recipient[idx]!]!;
      if (s.thread_id) {
        await postMessage(env, s.thread_id, revealCard(
          s, santa, myGiftee, recosOf(recos, s.signup_id), recosOf(recos, myGiftee.signup_id),
        )).catch((e) => {
          if (!(e instanceof DiscordApiError && (e.status === 404 || e.status === 403))) throw e;
          console.error(`reveal post failed for ${s.user_id} (thread gone)`, e);
        });
      }
      stmts.push(env.DB.prepare('UPDATE signups SET reveal_posted = 1, updated_at = ?1 WHERE signup_id = ?2')
        .bind(now(), s.signup_id));
    }
    await env.DB.batch(stmts);
    await repaintPanels(env, cfg, guild.guild_id);
    return;
  }

  // Final unit — optional gallery, then complete (§7.6).
  if (payload.gallery && !event.gallery_posted && n > 0) {
    // Remember the ids: an abort after the reveal has to be able to take the
    // gallery back down, and nothing else records where it went.
    const posted = await postGallery(env, guild, event, all, recos);
    await env.DB.prepare(
      'UPDATE events SET gallery_posted = 1, gallery_msg_ids = ?1, updated_at = ?2 WHERE event_id = ?3',
    ).bind(JSON.stringify(posted), now(), event.event_id).run();
  }
  await transition(env, event.event_id, 'CLOSING', 'REVEALED');
  await markDone(env, job);
  await repaintPanels(env, cfg, guild.guild_id);
}

// ------------------------------------------------------------------- sync

async function syncTick(env: Env, cfg: Cfg, guild: GuildRow, event: EventRow, job: JobRow): Promise<void> {
  const pending = await env.DB.prepare(
    `SELECT * FROM recos WHERE event_id = ?1 AND doc_id IS NOT NULL
       AND (synced_at IS NULL OR synced_at < ?2) ORDER BY signup_id, slot LIMIT ?3`,
  ).bind(event.event_id, job.created_at, cfg.jobBatch).all<RecoRow>();

  if (pending.results.length === 0) {
    await markDone(env, job);
    await repaintPanels(env, cfg, guild.guild_id);
    return;
  }

  const stmts: D1PreparedStatement[] = [];
  const touched = new Set<number>();

  for (const r of pending.results) {
    touched.add(r.signup_id);
    let meta;
    try {
      meta = await driveFileMeta(env, guild, r.doc_id!);
    } catch (e) {
      if (e instanceof GoogleApiError && e.status === 404) {
        // Someone deleted the doc (§8.5): flag it, keep syncing the rest.
        stmts.push(env.DB.prepare(
          'UPDATE recos SET doc_missing = 1, wrote = 0, synced_at = ?1, updated_at = ?1 WHERE reco_id = ?2',
        ).bind(now(), r.reco_id));
        continue;
      }
      throw e;
    }
    const mtime = meta.modifiedTime ? Math.floor(Date.parse(meta.modifiedTime) / 1000) : null;

    if (mtime !== null && r.last_edited === mtime && r.synced_at !== null) {
      // Cheap path: unchanged since last sync (§8.5 step 1).
      stmts.push(env.DB.prepare(
        'UPDATE recos SET wrote = ?1, synced_at = ?2, doc_missing = 0 WHERE reco_id = ?3',
      ).bind(r.char_count >= WROTE_MIN_CHARS ? 1 : 0, now(), r.reco_id));
      continue;
    }

    const text = await driveExportText(env, guild, r.doc_id!);
    const chars = Math.max(0, text.length - r.template_chars);
    stmts.push(env.DB.prepare(
      `UPDATE recos SET last_edited = ?1, char_count = ?2, wrote = ?3, doc_missing = 0,
         synced_at = ?4, updated_at = ?4 WHERE reco_id = ?5`,
    ).bind(mtime, chars, chars >= WROTE_MIN_CHARS ? 1 : 0, now(), r.reco_id));
  }

  await env.DB.batch(stmts);

  // Roll each touched participant up: "started writing" means every one of
  // their reviews has content, which is what the reminders chase.
  const before = await countStarted(env, event.event_id);
  for (const signupId of touched) {
    await env.DB.prepare(
      `UPDATE signups SET
         wrote = (SELECT CASE WHEN COUNT(*) > 0 AND MIN(wrote) = 1 THEN 1 ELSE 0 END
                  FROM recos WHERE signup_id = ?1 AND status != 'DECLINED' AND doc_id IS NOT NULL),
         char_count = (SELECT COALESCE(SUM(char_count), 0)
                       FROM recos WHERE signup_id = ?1 AND status != 'DECLINED'),
         doc_missing = (SELECT CASE WHEN COUNT(*) > 0 THEN 1 ELSE 0 END
                        FROM recos WHERE signup_id = ?1 AND status != 'DECLINED' AND doc_missing = 1),
         synced_at = ?2, updated_at = ?2
       WHERE signup_id = ?1`,
    ).bind(signupId, now()).run();
  }

  const items = await getItems(env, event.event_id);
  const rows = await Promise.all([...touched].map(async (signupId) => ({
    row: (await env.DB.prepare('SELECT * FROM signups WHERE signup_id = ?1')
      .bind(signupId).first<SignupRow>())!,
    recos: (await env.DB.prepare('SELECT * FROM recos WHERE signup_id = ?1 ORDER BY slot')
      .bind(signupId).all<RecoRow>()).results,
  })));
  await writeRecoRows(env, guild, event, items, rows.filter((r) => r.row)).catch((e) => {
    console.error('sync cells write failed (non-fatal)', e);
  });

  const left = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM recos WHERE event_id = ?1 AND doc_id IS NOT NULL
       AND (synced_at IS NULL OR synced_at < ?2)`,
  ).bind(event.event_id, job.created_at).first<{ n: number }>();
  if ((left?.n ?? 0) === 0) {
    await markDone(env, job);
    await healSheet(env, guild, event); // periodic convergence for the whole sheet
  }
  if ((await countStarted(env, event.event_id)) !== before || (left?.n ?? 0) === 0) {
    await repaintPanels(env, cfg, guild.guild_id); // progress fraction changed (§8.5)
  }
}

const countStarted = async (env: Env, eventId: number): Promise<number> => {
  const r = await env.DB.prepare('SELECT COALESCE(SUM(wrote), 0) AS n FROM signups WHERE event_id = ?1')
    .bind(eventId).first<{ n: number }>();
  return r?.n ?? 0;
};

// ----------------------------------------------------------------- finish

async function finishTick(env: Env, cfg: Cfg, guild: GuildRow, event: EventRow, job: JobRow): Promise<void> {
  // Abort passes {"files": true}: it removes what the event put OUTSIDE the
  // bot too — the reveal gallery in the participant channel, and the Google
  // sheet and review docs. 🧹 Finish leaves all of that in place, because
  // there the event ended normally and the artifacts are the whole point.
  const payload = JSON.parse(job.payload_json || '{}') as { files?: boolean };

  if (payload.files) {
    // Docs first, batched — one subrequest each, and there is one per anime.
    const docs = await env.DB
      .prepare('SELECT reco_id, doc_id FROM recos WHERE event_id = ?1 AND doc_id IS NOT NULL LIMIT ?2')
      .bind(event.event_id, cfg.jobBatch).all<{ reco_id: number; doc_id: string }>();
    if (docs.results.length > 0) {
      for (const r of docs.results) {
        await driveDelete(env, guild, r.doc_id);
        // Clearing doc_id is the progress marker — a re-entered tick skips it.
        await env.DB.prepare(
          'UPDATE recos SET doc_id = NULL, doc_url = NULL, perm_id = NULL WHERE reco_id = ?1',
        ).bind(r.reco_id).run();
      }
      await repaintPanels(env, cfg, guild.guild_id);
      return;
    }
    if (event.sheet_id) {
      await driveDelete(env, guild, event.sheet_id);
      await env.DB.prepare('UPDATE events SET sheet_id = NULL, sheet_gid = NULL WHERE event_id = ?1')
        .bind(event.event_id).run();
      event.sheet_id = null;
    }
    // The gallery belongs to the aborted event; take it down with it.
    const galleryIds = parseIdList(event.gallery_msg_ids);
    if (galleryIds.length > 0 && guild.participant_channel_id) {
      for (const id of galleryIds) {
        await deleteMessage(env, guild.participant_channel_id, id).catch((e) => {
          if (!(e instanceof DiscordApiError && e.status === 404)) throw e;
        });
      }
      await env.DB.prepare("UPDATE events SET gallery_msg_ids = '[]' WHERE event_id = ?1")
        .bind(event.event_id).run();
      event.gallery_msg_ids = '[]';
    }
  }

  const withThreads = await env.DB
    .prepare('SELECT signup_id, thread_id FROM signups WHERE event_id = ?1 AND thread_id IS NOT NULL LIMIT ?2')
    .bind(event.event_id, cfg.jobBatch).all<{ signup_id: number; thread_id: string }>();

  if (withThreads.results.length > 0) {
    for (const s of withThreads.results) {
      await deleteChannel(env, s.thread_id).catch((e) => {
        if (!(e instanceof DiscordApiError && e.status === 404)) throw e;
      });
      await env.DB.prepare('UPDATE signups SET thread_id = NULL WHERE signup_id = ?1').bind(s.signup_id).run();
    }
    await repaintPanels(env, cfg, guild.guild_id);
    return;
  }

  // All threads gone → wipe the event. Cascades take signups/items/jobs/
  // reminders (this job included); drafts have no FK, wipe explicitly. Sheet
  // and docs stay in the manager's Drive unless this was an abort (§5.6). The
  // IDLE panels are re-POSTED (old ones deleted) so they land at the bottom of
  // their channels.
  await env.DB.batch([
    env.DB.prepare('DELETE FROM signup_drafts WHERE event_id = ?1').bind(event.event_id),
    env.DB.prepare('DELETE FROM events WHERE event_id = ?1').bind(event.event_id),
  ]);
  await repostPanels(env, cfg, guild.guild_id);
}
