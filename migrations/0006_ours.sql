-- A deployment may connect one approved EUR account to its Ours binding.
CREATE TABLE ours_profile (
  slot INTEGER PRIMARY KEY CHECK(slot=1),
  user_id INTEGER UNIQUE NOT NULL REFERENCES users(id),
  roommate TEXT NOT NULL CHECK(length(trim(roommate))>0)
);
CREATE TABLE ours_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES ours_profile(user_id),
  origin TEXT NOT NULL,
  applied TEXT NOT NULL DEFAULT 'null',
  review TEXT,
  token TEXT UNIQUE,
  version INTEGER NOT NULL DEFAULT 0,
  UNIQUE(user_id,origin)
);
