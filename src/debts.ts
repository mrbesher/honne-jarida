import { Clarify, currencyCode, money, parseCents } from "./money.ts";
import { rate, RateUnavailable } from "./fx.ts";
import type { Entry, User } from "./db.ts";
import { isIsoDate, localDate } from "./time.ts";

const actions = {
  lend: "Lent to", borrow: "Borrowed from", collect: "Received back from", repay: "Repaid",
  owed: "Already owed to you by", owe: "You already owe",
};
export type DebtAction = keyof typeof actions;
type Debt = {
  kind: DebtAction;
  date: string;
  amount_cents: number;
  currency: string;
  person: string;
  note: string | null;
};
export type DebtInput = Debt & { debt_currency?: string; credit_cents?: number; settled?: boolean; base_cents?: number };
export type DebtEvent = Debt & { base_cents: number; paid_currency: string | null; paid_cents: number | null };

export const isDebt = (value: string): value is DebtAction => Object.hasOwn(actions, value);
export const personKey = (name: string) => name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
export const debtLabel = (event: Debt) => `${actions[event.kind]} ${event.person}`;
export const debtHelp = "/lend 50 Alex · /collect 10 Alex\n/borrow 30 Sam · /repay 5 Sam\n/debts Alex for history";

export const debtCommand = (kind: DebtAction, args: string[], date: string, primary: string): DebtInput | null => {
  const tokens = [...args];
  const first = parseCents(tokens[0]);
  const amount = first ?? parseCents(tokens.at(-1) ?? "");
  if (!amount) return null;
  if (first) tokens.shift();
  else tokens.pop();
  const code = tokens.length > 1 && currencyCode(tokens[0]);
  if (code) tokens.shift();
  const name = tokens.join(" ");
  if (!name || name.length > 80 || /\d{4}-\d{2}-\d{2}/.test(name)) return null;
  return { kind, date, person: name, currency: code || primary, amount_cents: amount, note: null };
};

type Balance = { person: string; currency: string; owed_to_me_cents: number; i_owe_cents: number };
type History = {
  paid_cents: number | null; paid_currency: string | null;
  date: string; id: number; action: DebtAction; person: string; amount_cents: number; currency: string;
  direction: "owed_to_me" | "i_owe"; remaining_cents: number; cash_cents: number; note: string | null;
};

export const balances = (db: D1Database, userId: number, through: string, person?: string) =>
  db.prepare(`SELECT MIN(person) AS person, currency,
    SUM(CASE WHEN direction='owed_to_me' THEN change_cents ELSE 0 END) AS owed_to_me_cents,
    SUM(CASE WHEN direction='i_owe' THEN change_cents ELSE 0 END) AS i_owe_cents
    FROM debt_events WHERE user_id=? AND date<=? ${person ? "AND person_key=?" : ""}
    GROUP BY person_key, currency HAVING owed_to_me_cents>0 OR i_owe_cents>0
    ORDER BY person_key, currency`).bind(userId, through, ...(person ? [personKey(person)] : [])).all<Balance>();

export const history = (db: D1Database, userId: number, person: string, through: string, from = "") =>
  db.prepare(`SELECT date, id, action, person, amount_cents, currency, paid_cents, paid_currency, direction, remaining_cents, cash_cents, note
    FROM debt_history WHERE user_id=? AND person_key=? AND date BETWEEN ? AND ?
    ORDER BY date, id`).bind(userId, personKey(person), from, through).all<History>();

// Pad both sides so a name can match whole words, never a prefix.
const nameFilter = "instr(' ' || person_key || ' ', ?) > 0";
const padded = (name: string) => ` ${personKey(name)} `;

export const historyNames = async (db: D1Database, userId: number, name: string, through: string) => {
  const { results } = await db.prepare(`SELECT MIN(person) AS person FROM debt_events
    WHERE user_id=? AND date<=? AND ${nameFilter} GROUP BY person_key ORDER BY person_key`)
    .bind(userId, through, padded(name)).all<{ person: string }>();
  return results.map(r => r.person);
};

type Account = { person: string; amounts: Map<string, number> };

export const paymentAccounts = async (
  db: D1Database, userId: number, name: string, date: string, collecting: boolean, prior: DebtEvent[],
) => {
  const { results } = await db.prepare(`SELECT MIN(person) AS person, currency, SUM(change_cents) AS remaining
    FROM debt_events WHERE user_id=? AND date<=? AND direction=? AND ${nameFilter}
    GROUP BY person_key, currency HAVING remaining>0 ORDER BY person_key, currency`)
    .bind(userId, date, collecting ? "owed_to_me" : "i_owe", padded(name))
    .all<{ person: string; currency: string; remaining: number }>();
  const accounts = new Map<string, Account>();
  const add = (person: string, currency: string, delta: number) => {
    const key = personKey(person);
    const account = accounts.get(key) ?? { person, amounts: new Map<string, number>() };
    const amount = (account.amounts.get(currency) ?? 0) + delta;
    if (amount > 0) account.amounts.set(currency, amount);
    else account.amounts.delete(currency);
    if (account.amounts.size) accounts.set(key, account);
    else accounts.delete(key);
  };
  for (const r of results) add(r.person, r.currency, r.remaining);
  // Include earlier entries in this message before committing the batch.
  for (const event of prior) {
    if (event.date > date || !padded(event.person).includes(padded(name))) continue;
    if (collecting !== ["lend", "owed", "collect"].includes(event.kind)) continue;
    const repaid = event.kind === "collect" || event.kind === "repay";
    add(event.person, event.currency, repaid ? -event.amount_cents : event.amount_cents);
  }
  return accounts;
};

// Principal stays in the agreed currency. Cash is converted once, on the transfer date.
export const resolveDebt = async (
  user: User, input: DebtInput, today: string, account?: Account,
): Promise<DebtEvent> => {
  const { kind, date, amount_cents: paid, currency: tender } = input;
  const person = input.person;
  const payment = kind === "collect" || kind === "repay";
  const opening = kind === "owed" || kind === "owe";
  let currency = input.debt_currency ?? tender;
  let amount = input.credit_cents ?? paid;
  // Split receipts and payments reclassified from income already have a verified conversion.
  let base = opening ? 0 : input.base_cents;
  if (payment) {
    if (!account) throw new Clarify(`No outstanding ${kind === "collect" ? "loan to" : "loan from"} ${person} on ${date}. Check /debts.`);
    const open = [...account.amounts.keys()];
    if (!input.debt_currency && !open.includes(tender) && open.length === 1) currency = open[0];
    const remaining = account.amounts.get(currency);
    if (!remaining) throw new Clarify(`Specify the debt currency for ${person} (${open.join(", ")}).`);
    if (input.settled) {
      if (input.credit_cents && input.credit_cents !== remaining) throw new Clarify("The agreed credit differs from the outstanding amount.");
      amount = remaining;
    } else if (!input.credit_cents && tender !== currency) {
      amount = currency === user.currency && base !== undefined
        ? base : Math.round(paid * await rate(tender, date, currency, today));
      if (currency === user.currency) base = amount;
    }
    if (amount > remaining) throw new Clarify(`Payment exceeds the outstanding ${money(remaining, currency)} for ${person}. Check /debts.`);
  }
  if (!payment && !input.credit_cents && currency !== tender) {
    throw new Clarify(`How much was agreed in ${currency}?`);
  }
  base ??= Math.round(paid * await rate(tender, date, user.currency, today));
  if (!Number.isSafeInteger(amount) || !amount || !Number.isSafeInteger(base)) throw new Clarify("Check the amount and currency.");
  return {
    kind, person, date, currency, amount_cents: amount, base_cents: base, note: input.note,
    paid_cents: opening ? null : paid, paid_currency: opening ? null : tender,
  };
};

type Transfer = Pick<DebtEvent, "paid_currency" | "paid_cents" | "amount_cents" | "currency">;
export const separateCredit = (r: Transfer) =>
  r.paid_cents !== null && (r.paid_currency !== r.currency || r.paid_cents !== r.amount_cents);

export const transferText = (r: Transfer) =>
  separateCredit(r) ? `Transferred ${money(r.paid_cents!, r.paid_currency!)}` : "";

export const editDebt = async (
  db: D1Database, user: User, entry: Extract<Entry, { person: string }>, args: string[],
) => {
  if (separateCredit(entry)) throw new Clarify("This transfer has a separate credit. Delete and re-enter it via /last.");
  const today = localDate(user.timezone!);
  const field = ["date", "amount", "currency"].includes(args[0]) ? args[0] : null;
  const [value = "", unit, extra] = field ? args.slice(1) : args;
  let { date, currency, amount_cents: cents } = entry;
  if (field === "date" || (!field && isIsoDate(value))) {
    if (unit || !isIsoDate(value) || value > today) throw new Clarify("Enter a date through today as YYYY-MM-DD.");
    date = value;
  } else {
    const amount = parseCents(value);
    const code = currencyCode(amount ? unit ?? "" : value);
    if (extra || (!amount && !code) || (unit && (!amount || !code)) ||
        (field === "amount" && !amount) || (field === "currency" && amount)) {
      throw new Clarify("Use an amount, currency code or both, e.g. 20 USD.");
    }
    cents = amount ?? cents;
    currency = code ?? currency;
  }
  const repayment = entry.kind === "collect" || entry.kind === "repay";
  if (repayment && currency !== entry.currency) {
    throw new Clarify("To change a repayment currency, delete and re-enter it with the agreed credit.");
  }
  const opening = entry.paid_cents === null;
  const base = opening ? 0 : Math.round(cents * await rate(currency, date, user.currency, today));
  if (!Number.isSafeInteger(base)) throw new Clarify("Check the amount and currency.");

  // Replay the affected timeline atomically. Changing currency can only move a
  // positive principal, so only the old currency could become overpaid.
  const change = currency !== entry.currency ? 0 : repayment ? -cents : cents;
  const result = await db.prepare(`UPDATE debt_events AS d
    SET date=?, amount_cents=?, currency=?, paid_cents=?, paid_currency=?, base_cents=?
    WHERE d.id=? AND d.user_id=? AND d.date=? AND d.amount_cents=? AND d.currency=?
      AND NOT EXISTS (SELECT 1 FROM (
        SELECT SUM(CASE WHEN e.id=d.id THEN ? ELSE e.change_cents END)
          OVER (ORDER BY CASE WHEN e.id=d.id THEN ? ELSE e.date END, e.id) AS remaining
        FROM debt_events e WHERE e.user_id=d.user_id AND e.person_key=d.person_key
          AND e.direction=d.direction AND e.currency=d.currency
      ) WHERE remaining<0)`)
    .bind(date, cents, currency, opening ? null : cents, opening ? null : currency, base,
      entry.id, user.id, entry.date, entry.amount_cents, entry.currency, change, date).run();
  if (!result.meta.changes) throw new Clarify("Check the entry and its repayments in /debts. Nothing changed.");
};

const balanceText = (owed: number, owe: number, currency: string) => [
  owed ? `Owed to you  ${money(owed, currency)}` : "",
  owe ? `You owe  ${money(owe, currency)}` : "",
].filter(Boolean).join("\n");

export const debtSummary = async (db: D1Database, user: Pick<User, "id" | "currency">, date: string, today: string) => {
  const { results } = await balances(db, user.id, date);
  const currencies = [...new Set(results.map(r => r.currency))];
  const lines = await Promise.all(currencies.map(async currency => {
    const entries = results.filter(r => r.currency === currency);
    const owed = entries.reduce((sum, r) => sum + r.owed_to_me_cents, 0);
    const owe = entries.reduce((sum, r) => sum + r.i_owe_cents, 0);
    if (currency === user.currency) return balanceText(owed, owe, currency);
    try {
      const fx = await rate(currency, date, user.currency, today);
      const value = (n: number) => `${money(n, currency)} ≈ ${money(Math.round(n * fx), user.currency)}`;
      return [owed ? `Owed to you  ${value(owed)}` : "", owe ? `You owe  ${value(owe)}` : ""].filter(Boolean).join("\n");
    } catch (error) {
      if (!(error instanceof RateUnavailable)) throw error;
      return balanceText(owed, owe, currency);
    }
  }));
  return lines.join("\n");
};

export const debtView = async (db: D1Database, user: User, today: string, person: string) => {
  if (!person) {
    const { results } = await balances(db, user.id, today);
    if (!results.length) return "No open debts.\n" + debtHelp;
    const lines = results.map(row => {
      const amounts = balanceText(row.owed_to_me_cents, row.i_owe_cents, row.currency);
      return `${row.person} · ${amounts.replace("\n", " · ")}`;
    });
    return [...lines, "", "/debts name for history"].join("\n");
  }
  const { results } = await history(db, user.id, person, today);
  if (!results.length) return `No debt history for ${person}.`;
  return results.map(r => {
    const who = r.direction === "owed_to_me" ? "owed to you" : "you owe";
    const left = r.remaining_cents ? `${who} ${money(r.remaining_cents, r.currency)}` : "settled";
    const line = `${r.date} · ${actions[r.action]} ${r.person} ${money(r.amount_cents, r.currency)} → ${left}`;
    return [line, transferText(r), r.note].filter(Boolean).join(" · ");
  }).join("\n");
};
