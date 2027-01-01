// Deadline pings to the managers. The manager channel is hidden from everyone
// else, so @everyone there notifies exactly the people who can manage. The bot
// needs the server-level "Mention @everyone" permission; without it Discord
// still posts the message, just silently.

import type { Env, EventRow } from './types';
import { postMessage } from './discord';
import { loadRecos, orderedSignups, pendingRecos, activeRecos, recosOf } from './db';
import { now, ts } from './util';

const SOON_SECONDS = 24 * 3600;

type Phase = 'signup' | 'reco' | 'review';

const PHASES = [
  { phase: 'signup', state: 'SIGNUP_OPEN', column: 'signup_deadline', name: 'Sign-up' },
  { phase: 'reco', state: 'RECOMMENDING', column: 'reco_deadline', name: 'Recommendation' },
  { phase: 'review', state: 'RUNNING', column: 'review_deadline', name: 'Review' },
] as const;

/** Record a ping as dealt with. False if it already was. */
async function claim(
  env: Env, eventId: number, phase: Phase, deadline: number, kind: 'soon' | 'passed',
): Promise<boolean> {
  const res = await env.DB.prepare(
    'INSERT OR IGNORE INTO deadline_pings (event_id, phase, deadline, kind, sent_at) VALUES (?1, ?2, ?3, ?4, ?5)',
  ).bind(eventId, phase, deadline, kind, now()).run();
  return (res.meta.changes ?? 0) > 0;
}

/**
 * Call when a deadline is set. One that is already less than 24 h away gets no
 * "coming up" ping — the manager has only just typed it in.
 */
export async function noteDeadlineSet(
  env: Env, eventId: number, phase: Phase, deadline: number,
): Promise<void> {
  if (deadline - now() > SOON_SECONDS) return;
  await claim(env, eventId, phase, deadline, 'soon')
    .catch((e) => console.error('deadline ping skip failed', e));
}

async function progressLine(env: Env, phase: Phase, eventId: number): Promise<string> {
  const all = await orderedSignups(env, eventId);
  if (phase === 'signup') return `**${all.length}** signed up so far.`;
  if (phase === 'review') {
    return `**${all.filter((s) => !s.wrote).length}** of ${all.length} haven't started writing.`;
  }
  const recos = await loadRecos(env, eventId);
  const empty = all.filter((s) => activeRecos(recosOf(recos, s.signup_id)).length === 0).length;
  const waiting = all.filter((s) => pendingRecos(recosOf(recos, s.signup_id)).length > 0).length;
  return `**${empty}** of ${all.length} have no pick yet · **${waiting}** have a pick waiting for their reply.`;
}

function passedLine(phase: Phase, autoStop: boolean): string {
  if (phase === 'signup') {
    return autoStop ? 'Sign-ups are closing automatically.' : 'Sign-ups stay open until you close them.';
  }
  if (phase === 'reco') {
    return autoStop
      ? 'Pending picks are locking in automatically. Launching is still up to you.'
      : 'Nothing locks on its own — **📣 Remind Now** or **🚀 Launch**.';
  }
  return autoStop
    ? 'Reviews are closing automatically.'
    : 'Reviews stay open until you press **🏁 Close Reviews**.';
}

/**
 * Must run before the auto-stop transitions in the same tick: they move the
 * event out of the state that says which deadline is the live one.
 */
export async function deadlinePings(env: Env): Promise<void> {
  const t = now();
  for (const p of PHASES) {
    const due = await env.DB.prepare(
      `SELECT e.*, g.manager_channel_id FROM events e JOIN guilds g ON g.guild_id = e.guild_id
       WHERE e.state = ?1 AND g.manager_channel_id IS NOT NULL
         AND e.${p.column} IS NOT NULL AND e.${p.column} <= ?2`,
    ).bind(p.state, t + SOON_SECONDS).all<EventRow & { manager_channel_id: string }>();

    for (const e of due.results) {
      const deadline = e[p.column]!;
      const kind = deadline <= t ? 'passed' : 'soon';
      try {
        if (!(await claim(env, e.event_id, p.phase, deadline, kind))) continue;
        const when = `${ts(deadline)} (${ts(deadline, 'R')})`;
        const progress = await progressLine(env, p.phase, e.event_id);
        const content = kind === 'soon'
          ? `@everyone ⏰ **${p.name} deadline** for **${e.topic}** is coming up: ${when}.\n${progress}`
          : `@everyone ⌛ **${p.name} deadline** for **${e.topic}** has passed: ${when}.\n` +
            `${progress}\n${passedLine(p.phase, !!e.auto_stop)}`;
        await postMessage(env, e.manager_channel_id, { content, allowed_mentions: { parse: ['everyone'] } });
      } catch (err) {
        console.error(`deadline ping failed for event ${e.event_id}`, err);
        // Give the claim back so the next check tries again.
        await env.DB.prepare(
          'DELETE FROM deadline_pings WHERE event_id = ?1 AND phase = ?2 AND deadline = ?3 AND kind = ?4',
        ).bind(e.event_id, p.phase, deadline, kind).run().catch(() => {});
      }
    }
  }
}
