import { runDebtQuery } from "../src/query.ts";
import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.ts";
import { database } from "./database.ts";

const bot = (t: test.TestContext) => {
  const { db, sqlite } = database();
  const replies: { text: string; reply_markup?: { inline_keyboard: { text: string; callback_data: string }[][] } }[] = [];
  let transactions: unknown[] = [];
  let patch: object = {};
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    if (input.includes("huggingface.co")) {
      calls++;
      const body = JSON.parse(String(init.body));
      const result = Array.isArray(body.messages[1].content) ? { transactions } : patch;
      return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
    }
    const body = JSON.parse(String(init.body));
    if (input.endsWith("/sendMessage")) replies.push(body);
    if (input.endsWith("/editMessageText")) replies[body.message_id - 1] = body;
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
  const reply = (text: string) => deliver({ update_id: ++id, message: {
    text, from: { id: 1 }, chat: { id: 1 }, message_id: id,
    reply_to_message: { message_id: replies.length, text: replies.at(-1)!.text },
  } });
  return { send, choices, reply, sqlite, db, infer: (result: object) => { patch = result; }, calls: () => calls };
};

test("natural edits show the difference, revert once for the owner and auto-keep after expiry", async t => {
  const { send, choices, sqlite, infer, calls } = bot(t);
  const row = () => sqlite.prepare("SELECT amount_cents,source FROM incomes WHERE id=1").get()!;
  await send("/income 25 Acme");
  await send("/edit I1 amount 30");
  assert.equal(calls(), 0);
  infer({ amount: 40, source: "Studio" });
  const review = await send("/edit I1 it was 40 from Studio");
  assert.match(review, /30\.00 EUR.*40\.00 EUR/);
  assert.match(review, /Acme.*Studio/);
  const decide = choices();
  await decide("Revert", 2);
  assert.equal(row().amount_cents, 4000);
  await decide("Revert");
  assert.deepEqual({ ...row() }, { amount_cents: 3000, source: "Acme" });
  await send("/edit change I1 to 40 from Studio");
  const expired = choices();
  sqlite.exec("UPDATE pending_prompts SET expires_at='2001-01-01'");
  await expired("Revert");
  assert.deepEqual({ ...row() }, { amount_cents: 4000, source: "Studio" });
  infer({ amount: 50 });
  await send("/edit I1 make it 50");
  const stale = choices();
  await send("/edit I1 amount 60");
  await stale("Revert");
  assert.equal(row().amount_cents, 6000);
});

test("edits by reply preserve loan history, reject unsafe changes and pick missing targets", async t => {
  const { send, choices, reply, infer, sqlite } = bot(t);
  await send("/lend 40 Sam 2026-03-01");
  await send("/collect 30 Sam 2026-03-05");
  await send("/last D1");
  await choices()("Edit");
  infer({ amount: 45, date: "2026-03-02" });
  assert.match(await reply("it was 45 on March 2"), /2026-03-01.*2026-03-02/);
  await choices()("Keep");
  infer({ amount: 10 });
  assert.match(await send("/edit D1 make that ten"), /repayment/i);
  infer({ amount: 99, id: 2 });
  await send("/edit D1 change the other one");
  assert.equal(sqlite.prepare("SELECT amount_cents FROM debt_events WHERE id=1").get()!.amount_cents, 4500);
  await send("/add 12 groceries");
  infer({ category: "Eating Out", subcategory: "Cafe", note: "tea" });
  await send("/edit 12 for tea at a cafe");
  assert.match(await choices()("E1"), /Groceries.*Cafe/);
  await choices()("Revert");
  assert.equal(sqlite.prepare("SELECT subcategory FROM expenses WHERE id=1").get()!.subcategory, "Groceries");
});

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

test("recent saves expose backdated entries and loan edits preserve valid repayment history", async t => {
  const { send, choices, reply, sqlite } = bot(t);
  const post = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes("frankfurter.dev")) return post(url, init);
    const date = new URL(String(url)).searchParams.get("date");
    return Response.json([{ date, base: "USD", quote: "EUR", rate: date === "2026-02-02" ? 0.8 : 0.9 }]);
  };
  await send("/income 100 Acme");
  await send("/lend 20 Robin 2026-02-02");
  assert.match(await send("/last"), /^I1.*\nD1/);
  assert.match(await choices()("Recently saved"), /^D1.*\nI1/);
  await choices()("D1");
  await choices()("Edit");
  assert.match(await reply("USD"), /20\.00 USD/);
  assert.match(await send("/last D1"), /20\.00 USD\nCash -16\.00 EUR/);
  assert.match(await send("/last D1", 2), /not found/i);
  assert.equal(sqlite.prepare("SELECT cash_cents FROM debt_events WHERE id=1").get()!.cash_cents, -1600);
  await send("/collect 15 USD Robin 2026-02-02");
  assert.match(await send("/edit D1 amount 10"), /repayment/i);
  assert.match(await send("/edit D1 currency EUR"), /repayment/i);
  assert.match(await send("/edit D1 date 2026-02-03"), /repayment/i);
  assert.match(await send("/edit D2 date 2026-02-01"), /repayment/i);
  assert.match(await send("/edit D1 amount 30"), /Owed to you 15\.00 USD/);
  assert.equal(sqlite.prepare("SELECT COUNT(*) n FROM debt_events").get()!.n, 2);
  assert.match(await send("/edit D1 date 2026-01-02"), /Cash -27\.00 EUR\nD1 · 2026-01-02/);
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

test("one first-saved name spans currencies, dates and directions within each account", async t => {
  const { send, sqlite, db } = bot(t);
  await send("/owe 30 Robin Taylor 2026-03-01");
  const confirmation = await send("/owed 12 USD ROBIN TAYLOR 2026-01-01");
  await send("/owed 7 robin taylor 2026-02-01");
  await send("/owe 9 ROBIN TAYLOR", 2);
  const overview = await send("/debts");
  assert.equal(overview.match(/Robin Taylor/gi)?.length, 1);
  assert.match(overview, /Robin Taylor\n/);
  assert.match(overview, /You owe 30\.00 EUR/);
  assert.match(overview, /Owes you 7\.00 EUR/);
  assert.match(overview, /12\.00 USD/);
  assert.match(confirmation, /Robin Taylor/);
  assert.match(await send("/debts", 2), /ROBIN TAYLOR/);
  for (const cmd of ["/last", "/debts taylor", "/collect 2 robin"]) {
    const text = await send(cmd);
    assert.match(text, /Robin Taylor/);
    assert.doesNotMatch(text, /ROBIN TAYLOR|robin taylor/);
  }
  const { open, events } = await runDebtQuery(db, 1, { person: "Taylor" }, "2026-02-28");
  assert.equal(open.length, 2);
  assert.equal(events.length, 2);
  assert.ok([...open, ...events].every(e => e.person === "Robin Taylor"));
  sqlite.exec("DELETE FROM debt_events WHERE id=1");
  assert.match(await send("/last D2"), /Robin Taylor/);
  assert.equal(sqlite.prepare("SELECT person FROM debt_events WHERE id=2").get()!.person, "ROBIN TAYLOR");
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

test("opening debts use plain wording", async t => {
  const { send } = bot(t);
  assert.match(await send("/owe 12 Alex"), /^You owe Alex 12\.00 EUR/);
  assert.match(await send("/owed 8 Robin"), /^Owed to you by Robin 8\.00 EUR/);
  assert.doesNotMatch(await send("/debts Alex"), /already/i);
});

test("/last counts one Ours purchase and preserves the detailed history", async t => {
  const { send, sqlite, choices } = bot(t);
  sqlite.exec(`
    INSERT INTO ours_profile VALUES(1,1,'Alex');
    INSERT INTO ours_links(id,user_id,origin,applied) VALUES
      (1,1,'s:one','{"label":"Groceries","total":4000,"mine":2000,"paid":0,"settled":1}'),
      (2,1,'s:two','{"label":"Dinner","total":3000,"mine":1500,"paid":0,"settled":0}');
    INSERT INTO debt_events(user_id,date,person,person_key,action,amount_cents,currency,base_cents,telegram_update_id,telegram_item_index) VALUES
      (1,'2026-02-01','Alex (Ours)','alex (ours)','owe',2000,'EUR',0,-1,1),
      (1,'2026-02-03','Alex (Ours)','alex (ours)','repay',2000,'EUR',0,-1,2),
      (1,'2026-02-02','Alex (Ours)','alex (ours)','owe',1500,'EUR',0,-2,1);
    INSERT INTO expenses(user_id,date,amount_cents,category,subcategory,note,telegram_update_id,telegram_item_index)
      VALUES (1,'2026-02-03',2000,'Essentials','Groceries','Groceries · Ours',-1,3);
  `);
  const summary = await send("/last 2");
  assert.match(summary, /^E1 .*Groceries −20\.00 EUR · Ours · Paid by Alex · Settled\nD3 .*Dinner · Ours · You owe Alex 15\.00 EUR$/);
  assert.doesNotMatch(await choices()("Recently saved"), /D[12] |Repaid/);
  assert.match(await choices()("E1"), /Groceries −20\.00 EUR/);
  assert.match(await send("/last D2"), /Repaid Alex/);
  assert.match(await send("/debts Alex"), /You owe Alex .*\n.*Repaid Alex/);
  assert.equal(await send("/last",2),"No entries.");
});
