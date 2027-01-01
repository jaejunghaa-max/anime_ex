// 💾 Back Up Now: copy every review doc as it stands.

import { editOriginal, respond } from '../discord';
import { backupsLeft, requestBackup, ROOT_FOLDER } from '../backup';
import { bg, HCtx, repaint, stale } from './common';

export function backupNow(c: HCtx): Response {
  const e = c.event;
  if (!e || !['RUNNING', 'REVEALED'].includes(e.state)) return stale(c);
  bg(c, async () => {
    await requestBackup(c.env, e.event_id);
    const n = await backupsLeft(c.env, e.event_id);
    await repaint(c);
    await editOriginal(c.env, c.i.token, {
      content: `💾 Backing up **${n}** review documents into **${ROOT_FOLDER}** in your Drive. This takes a few minutes.`,
    });
  });
  return respond.deferEphemeral();
}
