-- v7.3: the anime list each member linked for the Taste Test. Per guild, so it
-- outlives the event. Only people who saved one can be compared.

CREATE TABLE list_links (
  guild_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  site TEXT NOT NULL CHECK (site IN ('mal', 'anilist')),
  username TEXT NOT NULL,
  PRIMARY KEY (guild_id, user_id)
);
