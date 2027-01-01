-- v7.3: the shows of a finished exchange, as [{"t": title, "r": 0|1}] where r
-- is "someone wrote a review". Titles only, never who gave or got them.

ALTER TABLE exchange_history ADD COLUMN shows_json TEXT NOT NULL DEFAULT '[]';
