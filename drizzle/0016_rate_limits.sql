-- DB-backed fixed-window rate limits for sensitive/create actions
-- (2026-12-27): in-memory buckets don't span serverless instances.
CREATE TABLE rate_limits (
  key TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);
