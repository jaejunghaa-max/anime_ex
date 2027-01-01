-- v7.3: folders the bot makes in the connected Drive, and review-doc backups.
-- `folder_url` (a link the manager pasted) is separate and never written to.

ALTER TABLE guilds ADD COLUMN drive_root_id TEXT;        -- "JAC Anime Exchanges"
ALTER TABLE events ADD COLUMN drive_folder_id TEXT;      -- one per exchange
ALTER TABLE events ADD COLUMN drive_backup_id TEXT;      -- "Backup copies" inside it
ALTER TABLE events ADD COLUMN backup_requested INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN backup_tried_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE recos ADD COLUMN backup_id TEXT;             -- copy's id, or 'missing'
