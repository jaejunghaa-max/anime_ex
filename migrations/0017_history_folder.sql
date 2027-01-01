-- v7.3: a link to the exchange's review folder (pasted by the manager; the bot
-- never writes to it), and a short record of finished exchanges, which outlives
-- the event rows that Finish deletes.

ALTER TABLE events ADD COLUMN folder_url TEXT;

CREATE TABLE exchange_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  title TEXT NOT NULL,
  sheet_url TEXT,
  folder_url TEXT,
  finished_at INTEGER NOT NULL
);
CREATE INDEX exchange_history_guild ON exchange_history(guild_id, finished_at);
