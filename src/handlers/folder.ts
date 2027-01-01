// 📁 Review Folder: the manager pastes a link to the Drive folder they keep
// this exchange's reviews in. It is only ever linked to.

import { modalFields } from '../types';
import { editOriginal, modalText, respond } from '../discord';
import { bg, HCtx, repaint, stale } from './common';

const DRIVE_FOLDER = /^https:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/[\w-]+(?:\?[\w=&-]*)?$/;

export function folderModal(c: HCtx): Response {
  const e = c.event;
  if (!e || !['RUNNING', 'CLOSING', 'REVEALED'].includes(e.state)) return stale(c);
  return respond.modal('axm:folder', 'Review folder link', [
    modalText('url', 'Google Drive folder link', {
      value: e.folder_url ?? '', max: 300, required: false,
      description: 'Leave this empty to remove the link.',
    }),
  ]);
}

export async function folderSubmit(c: HCtx): Promise<Response> {
  const e = c.event;
  if (!e) return stale(c);
  const url = (modalFields(c.i.data?.components).get('url') ?? '').trim();
  if (url && !DRIVE_FOLDER.test(url)) {
    return respond.ephemeral({ content: '⚠ Paste a link that starts with `https://drive.google.com/drive/folders/`.' });
  }
  await c.env.DB.prepare('UPDATE events SET folder_url = ?1 WHERE event_id = ?2')
    .bind(url || null, e.event_id).run();
  bg(c, async () => {
    await repaint(c);
    await editOriginal(c.env, c.i.token, {
      content: url ? '📁 The review folder link is saved.' : '📁 The review folder link is removed.',
    });
  });
  return respond.deferEphemeral();
}
