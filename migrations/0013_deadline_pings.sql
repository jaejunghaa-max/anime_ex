-- v7.3: @everyone pings in the manager channel, 24 h before each deadline and
-- when it passes. A row means "sent" (or deliberately skipped). The deadline
-- itself is part of the key, so a moved deadline pings again.

CREATE TABLE deadline_pings (
  event_id INTEGER NOT NULL REFERENCES events(event_id) ON DELETE CASCADE,
  phase    TEXT NOT NULL,      -- 'signup' | 'reco' | 'review'
  deadline INTEGER NOT NULL,
  kind     TEXT NOT NULL,      -- 'soon' | 'passed'
  sent_at  INTEGER NOT NULL,
  PRIMARY KEY (event_id, phase, deadline, kind)
);
