import * as db from "./db.ts";
import * as tg from "./telegram.ts";
import { balances, debtLabel, editDebt, paymentAccounts, personKey, resolveDebt, separateCredit, transferText, type DebtEvent } from "./debts.ts";
import { Clarify, currencyCode, money, parseCents, signedMoney } from "./money.ts";
import { rate } from "./fx.ts";
import type { Extracted, Income } from "./extract.ts";
import { CATEGORIES, TAXONOMY, canonicalCategory, canonicalSubcategory, type Category } from "./taxonomy.ts";
import { isIsoDate } from "./time.ts";

type Bot = { DB: D1Database; TG_TOKEN: string };
type Button = { text: string; callback_data: string };
const button = (text: string, callback_data: string) => ({ text, callback_data });
const keyboard = (buttons: Button[], width: number) => ({
  inline_keyboard: Array.from({ length: Math.ceil(buttons.length / width) }, (_, i) =>
    buttons.slice(i * width, (i + 1) * width)),
});

const categoryKeyboard = (id: number) =>
  keyboard(CATEGORIES.map(c => button(c, `setcat:${id}:${c}`)), 2);

const subcategoryKeyboard = (id: number, cat: Category) =>
  keyboard(TAXONOMY[cat].map((s, i) => button(s, `setsub:${id}:${cat}:${i}`)), 1);

const code = (e: db.Entry) => (e.kind === "expense" ? "E" : e.kind === "income" ? "I" : "D") + e.id;
const parseCode = (value: string) => {
  const match = /^#?([EID]?)([1-9]\d*)$/i.exec(value);
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Clarify("Use the ID shown in /last.");
  const letter = match[1].toUpperCase();
  const table: db.Table = letter === "I" ? "incomes" : letter === "D" ? "debt_events" : "expenses";
  return { table, id: Number(match[2]) };
};

const describe = (e: db.Entry, ccy: string, brief = false) => {
  const label = e.kind === "income" ? `Income +${money(e.amount_cents, ccy)}`
    : e.kind === "expense" ? `${e.subcategory} −${money(e.amount_cents, ccy)}`
    : `${debtLabel(e)} ${money(e.amount_cents, e.currency)}`;
  const source = e.kind === "income" || e.kind === "expense" ? e.source : transferText(e);
  const details = [source, e.note].filter(Boolean).join(" · ");
  if (brief) return [code(e), e.date, label, details.slice(0, 40),
    e.duplicate_id ? "Possible duplicate" : ""].filter(Boolean).join(" · ");
  const cash = e.kind !== "income" && e.kind !== "expense" && e.paid_currency && e.paid_currency !== ccy
    ? `Cash ${signedMoney(e.debt_cash_cents, ccy)}` : "";
  return [label, details, cash, `${code(e)} · ${e.date}`].filter(Boolean).join("\n");
};

const entryKeyboard = (e: db.Entry, duplicate = false) => {
  const controls = [button(duplicate ? "Keep both" : "Done", `ok:${e.id}`)];
  if (e.kind === "expense" || e.kind === "income" || !separateCredit(e)) controls.push(button("Edit", `edit:${code(e)}`));
  if (e.kind === "expense") controls.push(button("Category", `cat:${e.id}`));
  controls.push(button(duplicate ? "Delete new" : "Delete", `delete:${code(e)}`));
  return keyboard(controls, 4);
};

const prompt = async (env: Bot, chat: number, text: string, markup: object) => {
  const reply = await tg.sendMessage(env.TG_TOKEN, chat, text, markup);
  await db.trackPrompt(env.DB, chat, reply.message_id);
};

const entryList = (rows: db.Entry[], currency: string, order?: "date" | "saved") => {
  const text = rows.map(r => describe(r, currency, true)).join("\n");
  const markup = keyboard(rows.map(r => button(code(r), `open:${code(r)}`)), 5);
  if (order) {
    markup.inline_keyboard.push([order === "date"
      ? button("Recently saved", `saved:${rows.length}`)
      : button("By transaction date", `date:${rows.length}`)]);
  }
  return { text, markup };
};

export const showLast = async (env: Bot, user: db.User, chat: number, input: string) => {
  if (/^#?[EID]/i.test(input)) {
    const { table, id } = parseCode(input);
    const entry = await db.entry(env.DB, user.id, id, table);
    if (!entry) throw new Clarify("Entry not found. Check /last.");
    return showEntries(env, user, chat, [entry]);
  }
  const limit = Number(input || 10);
  if (!Number.isInteger(limit) || limit < 1 || limit > 30) throw new Clarify("Try /last, /last 20 or /last D1.");
  const { results } = await db.recent(env.DB, user.id, limit);
  if (!results.length) return tg.sendMessage(env.TG_TOKEN, chat, "No entries.");
  const { text, markup } = entryList(results, user.currency, "date");
  return prompt(env, chat, text, markup);
};

export const showEntries = async (env: Bot, user: db.User, chat: number, rows: db.Entry[]) => {
  if (!rows.length) return tg.sendMessage(env.TG_TOKEN, chat, "No entries.");
  if (rows.length > 1) {
    const { text, markup } = entryList(rows, user.currency);
    return prompt(env, chat, text, markup);
  }
  const [e] = rows;
  let text = describe(e, user.currency);
  if (e.kind !== "income" && e.kind !== "expense") {
    const { results } = await balances(env.DB, user.id, "9999-12-31", e.person);
    const balance = results.find(r => r.currency === e.currency);
    const owed = e.kind === "lend" || e.kind === "collect" || e.kind === "owed";
    const left = (owed ? balance?.owed_to_me_cents : balance?.i_owe_cents) ?? 0;
    text += left ? `\n${owed ? "Owed to you" : "You owe"} ${money(left, e.currency)}` : "\nDebt settled";
  }
  if (e.duplicate_id) text += `\nPossible duplicate of ${code(e)[0]}${e.duplicate_id}`;
  return prompt(env, chat, text, entryKeyboard(e, !!e.duplicate_id));
};

type Choice = { names: string[] } & (
  | { type: "entry"; items: Extracted[]; index: number }
  | { type: "history" }
  | { type: "question"; question: string; name: string }
);

export const offerChoice = async (env: Bot, user: db.User, chat: number, update: number, choice: Choice) => {
  const item = choice.type === "entry" ? choice.items[choice.index] : undefined;
  const income = item?.kind === "income";
  let text = "Which person?";
  if (income) {
    const paid = item.original ?? { amount_cents: item.amount_cents, currency: user.currency };
    text = `${money(paid.amount_cents, paid.currency)} from ${item.source} · Repayment or income?`;
  } else if (item && "person" in item) {
    text = `Which person for ${money(item.amount_cents, item.currency)}?`;
  }
  const buttons = choice.names.map((name, i) => button(income ? `Repayment · ${name}` : name, `pick:${i}`));
  if (income) buttons.push(button("Income", "pick:income"));
  buttons.push(button("Cancel", "pick:cancel"));
  const reply = await tg.sendMessage(env.TG_TOKEN, chat, text, keyboard(buttons, 1));
  try {
    await db.trackChoice(env.DB, chat, reply.message_id, user.id, update, choice);
  } catch (error) {
    await tg.deleteMessage(env.TG_TOKEN, chat, reply.message_id);
    if (!String(error).includes("UNIQUE constraint failed: pending_choices.update_id")) throw error;
  }
};

export const choose = async (env: Bot, user: db.User, chat: number, message: number, key: string, today: string) => {
  const pending = await db.takeChoice(env.DB, chat, message, user.id);
  if (!pending) throw new Clarify("This choice is no longer available.");
  await Promise.allSettled([db.dropPrompt(env.DB, chat, message), tg.deleteMessage(env.TG_TOKEN, chat, message)]);
  if (key === "cancel") return;
  const choice: Choice = JSON.parse(pending.payload);
  const person = choice.names[Number(key)];
  if (key === "income" && choice.type === "entry" && choice.items[choice.index].kind === "income") {
    return save(env, user, chat, pending.update_id, choice.items, today, choice.index + 1);
  }
  if (!person) throw new Clarify("Invalid selection.");
  if (choice.type !== "entry") {
    return { ...choice, person };
  }
  const { items, index } = choice;
  const item = items[index];
  if (item.kind === "income") {
    const paid = item.original ?? { amount_cents: item.amount_cents, currency: user.currency, note: item.note };
    items[index] = { kind: "collect", date: item.date, person, base_cents: item.amount_cents, ...paid };
  } else if (item.kind === "collect" || item.kind === "repay") {
    item.person = person;
  }
  await save(env, user, chat, pending.update_id, items, today, index + 1);
};

export const save = async (
  env: Bot, user: db.User, chat: number, updateId: number, items: Extracted[], today: string, resolved = 0,
) => {
  const entries: db.NewEntry[] = [];
  const prior: DebtEvent[] = [];
  for (const [index, item] of items.entries()) {
    const payment = item.kind === "collect" || item.kind === "repay";
    const name = payment ? item.person : item.kind === "income" && index >= resolved ? item.source : null;
    let account;
    if (name) {
      const accounts = await paymentAccounts(env.DB, user.id, name, item.date, item.kind !== "repay", prior);
      if (index >= resolved && accounts.size > 0 && (accounts.size > 1 || item.kind === "income")) {
        const names = [...accounts.values()].map(a => a.person);
        return offerChoice(env, user, chat, updateId, { type: "entry", names, items, index });
      }
      // Recheck the selected account even if its balance changed while the prompt was open.
      account = index < resolved ? accounts.get(personKey(name)) : accounts.values().next().value;
      if (payment && account) item.person = account.person;
    }
    if (item.kind === "income" || item.kind === "expense") entries.push(item);
    else {
      const event = await resolveDebt(user, item, today, account);
      prior.push(event);
      entries.push(event);
    }
  }
  return storeEntries(env, user, chat, updateId, entries);
};

export const storeEntries = async (env: Bot, user: db.User, chat: number, updateId: number, entries: db.NewEntry[]) => {
  if (!entries.length) throw new Clarify("No clear entry. Try “12.50 groceries” or /income 50 Alex.");
  const rows = await db.saveEntries(env.DB, user.id, updateId, entries);
  if (rows) {
    await showEntries(env, user, chat, rows);
    await db.completeReceiptJob(env.DB, updateId);
  }
};

export const edit = async (env: Bot, user: db.User, chat: number, args: string[]) => {
  const [key, field, ...rest] = args;
  const { table, id } = parseCode(key);
  const entry = await db.entry(env.DB, user.id, id, table);
  if (!entry) throw new Clarify("Entry not found. Check /last.");
  if (table === "debt_events") {
    if (entry.kind === "expense" || entry.kind === "income") return;
    await editDebt(env.DB, user, entry, args.slice(1));
    const updated = await db.entry(env.DB, user.id, id, table);
    if (updated) await showEntries(env, user, chat, [updated]);
    return;
  }
  if (entry.kind === "expense") {
    if (field === "category") return prompt(env, chat, `Category for ${code(entry)}`, categoryKeyboard(id));
    if (field === "subcategory") return prompt(env, chat, `Subcategory for ${code(entry)}`, subcategoryKeyboard(id, entry.category));
  }
  const value = rest.join(" ");
  const amount = field === "amount" ? parseCents(value) : null;
  if (amount) await db.update(env.DB, user.id, id, "amount_cents", amount, table);
  else if (field === "date" && isIsoDate(value)) await db.update(env.DB, user.id, id, field, value, table);
  else if (field === "source" || field === "note") await db.update(env.DB, user.id, id, field, value || null, table);
  else throw new Clarify(`Try /edit ${key} amount 12.50 or change date, source or note.`);
  const updated = await db.entry(env.DB, user.id, id, table);
  if (updated) await showEntries(env, user, chat, [updated]);
};

export const entryAction = async (env: Bot, user: db.User, chat: number, messageId: number, data: string) => {
  const [action, key, category, sub] = data.split(":");
  const render = (text: string, markup: object) => tg.editMessageText(env.TG_TOKEN, chat, messageId, text, markup);
  if (action === "date" || action === "saved") {
    const limit = Number(key);
    if (!Number.isInteger(limit) || limit < 1 || limit > 30) return;
    const { results } = await db.recent(env.DB, user.id, limit, action);
    if (!results.length) throw new Clarify("No entries.");
    const { text, markup } = entryList(results, user.currency, action);
    return render(text, markup);
  }
  const { table, id } = parseCode(key);
  if (action === "ok" || action === "delete") {
    if (action === "delete") await db.remove(env.DB, user.id, id, table);
    await db.dropPrompt(env.DB, chat, messageId);
    await tg.deleteMessage(env.TG_TOKEN, chat, messageId);
    return;
  }
  const entry = await db.entry(env.DB, user.id, id, table);
  if (!entry) throw new Clarify("Entry no longer exists.");
  if (action === "open") return render(describe(entry, user.currency), entryKeyboard(entry));
  if (action === "edit") {
    if (entry.kind !== "income" && entry.kind !== "expense") {
      const help = entry.kind === "collect" || entry.kind === "repay" ? "Reply with an amount or date (YYYY-MM-DD)."
        : "Reply with an amount, currency code, both (20 USD), or date (YYYY-MM-DD).";
      return prompt(env, chat, `Edit ${code(entry)}\n${debtLabel(entry)} · ${money(entry.amount_cents, entry.currency)}\n${help}`, { force_reply: true });
    }
    return prompt(env, chat, `Edit ${code(entry)}\nReply with an amount or “source Acme”, “date 2026-03-01”, “note lunch”.`, { force_reply: true });
  }
  if (entry.kind !== "expense") return;
  if (action === "cat") return render(`Category for ${code(entry)}`, categoryKeyboard(id));
  const cat = canonicalCategory(category);
  if (!cat) return;
  if (action === "setcat") return render(`${code(entry)} · ${cat}`, subcategoryKeyboard(id, cat));
  const selected = TAXONOMY[cat][Number(sub)];
  if (action === "setsub" && selected) {
    await db.setCategoryAndSub(env.DB, user.id, id, cat, selected);
    return render(describe({ ...entry, category: cat, subcategory: selected }, user.currency), entryKeyboard(entry));
  }
};

export const manualExpense = (args: string[], date: string) => {
  const amount = parseCents(args[0]);
  if (!amount) return null;
  const input = args.slice(1).join(" ").replaceAll("_", " ");
  for (const cat of CATEGORIES) {
    const prefix = input.slice(0, cat.length);
    const rest = canonicalCategory(prefix) === cat ? input.slice(cat.length).trim() : input;
    for (const sub of TAXONOMY[cat]) {
      if (rest.length > sub.length && rest[sub.length] !== " ") continue;
      if (!canonicalSubcategory(cat, rest.slice(0, sub.length))) continue;
      return { kind: "expense" as const, date, amount_cents: amount, category: cat, subcategory: sub,
        source: null, note: rest.slice(sub.length).trim() || null };
    }
  }
  return null;
};

export const manualIncome = async (args: string[], date: string, primary: string): Promise<Income | null> => {
  const [value, ...details] = args;
  const amount = parseCents(value);
  if (!amount) return null;
  const code = currencyCode(details[0] ?? "");
  if (code) details.shift();
  const currency = code ?? primary;
  const description = details.join(" ");
  const [payer, ...rest] = details[0]?.includes("_") && !description.includes("|")
    ? details : description.split("|");
  const source = payer?.trim().replaceAll("_", " ") || null;
  const note = [rest.join(" ").trim(), currency === primary ? "" : money(amount, currency)].filter(Boolean).join(" · ");
  const cents = Math.round(amount * await rate(currency, date, primary, date));
  if (cents <= 0 || !Number.isSafeInteger(cents)) throw new Clarify("Check the amount and currency.");
  return { kind: "income", date, amount_cents: cents, source, note: note || null };
};
