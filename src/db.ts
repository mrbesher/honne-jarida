import { Clarify } from "./money.ts";
import type { Category } from "./taxonomy.ts";
import { personKey, type DebtEvent } from "./debts.ts";
import type { Expense as NewExpense, Income as NewIncome } from "./extract.ts";

export type Status = "pending" | "approved" | "admin";

export type User = {
  id: number;
  status: Status;
  currency: string;
  timezone: string | null;
  first_name: string | null;
  last_name: string | null;
  username: string | null;
  requested_at: string;
};

export type NewEntry = NewExpense | NewIncome | DebtEvent;
export type Entry = (NewExpense | NewIncome | Omit<DebtEvent, "base_cents">) & {
  debt_cash_cents: number;
  duplicate_id?: number | null;
  id: number;
  telegram_update_id: number | null;
  telegram_item_index: number | null;
};

export const getUser = (db: D1Database, id: number) =>
  db.prepare("SELECT * FROM users WHERE id=?").bind(id).first<User>();

export const insertPendingUser = (
  db: D1Database,
  u: { id: number; currency: string; timezone: string; first_name: string | null; last_name: string | null; username: string | null },
) =>
  db.prepare(
    "INSERT INTO users (id, status, currency, timezone, first_name, last_name, username) VALUES (?, 'pending', ?, ?, ?, ?, ?)"
  ).bind(u.id, u.currency, u.timezone, u.first_name, u.last_name, u.username).run();

export const setTimezone = (db: D1Database, id: number, timezone: string) =>
  db.prepare("UPDATE users SET timezone=? WHERE id=? AND status IN ('approved', 'admin')").bind(timezone, id).run();

export const approveUser = (db: D1Database, id: number) =>
  db.prepare("UPDATE users SET status='approved' WHERE id=? AND status='pending'").bind(id).run();

export const listPending = (db: D1Database) =>
  db.prepare("SELECT * FROM users WHERE status='pending' ORDER BY requested_at").all<User>();

export const sweepPendingUsers = (db: D1Database) =>
  db.prepare("DELETE FROM users WHERE status='pending' AND requested_at < datetime('now', '-3 days')").run();

export const activeUsers = (db: D1Database) =>
  db.prepare("SELECT * FROM users WHERE status IN ('approved', 'admin')").all<User>();

export const receiptJob = (db: D1Database, updateId: number) =>
  db.prepare(`SELECT completed_at FROM receipt_jobs WHERE update_id=?1
    UNION ALL SELECT 'pending' FROM pending_choices WHERE update_id=?1`)
    .bind(updateId).first<{ completed_at: string | null }>();

export const completeReceiptJob = (db: D1Database, updateId: number) =>
  db.prepare("UPDATE receipt_jobs SET completed_at=datetime('now') WHERE update_id=?")
    .bind(updateId).run();

const insertEntry = (db: D1Database, userId: number, updateId: number, index: number, entry: NewEntry) => {
  const values = [userId, entry.date, entry.amount_cents, entry.note, updateId, index];
  if (entry.kind === "expense") {
    return db.prepare(`INSERT INTO expenses
      (user_id, date, amount_cents, note, telegram_update_id, telegram_item_index, category, subcategory, source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(...values, entry.category, entry.subcategory, entry.source);
  }
  if (entry.kind === "income") {
    return db.prepare(`INSERT INTO incomes
      (user_id, date, amount_cents, note, telegram_update_id, telegram_item_index, source)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(...values, entry.source);
  }
  return db.prepare(`INSERT INTO debt_events
    (user_id, date, amount_cents, note, telegram_update_id, telegram_item_index, action, person, person_key, currency, base_cents, paid_currency, paid_cents)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(...values, entry.kind, entry.person, personKey(entry.person), entry.currency, entry.base_cents, entry.paid_currency, entry.paid_cents);
};

export const savedEntries = (db: D1Database, userId: number, updateId: number) =>
  db.prepare(`SELECT e.*, CASE e.kind
    WHEN 'expense' THEN (SELECT MAX(id) FROM expenses
      WHERE user_id=e.user_id AND date=e.date AND amount_cents=e.amount_cents AND id<e.id
        AND category=e.category AND subcategory=e.subcategory AND source IS e.source AND note IS e.note)
    WHEN 'income' THEN (SELECT MAX(id) FROM incomes
      WHERE user_id=e.user_id AND date=e.date AND amount_cents=e.amount_cents AND id<e.id
        AND source IS e.source AND note IS e.note)
    ELSE (SELECT MAX(id) FROM debt_events
      WHERE user_id=e.user_id AND date=e.date AND amount_cents=e.amount_cents AND id<e.id
        AND action=e.kind AND person_key=e.person_key AND currency=e.currency AND cash_cents=e.debt_cash_cents)
    END AS duplicate_id
    FROM ledger AS e WHERE e.user_id=? AND e.telegram_update_id=? ORDER BY e.telegram_item_index`)
    .bind(userId, updateId);

// The job's primary key protects the entire message, even if a saved item was later deleted.
export const saveEntries = async (db: D1Database, userId: number, updateId: number, entries: NewEntry[]) => {
  try {
    const results = await db.batch<Entry>([
      db.prepare("INSERT INTO receipt_jobs (update_id, extracted_json) VALUES (?, '[]')").bind(updateId),
      ...entries.map((entry, i) => insertEntry(db, userId, updateId, i, entry)),
      savedEntries(db, userId, updateId),
    ]);
    return results.at(-1)!.results;
  } catch (error) {
    if (String(error).includes("UNIQUE constraint failed: receipt_jobs.update_id")) return null;
    throw error;
  }
};

export type Table = "expenses" | "incomes" | "debt_events";
const tableFor = (kind: NewEntry["kind"]): Table =>
  kind === "expense" ? "expenses" : kind === "income" ? "incomes" : "debt_events";

// Both applying and reverting an edit require the row we showed the user to still match.
export const changeEntry = (db: D1Database, user: number, before: Entry, after: Entry) => {
  if ((before.telegram_update_id ?? 0) < 0) throw new Clarify("Edit this payment in Ours.");
  if (before.id !== after.id || before.kind !== after.kind) throw new Error("Mismatched edit");
  if (before.kind === "expense" || before.kind === "income") {
    if (after.kind !== "income" && after.kind !== "expense") throw new Error("Expected payment");
    const expense = before.kind === "expense" && after.kind === "expense";
    const columns = "date=?, amount_cents=?, source=?, note=?" + (expense ? ", category=?, subcategory=?" : "");
    const values = (e: typeof before) => [e.date, e.amount_cents, e.source, e.note,
      ...(e.kind === "expense" ? [e.category, e.subcategory] : [])];
    return db.prepare(`UPDATE ${tableFor(before.kind)} SET ${columns}
      WHERE id=? AND user_id=? AND date=? AND amount_cents=? AND source IS ? AND note IS ?
      ${expense ? "AND category=? AND subcategory=?" : ""} RETURNING id`)
      .bind(...values(after), before.id, user, ...values(before));
  }
  if (after.kind === "income" || after.kind === "expense") throw new Error("Expected debt");
  // Replay the affected timeline atomically. Only positive principal can change
  // currency, so only the old currency could become overpaid.
  const repayment = before.kind === "collect" || before.kind === "repay";
  const change = after.currency !== before.currency ? 0 : repayment ? -after.amount_cents : after.amount_cents;
  return db.prepare(`UPDATE debt_events AS d
    SET date=?, amount_cents=?, currency=?, paid_cents=?, paid_currency=?, base_cents=?
    WHERE d.id=? AND d.user_id=? AND d.date=? AND d.amount_cents=? AND d.currency=?
      AND d.paid_cents IS ? AND d.paid_currency IS ? AND d.cash_cents=?
      AND NOT EXISTS (SELECT 1 FROM (
        SELECT SUM(CASE WHEN e.id=d.id THEN ? ELSE e.change_cents END)
          OVER (ORDER BY CASE WHEN e.id=d.id THEN ? ELSE e.date END, e.id) AS remaining
        FROM debt_events e WHERE e.user_id=d.user_id AND e.person_key=d.person_key
          AND e.direction=d.direction AND e.currency=d.currency
      ) WHERE remaining<0) RETURNING id`)
    .bind(after.date, after.amount_cents, after.currency, after.paid_cents, after.paid_currency, Math.abs(after.debt_cash_cents),
      before.id, user, before.date, before.amount_cents, before.currency,
      before.paid_cents, before.paid_currency, before.debt_cash_cents, change, after.date);
};

export const setCategoryAndSub = (db: D1Database, userId: number, id: number, cat: Category, sub: string) =>
  db.prepare("UPDATE expenses SET category=?, subcategory=? WHERE id=? AND user_id=?").bind(cat, sub, id, userId).run();

export const remove = (db: D1Database, userId: number, id: number, table: Table) =>
  db.prepare(`DELETE FROM ${table} WHERE id=? AND user_id=? AND COALESCE(telegram_update_id,0)>=0`).bind(id, userId).run();

export const entry = (db: D1Database, userId: number, id: number, table: Table) => {
  const condition = table === "expenses" ? "kind='expense'" : table === "incomes" ? "kind='income'" : "person IS NOT NULL";
  return db.prepare(`SELECT * FROM ledger WHERE id=? AND user_id=? AND ${condition}`).bind(id, userId).first<Entry>();
};

export const recent = (db: D1Database, userId: number, limit: number, order: "date" | "saved" = "date") =>
  db.prepare(`SELECT * FROM ledger WHERE user_id=?
    ORDER BY ${order === "date" ? "date DESC," : ""} created_at DESC, telegram_update_id DESC, telegram_item_index DESC, id DESC LIMIT ?`)
    .bind(userId, limit).all<Entry>();

export const undo = async (db: D1Database, userId: number, updateId: number) => {
  const [row] = (await recent(db, userId, 1, "saved")).results;
  if (!row) return null;
  if ((row.telegram_update_id ?? 0) < 0) throw new Clarify("Edit this payment in Ours.");
  const [removed] = await db.batch([
    db.prepare(`DELETE FROM ${tableFor(row.kind)} WHERE user_id=? AND id=?
      AND COALESCE(telegram_update_id,0)>=0 AND NOT EXISTS (SELECT 1 FROM receipt_jobs WHERE update_id=?) RETURNING id`).bind(userId, row.id, updateId),
    db.prepare("INSERT OR IGNORE INTO receipt_jobs (update_id, extracted_json, completed_at) VALUES (?, '[]', datetime('now'))")
      .bind(updateId),
  ]);
  return removed.results.length ? row : null;
};

export type CashTotals = { income_cents: number; expense_cents: number; debt_cash_cents: number };

export const flowColumns = `
  COALESCE(SUM(amount_cents) FILTER (WHERE kind='income'), 0) AS income_cents,
  COALESCE(SUM(amount_cents) FILTER (WHERE kind='expense'), 0) AS expense_cents,
  COALESCE(SUM(debt_cash_cents), 0) AS debt_cash_cents`;

export const cashChange = (r: CashTotals) => r.income_cents - r.expense_cents + r.debt_cash_cents;

export const cashTotals = async (db: D1Database, userId: number, before: string, from = "") =>
  (await db.prepare(`SELECT ${flowColumns} FROM ledger WHERE user_id=? AND date>=? AND date<?`)
    .bind(userId, from, before).first<CashTotals>())!;

export const topSubcategoriesBetween = (db: D1Database, userId: number, from: string, before: string, limit = 5) =>
  db.prepare(
    `SELECT category, subcategory, SUM(amount_cents) AS cents
     FROM expenses
     WHERE user_id=? AND date >= ? AND date < ?
     GROUP BY category, subcategory
     ORDER BY cents DESC, category, subcategory
     LIMIT ?`
  ).bind(userId, from, before, limit).all<{ category: string; subcategory: string; cents: number }>();

export const monthlyCashflowBetween = (db: D1Database, userId: number, from: string, before: string) =>
  db.prepare(`SELECT substr(date, 1, 7) AS ym, ${flowColumns} FROM ledger
    WHERE user_id=? AND date>=? AND date<? GROUP BY ym ORDER BY ym`)
    .bind(userId, from, before).all<CashTotals & { ym: string }>();

export const monthlySubcategoriesBetween = (db: D1Database, userId: number, from: string, before: string) =>
  db.prepare(
    `SELECT substr(date, 1, 7) AS ym, category, subcategory, SUM(amount_cents) AS cents
     FROM expenses
     WHERE user_id=? AND date >= ? AND date < ?
     GROUP BY ym, category, subcategory
     ORDER BY ym, cents DESC`
  ).bind(userId, from, before).all<{ ym: string; category: string; subcategory: string; cents: number }>();

export const burn = async (db: D1Database, userId: number, days: number, today: string) =>
  (await db.prepare(
    "SELECT COALESCE(SUM(amount_cents), 0) AS cents FROM expenses WHERE user_id=? AND date > date(?, ?) AND date <= ?"
  ).bind(userId, today, `-${days} days`, today).first<{ cents: number }>())?.cents ?? 0;

const insertPrompt = (db: D1Database, chat_id: number, message_id: number) =>
  db.prepare("INSERT INTO pending_prompts VALUES (?, ?, datetime('now', '+10 minutes'))")
    .bind(chat_id, message_id);

export const trackPrompt = (db: D1Database, chat: number, message: number) =>
  insertPrompt(db, chat, message).run();

export const trackChoice = (
  db: D1Database, chat: number, message: number, user: number, update: number, payload: object,
  change?: D1PreparedStatement,
) =>
  db.batch([
    insertPrompt(db, chat, message),
    db.prepare(`INSERT INTO pending_choices (chat_id, message_id, user_id, update_id, payload)
      VALUES (?, ?, ?, ?, ?)`).bind(chat, message, user, update, JSON.stringify(payload)),
    ...(change ? [
      db.prepare("INSERT INTO receipt_jobs (update_id, extracted_json, completed_at) VALUES (?, '[]', datetime('now'))").bind(update),
      change,
    ] : []),
  ]);

// Only the original sender can consume a choice, including when two taps arrive together.
export const takeChoice = (db: D1Database, chat: number, message: number, user: number) =>
  db.prepare(`DELETE FROM pending_choices WHERE chat_id=? AND message_id=? AND user_id=?
    AND EXISTS (SELECT 1 FROM pending_prompts p WHERE p.chat_id=pending_choices.chat_id
      AND p.message_id=pending_choices.message_id AND p.expires_at>=datetime('now'))
    RETURNING update_id, payload`).bind(chat, message, user).first<{ update_id: number; payload: string }>();

export const activePrompt = (db: D1Database, chat_id: number, message_id: number) =>
  db.prepare(
    "SELECT 1 AS active FROM pending_prompts WHERE chat_id=? AND message_id=? AND expires_at >= datetime('now')"
  ).bind(chat_id, message_id).first<{ active: number }>();

export const dropPrompt = (db: D1Database, chat_id: number, message_id: number) =>
  db.prepare("DELETE FROM pending_prompts WHERE chat_id=? AND message_id=?")
    .bind(chat_id, message_id).run();

export const sweep = (db: D1Database) =>
  db.prepare("DELETE FROM pending_prompts WHERE expires_at < datetime('now') RETURNING chat_id, message_id")
    .all<{ chat_id: number; message_id: number }>();

export const monthSummary = (db: D1Database, userId: number, ym: string) =>
  db.prepare(
    "SELECT category, SUM(amount_cents) AS cents, COUNT(*) AS n FROM expenses WHERE user_id=?1 AND date >= ?2 || '-01' AND date < date(?2 || '-01', '+1 month') GROUP BY category ORDER BY cents DESC"
  ).bind(userId, ym).all<{ category: string; cents: number; n: number }>();

export const subcategorySummary = (db: D1Database, userId: number, ym: string) =>
  db.prepare(
    "SELECT category, subcategory, SUM(amount_cents) AS cents, COUNT(*) AS n FROM expenses WHERE user_id=? AND substr(date, 1, 7) = ? GROUP BY category, subcategory ORDER BY cents DESC"
  ).bind(userId, ym).all<{ category: string; subcategory: string; cents: number; n: number }>();

export const biggestInMonth = (db: D1Database, userId: number, ym: string, limit: number) =>
  db.prepare(
    "SELECT id, date, amount_cents, category, subcategory, note FROM expenses WHERE user_id=?1 AND date >= ?2 || '-01' AND date < date(?2 || '-01', '+1 month') ORDER BY amount_cents DESC LIMIT ?3"
  ).bind(userId, ym, limit).all<{ id: number; date: string; amount_cents: number; category: string; subcategory: string; note: string | null }>();

export const subcatVsAvg = (db: D1Database, userId: number, ym: string, lookbackMonths: number, limit: number) =>
  db.prepare(
    `WITH window AS (
       SELECT category, subcategory, substr(date, 1, 7) AS ym, SUM(amount_cents) AS cents
       FROM expenses
       WHERE user_id=?1
         AND date >= date(?2 || '-01', '-' || ?3 || ' months')
         AND date <  date(?2 || '-01', '+1 month')
       GROUP BY category, subcategory, ym
     )
     SELECT category, subcategory,
       SUM(CASE WHEN ym = ?2 THEN cents ELSE 0 END) AS current_cents,
       CAST(SUM(CASE WHEN ym < ?2 THEN cents ELSE 0 END) * 1.0 / ?3 AS INTEGER) AS avg_cents
     FROM window
     GROUP BY category, subcategory
     HAVING current_cents > 0
     ORDER BY current_cents DESC
     LIMIT ?4`
  ).bind(userId, ym, lookbackMonths, limit)
    .all<{ category: string; subcategory: string; current_cents: number; avg_cents: number }>();

export const recurring = (db: D1Database, userId: number, today: string) =>
  db.prepare(
    `SELECT category, subcategory,
       COUNT(*) AS n,
       CAST(AVG(amount_cents) AS INTEGER) AS avg_cents,
       MAX(note) AS note,
       MAX(date) AS last_date,
       (julianday(MAX(date)) - julianday(MIN(date))) / (COUNT(*) - 1) AS interval_days
     FROM expenses
     WHERE user_id=?1 AND date >= date(?2, '-3 months') AND date <= ?2
     GROUP BY category, subcategory
     HAVING COUNT(*) BETWEEN 3 AND 12
        AND (julianday(MAX(date)) - julianday(MIN(date))) / (COUNT(*) - 1) BETWEEN 22 AND 37
        AND (MAX(amount_cents) - MIN(amount_cents)) * 1.0 / AVG(amount_cents) < 0.15
        AND AVG(amount_cents) >= (
          SELECT amount_cents FROM expenses WHERE user_id=?1 ORDER BY amount_cents
          LIMIT 1 OFFSET (SELECT COUNT(*) / 4 FROM expenses WHERE user_id=?1)
        )
     ORDER BY MAX(date) DESC`
  ).bind(userId, today).all<{ category: string; subcategory: string; n: number; avg_cents: number; note: string | null; last_date: string; interval_days: number }>();

export const allExpenses = (db: D1Database) =>
  db.prepare("SELECT * FROM expenses ORDER BY id").all();

export const allIncomes = (db: D1Database) =>
  db.prepare("SELECT * FROM incomes ORDER BY id").all();
