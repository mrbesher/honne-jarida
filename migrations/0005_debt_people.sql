CREATE TABLE debt_people (
  user_id INTEGER NOT NULL REFERENCES users(id),
  person_key TEXT NOT NULL,
  display_name TEXT NOT NULL,
  PRIMARY KEY (user_id, person_key)
) WITHOUT ROWID;

-- Insertion order determines spelling, even for backdated loans.
INSERT INTO debt_people (user_id, person_key, display_name)
SELECT user_id, person_key, person FROM debt_events
WHERE id IN (SELECT MIN(id) FROM debt_events GROUP BY user_id, person_key);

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

DROP VIEW ledger;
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
