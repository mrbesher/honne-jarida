CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'admin')),
  currency TEXT NOT NULL,
  timezone TEXT,
  first_name TEXT,
  last_name TEXT,
  username TEXT,
  requested_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  date TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  category TEXT NOT NULL,
  subcategory TEXT NOT NULL,
  source TEXT,
  note TEXT,
  telegram_update_id INTEGER,
  telegram_item_index INTEGER,
  telegram_reply_message_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX expenses_user_date ON expenses(user_id, date);
CREATE UNIQUE INDEX expenses_telegram_item
ON expenses(telegram_update_id, telegram_item_index)
WHERE telegram_update_id IS NOT NULL;

CREATE TABLE incomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  date TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  source TEXT,
  note TEXT,
  telegram_update_id INTEGER,
  telegram_item_index INTEGER,
  telegram_reply_message_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX incomes_user_date ON incomes(user_id, date);
CREATE UNIQUE INDEX incomes_telegram_item
ON incomes(telegram_update_id, telegram_item_index)
WHERE telegram_update_id IS NOT NULL;

CREATE TABLE receipt_jobs (
  update_id INTEGER PRIMARY KEY,
  extracted_json TEXT NOT NULL,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE pending_prompts (
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (chat_id, message_id)
);

CREATE TABLE pending_choices (
  update_id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  chat_id INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  payload TEXT NOT NULL,
  UNIQUE (chat_id, message_id),
  FOREIGN KEY (chat_id, message_id) REFERENCES pending_prompts(chat_id, message_id) ON DELETE CASCADE
);

CREATE TABLE debt_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  date TEXT NOT NULL,
  person TEXT NOT NULL,
  person_key TEXT NOT NULL CHECK (length(person_key) > 0),
  action TEXT NOT NULL CHECK (action IN ('lend', 'borrow', 'collect', 'repay', 'owed', 'owe')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND typeof(amount_cents) = 'integer'),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  paid_currency TEXT,
  paid_cents INTEGER CHECK (paid_cents > 0),
  base_cents INTEGER NOT NULL CHECK (base_cents >= 0),
  note TEXT,
  telegram_update_id INTEGER NOT NULL,
  telegram_item_index INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  direction TEXT AS (CASE WHEN action IN ('lend', 'collect', 'owed') THEN 'owed_to_me' ELSE 'i_owe' END),
  change_cents INTEGER AS (CASE WHEN action IN ('collect', 'repay') THEN -amount_cents ELSE amount_cents END),
  cash_cents INTEGER AS (CASE
    WHEN action IN ('lend', 'repay') THEN -base_cents
    WHEN action IN ('borrow', 'collect') THEN base_cents
    ELSE 0 END),
  CHECK ((paid_currency IS NULL) = (paid_cents IS NULL)),
  UNIQUE (telegram_update_id, telegram_item_index)
);
CREATE INDEX debts_person_date ON debt_events(user_id, person_key, direction, currency, date);
CREATE INDEX debts_user_date ON debt_events(user_id, date);

CREATE VIEW debt_history AS
SELECT *, SUM(change_cents) OVER (
  PARTITION BY user_id, person_key, direction, currency ORDER BY date, id
) AS remaining_cents
FROM debt_events;

-- Check every later balance too, including after a backdated payment or undo.
CREATE TRIGGER check_repayment AFTER INSERT ON debt_events
WHEN NEW.change_cents < 0
BEGIN
  SELECT RAISE(ABORT, 'debt_overpayment') FROM debt_history
  WHERE user_id = NEW.user_id AND person_key = NEW.person_key
    AND direction = NEW.direction AND currency = NEW.currency AND remaining_cents < 0;
END;

CREATE TRIGGER check_debt_undo AFTER DELETE ON debt_events
WHEN OLD.change_cents > 0
BEGIN
  SELECT RAISE(ABORT, 'debt_overpayment') FROM debt_history
  WHERE user_id = OLD.user_id AND person_key = OLD.person_key
    AND direction = OLD.direction AND currency = OLD.currency AND remaining_cents < 0;
END;

CREATE TABLE debt_people (
  user_id INTEGER NOT NULL REFERENCES users(id),
  person_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  PRIMARY KEY (user_id, person_key)
) WITHOUT ROWID;

CREATE TRIGGER remember_debt_person AFTER INSERT ON debt_events
BEGIN
  INSERT OR IGNORE INTO debt_people (user_id, person_key, display_name)
  VALUES (NEW.user_id, NEW.person_key, NEW.person);
END;

CREATE TRIGGER forget_debt_person AFTER DELETE ON debt_events
WHEN NOT EXISTS (SELECT 1 FROM debt_events WHERE user_id=OLD.user_id AND person_key=OLD.person_key)
BEGIN
  DELETE FROM debt_people WHERE user_id=OLD.user_id AND person_key=OLD.person_key;
END;

CREATE VIEW ledger AS
SELECT id, user_id, date, created_at, telegram_update_id, telegram_item_index,
  'expense' AS kind, amount_cents, category, subcategory, source, note, NULL AS person, NULL AS currency,
  NULL AS paid_currency, NULL AS paid_cents, 0 AS debt_cash_cents, NULL AS person_key
FROM expenses
UNION ALL
SELECT id, user_id, date, created_at, telegram_update_id, telegram_item_index,
  'income', amount_cents, NULL, NULL, source, note, NULL, NULL, NULL, NULL, 0, NULL
FROM incomes
UNION ALL
SELECT id, user_id, date, created_at, telegram_update_id, telegram_item_index,
  action, amount_cents, NULL, NULL, NULL, note, display_name, currency, paid_currency, paid_cents, cash_cents, person_key
FROM debt_events JOIN debt_people USING (user_id, person_key);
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
