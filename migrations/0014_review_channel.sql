-- v7.3: the channel where people post reviews by hand, picked on the manager
-- panel. On the guild so it carries over to the next exchange.

ALTER TABLE guilds ADD COLUMN review_channel_id TEXT;

-- When reviewing started and ended: the window the check counts posts in.
-- NULL for an exchange that launched or closed before this migration.
ALTER TABLE events ADD COLUMN launched_at INTEGER;
ALTER TABLE events ADD COLUMN closed_at INTEGER;
