import assert from "node:assert/strict";
import test from "node:test";
import { saveEntries, type NewEntry } from "../src/db.ts";
import { database } from "./database.ts";

const expense = {
  kind: "expense", date: "2026-07-18", amount_cents: 1299,
  category: "Eating Out", subcategory: "Cafe", source: null, note: "Coffee",
} as const;

test("duplicate warnings require every field, including user and date, for single and batch saves", async () => {
  const { db } = database();
  const income = { kind: "income", date: expense.date, amount_cents: 250000, source: "JYU Salary", note: null } as const;
  const items = [expense, income];
  const save = async (id: number, user: number, entries: NewEntry[]) =>
    (await saveEntries(db, user, id, entries))!.map(e => e.duplicate_id);
  assert.deepEqual(await save(1, 1, items), [null, null]);
  assert.deepEqual(await save(2, 2, items), [null, null]);
  const changes = [
    { ...expense, amount_cents: 1300 }, { ...expense, date: "2026-07-17" },
    { ...expense, category: "Essentials", subcategory: "Groceries" },
    { ...expense, subcategory: "Restaurant" }, { ...expense, source: "Cash" },
    { ...expense, note: "Tea" }, { ...income, source: "S Market Bonus" },
  ] satisfies NewEntry[];
  assert.deepEqual(await save(3, 1, changes), changes.map(() => null));
  assert.deepEqual(await save(4, 1, items), [1, 1]);
  assert.deepEqual(await save(5, 1, [income]), [4]);
});

test("a replay cannot recreate a deleted item or duplicate a debt", async () => {
  const { db, sqlite } = database();
  const items = [
    expense,
    { kind: "lend" as const, date: expense.date, amount_cents: 500, base_cents: 500, paid_currency: "EUR", paid_cents: 500, currency: "EUR", person: "Sam", note: null },
  ];
  assert.equal((await saveEntries(db, 1, 99, items))?.length, 2);
  sqlite.exec("DELETE FROM expenses WHERE id=1");
  assert.equal(await saveEntries(db, 1, 99, items), null);
  assert.deepEqual(sqlite.prepare("SELECT kind FROM ledger").all().map(r => r.kind), ["lend"]);
});
