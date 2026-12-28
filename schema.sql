CREATE TABLE IF NOT EXISTS drafts (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  wallet TEXT NOT NULL,
  status TEXT NOT NULL,
  tx_hash TEXT,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS drafts_created ON drafts(created_at);

CREATE TABLE IF NOT EXISTS decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  verdict TEXT NOT NULL,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  wallet TEXT NOT NULL,
  target TEXT NOT NULL,
  reason TEXT,
  draft_id TEXT,
  tx_hash TEXT
);
CREATE INDEX IF NOT EXISTS decisions_verdict ON decisions(verdict, id);
CREATE INDEX IF NOT EXISTS decisions_draft ON decisions(draft_id);

CREATE TABLE IF NOT EXISTS pauses (
  wallet TEXT PRIMARY KEY,
  paused_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS launches (
  token TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  deployer TEXT NOT NULL,
  pair TEXT NOT NULL,
  curve TEXT,
  block INTEGER NOT NULL,
  ts INTEGER NOT NULL,
  name TEXT,
  symbol TEXT,
  tx_hash TEXT
);
CREATE INDEX IF NOT EXISTS launches_block ON launches(block);

CREATE TABLE IF NOT EXISTS cursors (
  name TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS cache (
  key TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  body TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS history (
  symbol TEXT NOT NULL,
  ts INTEGER NOT NULL,
  price REAL NOT NULL,
  PRIMARY KEY (symbol, ts)
);
CREATE INDEX IF NOT EXISTS history_ts ON history(ts);

CREATE TABLE IF NOT EXISTS usage (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (day, kind)
);
