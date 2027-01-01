-- v7.3: when each participant thread was last touched to stop it going
-- inactive. NULL = never, so existing threads are due straight away.

ALTER TABLE signups ADD COLUMN thread_touched_at INTEGER;
