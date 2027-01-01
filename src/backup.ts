// Organised Drive folders and review-doc backups.
//
//   JAC Anime Exchanges/<exchange>/                  review docs (new launches)
//   JAC Anime Exchanges/<exchange>/Backup copies/    private copies
//
// The bot's Drive permission (drive.file) covers only what it created, so it
// makes its own folders and cannot put files into one the manager made.

import type { Env, EventRow, GuildRow } from './types';
import { driveCopy, driveCreateFolder, driveFileMeta, GoogleApiError } from './google';
import { now, truncate } from './util';

export const ROOT_FOLDER = 'JAC Anime Exchanges';
/** Copies per tick, well inside the subrequest budget. */
const BATCH = 3;

export const folderUrl = (id: string): string => `https://drive.google.com/drive/folders/${id}`;

const is404 = (e: unknown): boolean => e instanceof GoogleApiError && e.status === 404;

/** The exchange's own folder, made (with the top folder) on first use. */
export async function exchangeFolder(env: Env, guild: GuildRow, event: EventRow): Promise<string> {
  if (event.drive_folder_id) return event.drive_folder_id;
  if (!guild.drive_root_id) {
    guild.drive_root_id = await driveCreateFolder(env, guild, ROOT_FOLDER);
    await env.DB.prepare('UPDATE guilds SET drive_root_id = ?1 WHERE guild_id = ?2')
      .bind(guild.drive_root_id, guild.guild_id).run();
  }
  try {
    event.drive_folder_id = await driveCreateFolder(env, guild, event.topic ?? 'Exchange', guild.drive_root_id);
  } catch (e) {
    // The top folder was deleted: forget it and remake it next time.
    if (is404(e)) {
      await env.DB.prepare('UPDATE guilds SET drive_root_id = NULL WHERE guild_id = ?1').bind(guild.guild_id).run();
    }
    throw e;
  }
  await env.DB.prepare('UPDATE events SET drive_folder_id = ?1 WHERE event_id = ?2')
    .bind(event.drive_folder_id, event.event_id).run();
  return event.drive_folder_id;
}

export async function forgetFolders(env: Env, event: EventRow): Promise<void> {
  event.drive_folder_id = event.drive_backup_id = null;
  await env.DB.prepare('UPDATE events SET drive_folder_id = NULL, drive_backup_id = NULL WHERE event_id = ?1')
    .bind(event.event_id).run();
}

/** Queue a fresh copy of every review doc. */
export async function requestBackup(env: Env, eventId: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('UPDATE recos SET backup_id = NULL WHERE event_id = ?1').bind(eventId),
    env.DB.prepare('UPDATE events SET backup_requested = 1 WHERE event_id = ?1').bind(eventId),
  ]);
}

const PENDING = "event_id = ?1 AND status != 'DECLINED' AND doc_id IS NOT NULL AND backup_id IS NULL";

export async function backupsLeft(env: Env, eventId: number): Promise<number> {
  return (await env.DB.prepare(`SELECT COUNT(*) AS n FROM recos WHERE ${PENDING}`)
    .bind(eventId).first<{ n: number }>())?.n ?? 0;
}

/** Copy a few documents. True once nothing is left. */
export async function backupBatch(env: Env, guild: GuildRow, event: EventRow): Promise<boolean> {
  const due = await env.DB.prepare(
    `SELECT reco_id, doc_id, title,
       (SELECT display_name FROM signups s WHERE s.signup_id = recos.signup_id) AS owner
     FROM recos WHERE ${PENDING} ORDER BY signup_id, slot LIMIT ?2`,
  ).bind(event.event_id, BATCH).all<{ reco_id: number; doc_id: string; title: string | null; owner: string }>();

  if (due.results.length > 0) {
    if (!event.drive_backup_id) {
      const parent = await exchangeFolder(env, guild, event);
      event.drive_backup_id = await driveCreateFolder(env, guild, 'Backup copies', parent)
        .catch(async (e) => { if (is404(e)) await forgetFolders(env, event); throw e; });
      await env.DB.prepare('UPDATE events SET drive_backup_id = ?1 WHERE event_id = ?2')
        .bind(event.drive_backup_id, event.event_id).run();
    }
    const day = new Date(now() * 1000).toISOString().slice(0, 10);
    for (const r of due.results) {
      const name = truncate(`Review of ${r.title ?? 'anime'} by ${r.owner} (backup ${day})`, 250);
      let copy: string;
      try {
        copy = await driveCopy(env, guild, r.doc_id, name, event.drive_backup_id!);
      } catch (e) {
        if (!is404(e)) throw e;
        // Either the folder or the document is gone; find out which.
        await driveFileMeta(env, guild, event.drive_backup_id!).catch(async (inner) => {
          if (is404(inner)) await forgetFolders(env, event);
          throw inner;
        });
        copy = 'missing';
      }
      await env.DB.prepare('UPDATE recos SET backup_id = ?1 WHERE reco_id = ?2').bind(copy, r.reco_id).run();
    }
  }
  if (await backupsLeft(env, event.event_id) > 0) return false;
  await env.DB.prepare('UPDATE events SET backup_requested = 0 WHERE event_id = ?1').bind(event.event_id).run();
  event.backup_requested = 0;
  return true;
}

/**
 * The cron's turn: one event per tick, least recently tried first. It waits for
 * batched jobs, which spend most of a tick's budget (a stalled one aside).
 */
export async function runBackups(env: Env): Promise<boolean> {
  const busy = await env.DB.prepare('SELECT 1 FROM jobs WHERE done_at IS NULL AND attempts < 5 LIMIT 1').first();
  if (busy) return false;
  const event = await env.DB.prepare(
    `SELECT * FROM events WHERE backup_requested = 1
       AND event_id NOT IN (SELECT event_id FROM jobs WHERE kind = 'finish')
     ORDER BY backup_tried_at LIMIT 1`,
  ).first<EventRow>();
  if (!event) return false;
  await env.DB.prepare('UPDATE events SET backup_tried_at = ?1 WHERE event_id = ?2').bind(now(), event.event_id).run();
  const guild = await env.DB.prepare('SELECT * FROM guilds WHERE guild_id = ?1').bind(event.guild_id).first<GuildRow>();
  if (!guild) return false;
  return backupBatch(env, guild, event);
}
