-- v7.3: people the managers have restricted for future sign-ups. 'limit' = may
-- only ask for 1 anime; 'block' = may not sign up. Per guild, so it outlives
-- the event.

CREATE TABLE blacklist (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  rule TEXT NOT NULL CHECK (rule IN ('limit', 'block')),
  PRIMARY KEY (guild_id, user_id)
);
