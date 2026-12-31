import { test } from "node:test";
import assert from "node:assert/strict";
import { database } from "./database.ts";
import { sync, type Charge } from "../src/ours.ts";
import { cashTotals, cashChange, undo, getUser } from "../src/db.ts";
import { balances, paymentAccounts } from "../src/debts.ts";

test("Ours sync keeps cash, repayments, categories and approval separate", async () => {
  const { db, sqlite } = database();
  sqlite.exec("INSERT INTO ours_profile VALUES(1,1,'Alex')");
  let rows: Charge[] = [
    {
      key: "b:one",
      label: "Electricity",
      total: 8000,
      paid: 8000,
      mine: 3000,
      actor: 1,
      purchased: Date.UTC(2026, 1, 1),
      settled: 0,
    },
  ];
  const env = { DB: db, TG_TOKEN: "test", OURS: { snapshot: async () => rows, createPayment: async () => false } };
  const user = (await getUser(db, 1))!;
  const original = globalThis.fetch;
  let notices = 0;
  globalThis.fetch = async () => Response.json({ ok: true, result: { message_id: ++notices } });
  async function check(cash: number, expense: number, lent = 0, owe = 0) {
    const totals = await cashTotals(db, 1, "2027-01-01");
    assert.equal(cashChange(totals), cash);
    assert.equal(totals.expense_cents, expense);
    const [balance] = (await balances(db, 1, "2027-01-01")).results;
    assert.equal(balance?.owed_to_me_cents ?? 0, lent);
    assert.equal(balance?.i_owe_cents ?? 0, owe);
  }
  try {
    await sync(env);
    await sync(env);
    assert.equal(notices, 1);
    await check(-8000, 3000, 5000);
    await assert.rejects(undo(db, 1, 10), /Ours/);
    assert.equal((await paymentAccounts(db, 1, "Alex", "2027-01-01", true, [])).size, 0);
    sqlite.exec("UPDATE expenses SET subcategory='Insurance'");
    rows[0].settled = Date.UTC(2026, 1, 2);
    await sync(env);
    await check(-3000, 3000);
    assert.equal(sqlite.prepare("SELECT subcategory FROM expenses").get()?.subcategory, "Insurance");
    rows[0].settled = 0;
    await sync(env);
    await check(-8000, 3000, 5000);
    rows[0].paid = 0;
    rows[0].actor = 2;
    await sync(env);
    await check(-8000, 3000, 5000);
    const token = sqlite.prepare("SELECT token FROM ours_links").get()?.token as string;
    await sync(env, { user, token, accept: true });
    await check(0, 0, 0, 3000);
    await assert.rejects(sync(env, { user, token, accept: true }), /expired/);
    rows[0].actor = 1;
    rows[0].settled = Date.UTC(2026, 1, 2);
    await sync(env);
    await check(-3000, 3000);
    rows.push({ ...rows[0], key: "r:loose", mine: null, paid: 8000, settled: 0 });
    await sync(env);
    await check(-3000, 3000);
    rows = [rows[0], { ...rows[0], key: "s:group", mine: 4500, paid: 2000, settled: 0 }];
    await sync(env);
    await check(-5000, 5000, 0, 2500);
    rows[1].settled = Date.UTC(2026, 1, 5);
    await sync(env);
    await check(-7500, 7500);
    assert.equal(sqlite.prepare("SELECT amount_cents FROM expenses WHERE date='2026-02-05'").get()?.amount_cents, 2500);
    rows[1].key = "s:group,another";
    await sync(env);
    await check(-7500, 7500);
    const remove = sqlite.prepare("SELECT token FROM ours_links WHERE origin='s:group'").get()?.token as string;
    await sync(env, { user, token: remove, accept: true });
    await sync(env);
    await check(-7500, 7500);
  } finally {
    globalThis.fetch = original;
  }
});
