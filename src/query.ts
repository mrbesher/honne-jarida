import { cashChange, flowColumns, type CashTotals } from "./db.ts";
import { balances, history, historyNames, personKey } from "./debts.ts";
import { Clarify } from "./money.ts";
import { CATEGORIES, canonicalCategory, canonicalSubcategory } from "./taxonomy.ts";
import { isIsoDate, shiftMonth } from "./time.ts";

type Aggregate = "sum" | "count" | "avg" | "min" | "max";
type CommonGroup = "source" | "date" | "month" | "weekday";
type ExpenseGroup = CommonGroup | "category" | "subcategory";
type CommonOrder = Aggregate | CommonGroup | "amount_cents";
type ExpenseOrder = CommonOrder | "category" | "subcategory";

type CommonWhere = {
  date_from?: string;
  date_to?: string;
  min_cents?: number;
  max_cents?: number;
  text_like?: string;
  note_like?: string;
  source_like?: string;
};

export type ExpenseQueryArgs = {
  where?: CommonWhere & {
    category_in?: string[];
    category_not_in?: string[];
    subcategory_in?: string[];
    subcategory_not_in?: string[];
  };
  group_by?: ExpenseGroup[];
  select?: Aggregate[];
  order_by?: { col: ExpenseOrder; dir?: "asc" | "desc" };
  limit?: number;
};

export type IncomeQueryArgs = {
  where?: CommonWhere;
  group_by?: CommonGroup[];
  select?: Aggregate[];
  order_by?: { col: CommonOrder; dir?: "asc" | "desc" };
  limit?: number;
};

export type CashflowQueryArgs = {
  date_from?: string;
  date_to?: string;
  group_by?: "month";
};

const AGG_SQL: Record<Aggregate, string> = {
  sum: "COALESCE(SUM(amount_cents), 0)",
  count: "COUNT(*)",
  avg: "COALESCE(CAST(AVG(amount_cents) AS INTEGER), 0)",
  min: "COALESCE(MIN(amount_cents), 0)",
  max: "COALESCE(MAX(amount_cents), 0)",
};

const COMMON_GROUP_SQL: Record<CommonGroup, string> = {
  source: "source",
  date: "date",
  month: "strftime('%Y-%m', date)",
  weekday: "strftime('%w', date)",
};

const EXPENSE_GROUP_SQL: Record<ExpenseGroup, string> = {
  ...COMMON_GROUP_SQL,
  category: "category",
  subcategory: "subcategory",
};

const AGGREGATES = new Set(Object.keys(AGG_SQL));
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const QUERY_KEYS = new Set(["where", "group_by", "select", "order_by", "limit"]);
const COMMON_WHERE_KEYS = new Set(["date_from", "date_to", "min_cents", "max_cents", "text_like", "note_like", "source_like"]);
const EXPENSE_WHERE_KEYS = new Set([...COMMON_WHERE_KEYS, "category_in", "category_not_in", "subcategory_in", "subcategory_not_in"]);
const ORDER_KEYS = new Set(["col", "dir"]);
const CASHFLOW_KEYS = new Set(["date_from", "date_to", "group_by"]);

const record = (value: unknown, name: string): Record<string, unknown> => {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${name} must be an object`);
  return value as Record<string, unknown>;
};

const allowOnly = (value: Record<string, unknown>, allowed: ReadonlySet<string>, name: string) => {
  const unknown = Object.keys(value).find(key => !allowed.has(key));
  if (unknown) throw new Error(`${name} contains unknown field ${unknown}`);
};

const optionalString = (value: unknown, name: string) => {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`${name} must be a string`);
  return value;
};

const optionalInteger = (value: unknown, name: string) => {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value)) throw new Error(`${name} must be an integer`);
  return value as number;
};

const enumArray = <T extends string>(value: unknown, allowed: ReadonlySet<string>, name: string): T[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== "string" || !allowed.has(item))) {
    throw new Error(`${name} contains an invalid value`);
  }
  return [...new Set(value)] as T[];
};

const stringArray = (value: unknown, name: string): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) throw new Error(`${name} must contain strings`);
  return value;
};

const dateRange = (raw: Record<string, unknown>) => {
  const from = optionalString(raw.date_from, "date_from");
  const to = optionalString(raw.date_to, "date_to");
  if (from !== undefined && !isIsoDate(from)) throw new Error("date_from must be a valid YYYY-MM-DD date");
  if (to !== undefined && !isIsoDate(to)) throw new Error("date_to must be a valid YYYY-MM-DD date");
  if (from && to && from > to) throw new Error("date_from must precede date_to");
  return { from, to };
};

const pushCommonWhere = (where: string[], params: (string | number)[], raw: Record<string, unknown>) => {
  const { from, to } = dateRange(raw);
  if (from) { where.push("date >= ?"); params.push(from); }
  if (to) { where.push("date <= ?"); params.push(to); }
  const min = optionalInteger(raw.min_cents, "min_cents");
  const max = optionalInteger(raw.max_cents, "max_cents");
  if (min !== undefined) { where.push("amount_cents >= ?"); params.push(min); }
  if (max !== undefined) { where.push("amount_cents <= ?"); params.push(max); }
};

const normalized = (value: string) => value
  .normalize("NFKC")
  .toLocaleUpperCase()
  .toLocaleLowerCase()
  .replaceAll("\u0307", "");

const canonicalSubAny = (value: string): string | null => {
  for (const category of CATEGORIES) {
    const subcategory = canonicalSubcategory(category, value);
    if (subcategory) return subcategory;
  }
  return null;
};

const pushCanonical = (
  where: string[], params: (string | number)[], column: string, raw: unknown,
  canonicalize: (value: string) => string | null, name: string, negate = false,
) => {
  const values = stringArray(raw, name);
  if (!values.length) return;
  const clean = values.map(canonicalize);
  if (clean.some(value => value === null)) throw new Error(`${name} contains an unknown value`);
  where.push(`${column} ${negate ? "NOT IN" : "IN"} (${clean.map(() => "?").join(", ")})`);
  params.push(...clean as string[]);
};

const runRecordQuery = async (
  database: D1Database,
  userId: number,
  table: "expenses" | "incomes",
  argsValue: unknown,
) => {
  const args = record(argsValue, "query");
  allowOnly(args, QUERY_KEYS, "query");
  const whereRaw = record(args.where, "where");
  allowOnly(whereRaw, table === "expenses" ? EXPENSE_WHERE_KEYS : COMMON_WHERE_KEYS, "where");
  const where = ["user_id = ?"];
  const params: (string | number)[] = [userId];
  pushCommonWhere(where, params, whereRaw);
  if (table === "expenses") {
    pushCanonical(where, params, "category", whereRaw.category_in, canonicalCategory, "category_in");
    pushCanonical(where, params, "category", whereRaw.category_not_in, canonicalCategory, "category_not_in", true);
    pushCanonical(where, params, "subcategory", whereRaw.subcategory_in, canonicalSubAny, "subcategory_in");
    pushCanonical(where, params, "subcategory", whereRaw.subcategory_not_in, canonicalSubAny, "subcategory_not_in", true);
  }

  const groupSql = table === "expenses" ? EXPENSE_GROUP_SQL : COMMON_GROUP_SQL;
  const groups = enumArray<string>(args.group_by, new Set(Object.keys(groupSql)), "group_by");
  const aggregates = enumArray<Aggregate>(args.select, AGGREGATES, "select");
  if (groups.length && !aggregates.length) aggregates.push("sum");
  const rawColumns = ["id", "date", "amount_cents", "source", "note"];
  if (table === "expenses") rawColumns.push("category", "subcategory");
  const columns = aggregates.length
    ? [...groups.map(group => `${groupSql[group as keyof typeof groupSql]} AS ${group}`),
       ...aggregates.map(aggregate => `${AGG_SQL[aggregate]} AS ${aggregate}`)]
    : rawColumns;
  const order = record(args.order_by, "order_by");
  allowOnly(order, ORDER_KEYS, "order_by");
  const col = optionalString(order.col, "order_by.col");
  const dir = optionalString(order.dir, "order_by.dir");
  if (!col && dir) throw new Error("order_by.col is required");
  if (dir && dir !== "asc" && dir !== "desc") throw new Error("order_by.dir must be asc or desc");
  const selected = aggregates.length ? [...groups, ...aggregates] : rawColumns;
  if (col && !selected.includes(col)) throw new Error("order_by.col must be present in the query result");
  const limit = Math.min(MAX_LIMIT, Math.max(1, optionalInteger(args.limit, "limit") ?? DEFAULT_LIMIT));

  const text = normalized(optionalString(whereRaw.text_like, "text_like") ?? "");
  const note = normalized(optionalString(whereRaw.note_like, "note_like") ?? "");
  const source = normalized(optionalString(whereRaw.source_like, "source_like") ?? "");
  if (text || note || source) {
    // SQLite's lower() only handles ASCII. Match only the text in JS, then let SQL
    // use exactly the same ordering, limits and aggregations as other queries.
    const candidates = await database.prepare(`SELECT id, source, note FROM ${table} WHERE ${where.join(" AND ")}`)
      .bind(...params).all<{ id: number; source: string | null; note: string | null }>();
    const matches = candidates.results.filter(row => {
      const n = normalized(row.note ?? "");
      const s = normalized(row.source ?? "");
      return n.includes(note) && s.includes(source) && (n.includes(text) || s.includes(text));
    });
    where.push("id IN (SELECT value FROM json_each(?))");
    params.push(JSON.stringify(matches.map(row => row.id)));
  }

  let sql = `SELECT ${columns.join(", ")} FROM ${table} WHERE ${where.join(" AND ")}`;
  if (groups.length) sql += ` GROUP BY ${groups.join(", ")}`;
  if (col) sql += ` ORDER BY ${col} ${dir === "asc" ? "ASC" : "DESC"}`;
  else if (!aggregates.length) sql += " ORDER BY date DESC, id DESC";
  const { results } = await database.prepare(sql + " LIMIT ?").bind(...params, limit + 1).all();
  return { rows: results.slice(0, limit), truncated: results.length > limit };
};

export const runExpenseQuery = (database: D1Database, userId: number, args: unknown) =>
  runRecordQuery(database, userId, "expenses", args);

export const runIncomeQuery = (database: D1Database, userId: number, args: unknown) =>
  runRecordQuery(database, userId, "incomes", args);

export const runCashflowQuery = async (database: D1Database, userId: number, argsValue: unknown) => {
  const args = record(argsValue, "query");
  allowOnly(args, CASHFLOW_KEYS, "query");
  const { from, to } = dateRange(args);
  if (args.group_by !== undefined && args.group_by !== "month") throw new Error("group_by must be month");
  const grouped = args.group_by === "month";
  const sql = `SELECT ${grouped ? "substr(date,1,7) AS month," : ""} ${flowColumns}
    FROM ledger WHERE user_id=? AND date BETWEEN ? AND ?
    ${grouped ? "GROUP BY month ORDER BY month" : ""}`;
  const { results } = await database.prepare(sql).bind(userId, from ?? "", to ?? "9999-12-31").all<CashTotals>();
  return { rows: results.map(r => ({
    ...r, net_cents: r.income_cents - r.expense_cents, cash_change_cents: cashChange(r),
  })) };
};

export class AmbiguousName extends Clarify {
  partial: string;
  names: string[];
  constructor(partial: string, names: string[]) {
    super("Which person?");
    this.partial = partial;
    this.names = names;
  }
}

export const runDebtQuery = async (
  db: D1Database, userId: number, input: unknown, today: string, selected?: { name: string; person: string },
) => {
  const args = record(input, "query");
  allowOnly(args, new Set(["person", "date_from", "date_to"]), "query");
  const { from, to = today } = dateRange(args);
  let person = optionalString(args.person, "person")?.trim();
  if (from && !person) throw new Error("Specify a person to see history");
  if (!person) return { open: (await balances(db, userId, to)).results, events: [] };
  if (selected && personKey(person) === personKey(selected.name)) person = selected.person;
  else {
    const names = await historyNames(db, userId, person, to);
    if (names.length > 1) throw new AmbiguousName(person, names);
    if (!names.length) return { open: [], events: [] };
    person = names[0];
  }
  const [open, events] = await Promise.all([balances(db, userId, to, person), history(db, userId, person, to, from)]);
  return { open: open.results, events: events.results };
};

export const calculate = (input: unknown) => {
  const args = record(input, "calculation");
  allowOnly(args, new Set(["operation", "values"]), "calculation");
  const values = args.values;
  if (!Array.isArray(values) || !values.length || !values.every(Number.isFinite)) throw new Error("Supply numbers");
  const [a, b] = values;
  if (args.operation === "subtract" && values.length < 2) throw new Error("Supply at least two numbers");
  if (!["sum", "mean", "subtract"].includes(String(args.operation)) && values.length !== 2) throw new Error("Supply two numbers");
  let value: number;
  switch (args.operation) {
    case "sum": value = values.reduce((x, y) => x + y, 0); break;
    case "mean": value = values.reduce((x, y) => x + y, 0) / values.length; break;
    case "subtract": value = values.reduce((x, y) => x - y); break;
    case "multiply": value = a * b; break;
    case "divide": value = a / b; break;
    case "percent": value = a / b * 100; break;
    case "percent_change": value = (b - a) / Math.abs(a) * 100; break;
    default: throw new Error("Unknown operation");
  }
  if (!Number.isFinite(value)) throw new Error("Undefined result, check the denominator");
  return { value: Number(value.toFixed(2)) };
};

// Average across all baseline months, including zero-spend months and categories that disappeared.
export const compareSpending = async (db: D1Database, userId: number, input: unknown, today: string) => {
  const args = record(input, "comparison");
  allowOnly(args, new Set(["month", "prior_months", "same_day"]), "comparison");
  const month = optionalString(args.month, "month") ?? today.slice(0, 7);
  const count = optionalInteger(args.prior_months, "prior_months") ?? 3;
  if (!isIsoDate(month + "-01") || month > today.slice(0, 7) || count < 1 || count > 12) throw new Error("Check month and prior_months");
  if (args.same_day !== undefined && typeof args.same_day !== "boolean") throw new Error("same_day must be a boolean");
  const day = args.same_day && month === today.slice(0, 7) ? today.slice(8) : "31";
  const { results } = await db.prepare(`WITH groups AS (
    SELECT subcategory,
      SUM(CASE WHEN date>=?2 THEN amount_cents ELSE 0 END) AS current_cents,
      ROUND(SUM(CASE WHEN date<?2 THEN amount_cents ELSE 0 END) * 1.0 / ?3) AS average_cents
    FROM expenses WHERE user_id=?1 AND date>=?4 AND date<?5 AND date<=?6 AND substr(date,9,2)<=?7
    GROUP BY subcategory)
    SELECT *, current_cents - average_cents AS change_cents
    FROM groups ORDER BY abs(change_cents) DESC, subcategory`)
    .bind(userId, month + "-01", count, shiftMonth(month, -count) + "-01", shiftMonth(month, 1) + "-01", today, day)
    .all();
  return { rows: results };
};
