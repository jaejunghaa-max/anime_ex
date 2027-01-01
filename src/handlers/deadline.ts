// ⏳ Change Deadline: move the live phase's deadline while it is running.
// Everything that reads the deadline (panels, banner, auto-stop, manager
// pings, review-channel window) follows the column; participants with threads
// are told through the reminder queue. Dates already written into review docs
// and old messages stay as they were.

import type { EventRow } from '../types';
import { modalFields } from '../types';
import { editOriginal, modalText, respond } from '../discord';
import { dbBatchChunked, orderedSignups } from '../db';
import { noteDeadlineSet } from '../pings';
import { epochToZoned, now, ts, zonedToEpoch } from '../util';
import { bg, HCtx, repaint, stale } from './common';

const PHASES = {
  SIGNUP_OPEN: { phase: 'signup', column: 'signup_deadline', banner: 'signup_banner_flipped', name: 'Sign-up' },
  RECOMMENDING: { phase: 'reco', column: 'reco_deadline', banner: 'reco_banner_flipped', name: 'Recommendation' },
  RUNNING: { phase: 'review', column: 'review_deadline', banner: null, name: 'Review' },
} as const;

type Movable = keyof typeof PHASES;

const movable = (e: EventRow | null): e is EventRow & { state: Movable } =>
  !!e && e.state in PHASES;

/** [⏳ Change Deadline] */
export function deadlineModal(c: HCtx): Response {
  const e = c.event;
  if (!movable(e)) return stale(c);
  const p = PHASES[e.state];
  const current = e[p.column];
  // The state rides in the id so a form left open across a phase change
  // cannot move the next phase's deadline.
  return respond.modal(`axm:deadline:${e.state}`, `Change ${p.name.toLowerCase()} deadline`, [
    modalText('deadline', `New deadline (YYYY-MM-DD HH:mm)`, {
      value: current && e.tz ? epochToZoned(current, e.tz) : '',
      max: 20,
      description: `Timezone: ${e.tz ?? 'UTC'}`,
    }),
  ]);
}

export async function deadlineSubmit(c: HCtx, state: string): Promise<Response> {
  const e = c.event;
  if (!movable(e) || e.state !== state) return stale(c);
  const p = PHASES[e.state];
  const raw = (modalFields(c.i.data?.components).get('deadline') ?? '').trim();
  const deadline = zonedToEpoch(raw, e.tz ?? 'UTC');
  if (deadline === null || deadline <= now()) {
    return respond.ephemeral({ content: '⚠ The new deadline must be `YYYY-MM-DD HH:mm` and in the future. Nothing changed.' });
  }
  if (deadline === e[p.column]) {
    return respond.ephemeral({ content: '⏳ That is already the deadline — nothing changed.' });
  }

  const res = await c.env.DB.prepare(
    `UPDATE events SET ${p.column} = ?1, ${p.banner ? `${p.banner} = 0, ` : ''}updated_at = ?2
     WHERE event_id = ?3 AND state = ?4`,
  ).bind(deadline, now(), e.event_id, e.state).run();
  if ((res.meta.changes ?? 0) === 0) return stale(c);
  await noteDeadlineSet(c.env, e.event_id, p.phase, deadline);

  bg(c, async () => {
    let told = '';
    if (e.state !== 'SIGNUP_OPEN') {
      // One notice per thread, delivered by the reminder queue. A second move
      // before they all went out replaces the queued ones.
      const all = await orderedSignups(c.env, e.event_id);
      await dbBatchChunked(c.env, [
        c.env.DB.prepare("DELETE FROM reminders WHERE event_id = ?1 AND kind = 'deadline' AND sent_at IS NULL")
          .bind(e.event_id),
        ...all.map((s) => c.env.DB
          .prepare("INSERT INTO reminders (event_id, user_id, kind, due_at) VALUES (?1, ?2, 'deadline', ?3)")
          .bind(e.event_id, s.user_id, now())),
      ]);
      told = ` Each of the **${all.length}** participant threads gets a notice within a few minutes.`;
    }
    await repaint(c);
    await editOriginal(c.env, c.i.token, {
      content: `⏳ **${p.name} deadline** is now ${ts(deadline)} (${ts(deadline, 'R')}).${told}`,
    });
  });
  return respond.deferEphemeral();
}
