-- v7.3: a recipient who has received a pick can ask their Secret Santa for
-- something ("something shorter, please"), and the Santa can reply once.

CREATE TABLE reco_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id INTEGER NOT NULL REFERENCES events(event_id) ON DELETE CASCADE,
  signup_id INTEGER NOT NULL REFERENCES signups(signup_id) ON DELETE CASCADE, -- the recipient
  message TEXT NOT NULL,
  reply TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX reco_requests_signup ON reco_requests(signup_id);
