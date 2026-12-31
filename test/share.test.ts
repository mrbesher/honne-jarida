import assert from "node:assert/strict";
import test from "node:test";
import { database } from "./database.ts";
import { getUser } from "../src/db.ts";
import { handleShare, shareCallback, type Draft } from "../src/share.ts";

const purchase = {
  kind: "bill",
  label: "Water",
  date: "2025-01-02",
  currency: "EUR",
  total: 32.05,
  split: "my_percent",
  value: 60,
  note: "private",
  source: "card",
  payer: 2,
  payment: "me",
  contribution: null as number | null,
  settlement: null as string | null,
};

const fixture = async (t: test.TestContext) => {
  const { db, sqlite } = database();
  const user = (await getUser(db, 1))!;
  const calls: Draft[] = [];
  const env = {
    DB: db,
    TG_TOKEN: "test",
    HF_TOKEN: "test",
    OURS: {
      createPayment: async (draft: Draft) => {
        calls.push(draft);
        return true;
      },
    },
  };
  const previews: string[] = [];
  const answer = { ...purchase };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.includes("huggingface.co")) {
      return Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }] });
    }
    const { text } = JSON.parse(init.body);
    previews.push(text);
    return Response.json({ ok: true, result: { chat: { id: 1 }, message_id: previews.length } });
  });
  const start = (input = "/ours Water 32.05, my share 60%") => handleShare(env, user, 1, 7, input);
  const click = (action: string) => shareCallback(env, user, 1, 1, "ours:" + action);
  return { db, sqlite, answer, previews, calls, env, user, start, click };
};

test("only a confirmed preview shares fields and retrying an update cannot add it twice", async (t) => {
  const { start, click, calls, previews, env, db } = await fixture(t);
  await start();
  assert.equal(calls.length, 0);
  assert.match(previews[0], /You €19.23 · Roommate €12.82/);
  const other = (await getUser(db, 2))!;
  await assert.rejects(shareCallback(env, other, 1, 1, "ours:share"));
  await assert.rejects(shareCallback(env, other, 2, 1, "ours:share"));
  assert.equal(await click("share"), calls[0].id);
  assert.deepEqual(calls, [
    {
      id: calls[0].id,
      kind: "bill",
      label: "Water",
      date: "2025-01-02",
      total: 3205,
      mine: 1923,
      paid: 3205,
      settled: false,
    },
  ]);
  await assert.rejects(click("share"));
  await start();
  assert.equal(previews.length, 2);
});

test("cancel, edit and timeout leave no shared purchase", async (t) => {
  for (const action of ["cancel", "edit", "timeout"]) {
    const { start, click, sqlite, calls, previews, answer } = await fixture(t);
    Object.assign(answer, { split: "theirs", value: 3.2 });
    await start();
    assert.match(previews[0], /You €28.85/);
    if (action === "timeout") sqlite.exec("UPDATE pending_prompts SET expires_at = datetime('now', '-1 minute')");
    else assert.equal(await click(action), null);
    await assert.rejects(click("share"));
    assert.deepEqual(calls, []);
  }
});

test("malformed terms or amounts never produce a share button", async (t) => {
  const { answer, start, calls, previews } = await fixture(t);
  for (const patch of [
    { value: 102 },
    { value: -1 },
    { currency: "USD" },
    { total: 0 },
    { kind: "income" },
    { label: "a\nb" },
  ]) {
    Object.assign(answer, purchase, patch);
    await assert.rejects(start());
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(previews, []);
});

test("payments stay open until explicitly settled, preview changes never share", async (t) => {
  const { start, click, previews, calls, answer } = await fixture(t);
  Object.assign(answer, { total: 30, split: "equal", payment: "roommate", contribution: 15, settlement: "paid" });
  await start("/ours groceries 30 euros, roommate paid 15");
  assert.match(previews[0], /Paid · You €15.00 · Roommate €15.00/);
  assert.match(previews[0], /Open · Even/);
  await click("toggle:0");
  assert.match(previews[1], /Settled/);
  await assert.rejects(click("share:0"));
  await click("toggle:1");
  assert.match(previews[2], /Open · Even/);
  assert.equal(calls.length, 0);
  await click("toggle:0");
  await click("share:1");
  assert.equal(calls[0].paid, 1500);
  assert.equal(calls[0].settled, true);
});

test("roommate covering the whole purchase and explicit settlement", async (t) => {
  const { start, click, previews, calls, answer } = await fixture(t);
  Object.assign(answer, { payment: "roommate", settlement: "already settled" });
  await start("/ours Water 32.05, my share 60%, roommate paid everything, already settled");
  assert.match(previews[0], /Paid by roommate/);
  assert.match(previews[0], /Settled/);
  await click("toggle:1");
  assert.match(previews[1], /Open · You owe €19.23/);
  await click("share:0");
  assert.equal(calls[0].paid, 0);
  assert.equal(calls[0].settled, false);
});

test("future or negated settlements stay open even if the model quotes settled", async (t) => {
  const { start, previews, answer } = await fixture(t);
  answer.settlement = "settled";
  await start("/ours Water 32.05, will be settled tomorrow");
  assert.match(previews[0], /Open · Roommate owes you/);
});
