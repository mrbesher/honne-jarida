import { runDebtQuery } from "../src/query.ts";
import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.ts";
import { database } from "./database.ts";

const bot = (t: test.TestContext) => {
  const { db, sqlite } = database();
  const replies: { text: string; reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } }[] = [];
  let transactions: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    if (input.includes("huggingface.co")) {
      return Response.json({ choices: [{ message: { content: JSON.stringify({ transactions }) } }] });
    }
    if (input.endsWith("/sendMessage")) replies.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true, result: { message_id: replies.length } });
  });
  let id = 0;
  const deliver = async (update: object) => {
    const pending: Promise<unknown>[] = [];
    await worker.fetch(new Request("https://bot.test", {
      method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "secret" },
      body: JSON.stringify(update),
    }), { DB: db, TG_SECRET: "secret" } as never, {
      waitUntil: (p: Promise<unknown>) => pending.push(p),
    } as never);
    await Promise.all(pending);
    return replies.at(-1)?.text ?? "";
  };
  const send = (text: string, user = 1, items: unknown[] = [], update_id = ++id) => {
    transactions = items;
    return deliver({ update_id, message: { text, from: { id: user }, chat: { id: user }, message_id: update_id } });
  };
  const choices = () => {
    const message = { chat: { id: 1 }, message_id: replies.length };
    const buttons = replies.at(-1)!.reply_markup!.inline_keyboard.flat();
    return (label: string, user = 1) => {
      const match = buttons.find(b => b.text.includes(label));
      assert.ok(match, "Missing choice " + label);
      return deliver({ update_id: ++id, callback_query: { message, id: "cb", from: { id: user }, data: match.callback_data } });
    };
  };
  return { send, choices, sqlite, db };
};

test("keeps both debt directions separate, settles in parts and guards the entire timeline", async t => {
  const { send, sqlite } = bot(t);
  await send("/lend 20 Alex");
  await send("/borrow 8 Alex");
  await send("/collect 6 alex");
  await send("/repay 2 Alex");
  await send("/lend 100 Alex", 2);
  assert.match(await send("/cash"), /Balance: -8\.00 EUR/);
  const history = await send("/debts Alex");
  assert.match(history, /20\.00.*\n.*8\.00.*\n.*14\.00.*\n.*6\.00/s);
  assert.doesNotMatch(history, /100\.00/);
  assert.match(await send("/collect 14.01 Alex"), /exceeds|too much|outstanding/i);
  assert.match(await send("Alex paid back 1 last year", 1, [
    { kind: "collect", person: "Alex", amount: 1, currency: "EUR", date: "2020-01-01" },
  ]), /exceeds|outstanding/i);
  assert.match(await send("/collect 14 Alex"), /settled/i);
  await send("/repay Alex 6");
  assert.match(await send("/debts"), /no open debts/i);
  assert.match(await send("/cash"), /Balance: 0\.00 EUR/);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM expenses").get()!.n, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM incomes").get()!.n, 0);
});

test("a mixed receipt is atomic and undo uses insertion order even when backdated", async t => {
  const { send, sqlite } = bot(t);
  await send("/income 100 Salary");
  const shared = { currency: "EUR", date: "2020-01-01" };
  const food = { ...shared, kind: "expense", amount: 12, category: "Essentials", subcategory: "Groceries" };
  await send("food and repayment", 1, [food, { ...shared, kind: "collect", person: "Sam", amount: 8 }]);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM expenses").get()!.n, 0);
  await send("old purchase", 1, [food]);
  await send("/undo");
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM expenses").get()!.n, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM incomes").get()!.n, 1);
});

test("foreign principal closes independently of cash rates, including negotiated and final credits", async t => {
  const { send, sqlite } = bot(t);
  const post = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes("frankfurter.dev")) return post(url, init);
    const params = new URL(String(url)).searchParams;
    return Response.json([{ date: params.get("date"), base: params.get("base"), quote: params.get("quotes"),
      rate: params.get("base") === "USD" ? 0.9 : 1.25 }]);
  };
  await send("/lend 100 USD Alex 2026-03-01");
  await send("/collect 20 Alex 2026-03-02");
  const payment = { kind: "collect", person: "Alex", amount: 40, currency: "EUR", debt_currency: "USD" };
  await send("agreed credit", 1, [{ ...payment, date: "2026-03-03", credit: 45 }]);
  await send("final payment", 1, [{ ...payment, date: "2026-03-04", amount: 26, settled: true }]);
  const events = sqlite.prepare("SELECT remaining_cents,cash_cents FROM debt_history ORDER BY id").all();
  assert.deepEqual(events.map(r => [r.remaining_cents, r.cash_cents]), [[10000, -9000], [7500, 2000], [3000, 4000], [0, 2600]]);
  assert.match(await send("/cash 2026-03"), /Balance through 2026-03: -4\.00 EUR/);
  assert.throws(() => sqlite.exec("DELETE FROM debt_events WHERE id=1"), /debt_overpayment/);
});

test("a loan and its first repayment can be entered together, but a second currency is never guessed", async t => {
  const { send } = bot(t);
  const loan = { person: "Sam", date: "2026-02-01", amount: 50, currency: "EUR" };
  await send("Sam paid back part of my loan", 1, [
    { ...loan, kind: "lend" }, { ...loan, kind: "collect", date: "2026-02-02", amount: 15 },
  ]);
  assert.match(await send("/debts"), /35\.00 EUR/);
  await send("/owed 20 USD Sam");
  assert.match(await send("/collect 5 GBP Sam"), /specify the debt currency/i);
});

test("whole names or unique words resolve by user, date and direction, including settled history", async t => {
  const { send, db } = bot(t);
  await send("/lend 40 Robin Taylor 2026-03-01");
  await send("/borrow 8 Kim Taylor 2026-03-01");
  await send("/lend 12 Robin Lane 2026-03-01", 2);
  assert.match(await send("/collect 5 rob"), /no outstanding/i);
  assert.match(await send("/collect 10 ROBIN"), /Robin Taylor/);
  assert.match(await send("/repay 5 Taylor"), /Kim Taylor/);
  assert.match(await send("/collect 30 Taylor"), /settled/i);
  assert.match(await send("/debts robin"), /Robin Taylor.*settled/s);
  const result = await runDebtQuery(db, 1, { person: "robin" }, "2099-01-01");
  assert.equal(result.events.length, 3);
  assert.equal(result.open.length, 0);
});

test("ambiguous names wait for one authorized choice and keep a mixed entry atomic", async t => {
  const { send, choices, sqlite } = bot(t);
  await send("/owed 30 Robin Taylor");
  await send("/owed 45 Kim Taylor");
  const count = () => sqlite.prepare("SELECT COUNT(*) n FROM ledger").get()!.n;
  assert.match(await send("payment and lunch", 1, [
    { kind: "expense", amount: 4, currency: "EUR", category: "Essentials", subcategory: "Groceries" },
    { kind: "they_repaid_me", person: "Taylor", amount: 9, currency: "EUR" },
  ]), /which/i);
  const choose = choices();
  await choose("Kim Taylor", 2);
  assert.equal(count(), 2);
  await choose("Robin Taylor");
  await choose("Kim Taylor");
  assert.equal(count(), 4);
  assert.match(await send("/debts Taylor"), /which/i);
  const history = await choices()("Robin Taylor");
  assert.match(history, /21\.00 EUR/);
  assert.doesNotMatch(history, /Kim/);
  await send("/collect 1 Taylor");
  await choices()("Cancel");
  assert.equal(count(), 4);
  await send("/collect 1 Taylor");
  sqlite.exec("UPDATE pending_prompts SET expires_at='2001-01-01'");
  await choices()("Kim Taylor");
  assert.equal(count(), 4);
});

test("an unclear payment offers repayment or income, preserving the original tender", async t => {
  const { send, choices, sqlite } = bot(t);
  const post = globalThis.fetch;
  let quotes = 0;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes("frankfurter.dev")) return post(url, init);
    quotes++;
    return Response.json([{ date: "2026-03-02", base: "USD", quote: "EUR", rate: 0.9 }]);
  };
  await send("/owed 20 USD Robin Taylor 2026-03-01");
  const incoming = [{ kind: "income", source: "Taylor", amount: 7, currency: "USD", date: "2026-03-02" }];
  assert.match(await send("Taylor paid me $7", 1, incoming), /repayment/i);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM incomes").get()!.n, 0);
  await choices()("Robin Taylor");
  assert.equal(quotes, 1);
  const row = sqlite.prepare("SELECT * FROM debt_history WHERE action='collect'").get()!;
  assert.deepEqual([row.paid_currency, row.paid_cents, row.remaining_cents], ["USD", 700, 1300]);
  await send("Taylor paid me $7", 1, incoming);
  await choices()("Income");
  assert.match(await send("/income 9 Taylor"), /Income/);
  assert.equal(sqlite.prepare("SELECT SUM(amount_cents) n FROM incomes").get()!.n, 1530);
});
