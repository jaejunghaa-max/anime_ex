// Stops participant threads going inactive, without posting anything. Discord
// counts a change of auto-archive duration (and unarchiving) as activity, so
// each thread gets one every few days until 🧹 Finish deletes it.

import type { Env } from './types';
import { dapi, DiscordApiError } from './discord';
import { now } from './util';

const EVERY = 3 * 24 * 3600;
const RETRY = 3600;
const WEEK_MINUTES = 10080;
const THREE_DAYS_MINUTES = 4320;
/** Up to three calls each, on top of whatever else the tick does. */
const PER_RUN = 3;

export async function keepThreadsActive(env: Env): Promise<void> {
  // A launch or close batch already uses most of the tick's subrequests. A
  // stalled job (5+ failures) must not hold this up for good.
  const busy = await env.DB
    .prepare('SELECT 1 FROM jobs WHERE done_at IS NULL AND attempts < 5 LIMIT 1').first();
  if (busy) return;

  const due = await env.DB.prepare(
    `SELECT signup_id, thread_id FROM signups
     WHERE thread_id IS NOT NULL AND (thread_touched_at IS NULL OR thread_touched_at <= ?1)
       AND event_id NOT IN (SELECT event_id FROM jobs WHERE kind = 'finish')
     ORDER BY thread_touched_at, signup_id LIMIT ?2`,
  ).bind(now() - EVERY, PER_RUN).all<{ signup_id: number; thread_id: string }>();

  for (const s of due.results) {
    let touched = now();
    try {
      await touch(env, s.thread_id);
    } catch (e) {
      console.error(`thread keep-alive failed for ${s.thread_id}`, e);
      // Gone or closed to us: wait the full period. Otherwise retry soon.
      const permanent = e instanceof DiscordApiError && (e.status === 403 || e.status === 404);
      if (!permanent) touched = now() - EVERY + RETRY;
    }
    await env.DB.prepare('UPDATE signups SET thread_touched_at = ?1 WHERE signup_id = ?2')
      .bind(touched, s.signup_id).run();
  }
}

async function touch(env: Env, threadId: string): Promise<void> {
  const path = `/channels/${threadId}`;
  const thread = await dapi<{ thread_metadata?: { archived?: boolean } }>(env, 'GET', path);
  if (thread.thread_metadata?.archived) {
    await dapi(env, 'PATCH', path, { archived: false, auto_archive_duration: WEEK_MINUTES });
    return;
  }
  await dapi(env, 'PATCH', path, { auto_archive_duration: THREE_DAYS_MINUTES });
  await dapi(env, 'PATCH', path, { auto_archive_duration: WEEK_MINUTES });
}
