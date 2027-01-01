// Manager-channel confirmations ("Only you can see this") delete themselves so
// they do not pile up. Anything with buttons or menus stays, as does the Check
// Reviews report and any warning.

import type { Env, Interaction } from './types';
import { EPHEMERAL, IT, RT } from './types';
import { dapi } from './discord';
import { sleep } from './util';

/** A Worker may only run about 30 s past its response. */
const KEEP_MS = 20_000;

const KEPT_ACTIONS = new Set(['review_check', 'blacklist', 'bl_limit', 'bl_block', 'bl_remove']);

export async function tidyReply(env: Env, i: Interaction, response: Response): Promise<void> {
  const action = (i.data?.custom_id ?? '').split(':')[1] ?? '';
  if (KEPT_ACTIONS.has(action)) return;
  const body = await response.json() as { type?: number; data?: { flags?: number } };
  const fresh = (body.type === RT.MESSAGE || body.type === RT.DEFER_MESSAGE)
    && !!((body.data?.flags ?? 0) & EPHEMERAL);
  // Pressing a button on a private prompt rewrites that prompt.
  const rewrite = i.type !== IT.MODAL && (body.type === RT.DEFER_UPDATE || body.type === RT.UPDATE_MESSAGE)
    && !!((i.message?.flags ?? 0) & EPHEMERAL);
  if (!fresh && !rewrite) return;

  await sleep(KEEP_MS);
  const path = `/webhooks/${env.DISCORD_APP_ID}/${i.token}/messages/@original`;
  const msg = await dapi<{ content?: string; components?: unknown[] }>(env, 'GET', path);
  if (msg.components?.length || msg.content?.startsWith('⚠')) return;
  await dapi(env, 'DELETE', path);
}
