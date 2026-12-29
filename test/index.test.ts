import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/index.ts";

import { database } from "./database.ts";

let updateId = 0;
const runUpdate = async (update: object, database: D1Database) => {
  const pending: Promise<unknown>[] = [];
  const env = {
    DB: database,
    BACKUP: {},
    TG_TOKEN: "telegram-token",
    TG_SECRET: "secret",
    HF_TOKEN: "hf-token",
  };
  const ctx = { waitUntil: (promise: Promise<unknown>) => pending.push(promise) };
  await worker.fetch(new Request("https://worker.test", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": "secret" },
    body: JSON.stringify({ update_id: ++updateId, ...update }),
  }), env as never, ctx as never);
  await Promise.all(pending);
};

const incomeCompletion = () => new Response(JSON.stringify({
  choices: [{ message: { content: JSON.stringify({ transactions: [{
    kind: "income",
    date: "2026-07-20",
    amount: 2500,
    currency: "EUR",
    source: "JYU Salary",
    note: "July salary",
  }] }) } }],
}), { status: 200, headers: { "Content-Type": "application/json" } });

test("ordinary text auto-classifies income and supports passive deletion", async () => {
  const { db, sqlite } = database();
  const telegramBodies: Record<string, unknown>[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input).includes("huggingface.co")) return incomeCompletion();
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    telegramBodies.push(body);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 99, chat: { id: 1 } } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    await runUpdate({ message: { message_id: 1, from: { id: 1 }, chat: { id: 1 }, text: "JYU paid my salary" } }, db);
    assert.equal(sqlite.prepare("SELECT * FROM incomes ORDER BY id").all().length, 1);
    assert.deepEqual(sqlite.prepare("SELECT chat_id, message_id FROM pending_prompts").all().map(row => ({ ...row })), [{ chat_id: 1, message_id: 99 }]);
    assert.deepEqual((telegramBodies[0].reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0].map(b => b.callback_data), ["ok:1", "edit:I1", "delete:I1"]);

    await runUpdate({ callback_query: {
      id: "callback",
      from: { id: 1 },
      data: "delete:I1",
      message: { message_id: 99, from: { id: 1 }, chat: { id: 1 }, text: "income" },
    } }, db);
    assert.equal(sqlite.prepare("SELECT * FROM incomes ORDER BY id").all().length, 0);
    assert.deepEqual(sqlite.prepare("SELECT chat_id, message_id FROM pending_prompts").all().map(row => ({ ...row })), []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an expired income prompt cannot delete the saved row", async () => {
  const { db, sqlite } = database();
  sqlite.exec("INSERT INTO incomes (user_id,date,amount_cents) VALUES (1,'2026-07-20',100)");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
  try {
    await runUpdate({ callback_query: {
      id: "expired-callback",
      from: { id: 1 },
      data: "delete:I1",
      message: { message_id: 99, from: { id: 1 }, chat: { id: 1 }, text: "income" },
    } }, db);
    assert.equal(sqlite.prepare("SELECT * FROM incomes ORDER BY id").all().length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("invalid numeric income uses the LLM while valid numeric income stays deterministic", async () => {
  const { db, sqlite } = database();
  let llmCalls = 0;
  let messageId = 10;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    if (String(input).includes("huggingface.co")) {
      llmCalls++;
      return incomeCompletion();
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: messageId++, chat: { id: 1 } } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    await runUpdate({ message: { message_id: 1, from: { id: 1 }, chat: { id: 1 }, text: "/income salary from JYU" } }, db);
    await runUpdate({ message: { message_id: 2, from: { id: 1 }, chat: { id: 1 }, text: "/income 50 S_Market bonus" } }, db);
    await runUpdate({ message: { message_id: 3, from: { id: 1 }, chat: { id: 1 }, text: "/income 50abc JYU" } }, db);
    assert.equal(llmCalls, 2);
    assert.equal(sqlite.prepare("SELECT * FROM incomes ORDER BY id").all().length, 3);
    assert.equal(sqlite.prepare("SELECT * FROM incomes ORDER BY id").all()[1].amount_cents, 5000);
    assert.equal(sqlite.prepare("SELECT * FROM incomes ORDER BY id").all()[1].source, "S Market");
    assert.equal(sqlite.prepare("SELECT chat_id, message_id FROM pending_prompts").all().map(row => ({ ...row })).length, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("capture defaults use the Helsinki calendar date", async () => {
  const { db, sqlite } = database();
  const NativeDate = globalThis.Date;
  class FixedDate extends NativeDate {
    constructor(value?: string | number) {
      super(value ?? "2026-12-31T22:30:00Z");
    }
    static now() { return NativeDate.parse("2026-12-31T22:30:00Z"); }
  }
  const originalFetch = globalThis.fetch;
  globalThis.Date = FixedDate as DateConstructor;
  let prompt = "";
  globalThis.fetch = async (input, init) => {
    if (String(input).includes("huggingface.co")) {
      prompt = String(init?.body);
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ transactions: [{
        kind: "income",
        date: "2027-01-01",
        amount: 25,
        currency: "EUR",
        source: "Refund",
        note: "",
      }] }) } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: updateId, chat: { id: 1 } } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    await runUpdate({ message: { message_id: 1, from: { id: 1 }, chat: { id: 1 }, text: "received a refund" } }, db);
    await runUpdate({ message: { message_id: 2, from: { id: 1 }, chat: { id: 1 }, text: "/income 50 Salary" } }, db);
    assert.match(prompt, /Today is 2027-01-01/);
    assert.deepEqual(sqlite.prepare("SELECT * FROM incomes ORDER BY id").all().map(row => row.date), ["2027-01-01", "2027-01-01"]);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.Date = NativeDate;
  }
});

test("registration stores timezone but keeps the user pending", async () => {
  const { db, sqlite } = database();
  const replies: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { text?: string };
    if (body.text) replies.push(body.text);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1, chat: { id: 1 } } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    await runUpdate({ message: { message_id: 1, from: { id: 7, first_name: "New" }, chat: { id: 7 }, text: "/register usd America/New_York" } }, db);
    assert.equal(sqlite.prepare("SELECT * FROM users WHERE id=7").get()?.status, "pending");
    assert.equal(sqlite.prepare("SELECT * FROM users WHERE id=7").get()?.currency, "USD");
    assert.equal(sqlite.prepare("SELECT * FROM users WHERE id=7").get()?.timezone, "America/New_York");
    assert.match(replies[0], /Contact the bot manager/);

    await runUpdate({ message: { message_id: 2, from: { id: 7 }, chat: { id: 7 }, text: "/timezone Europe/Paris" } }, db);
    assert.equal(sqlite.prepare("SELECT * FROM users WHERE id=7").get()?.timezone, "America/New_York");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("approved users without timezone are prompted and can set one", async () => {
  const { db, sqlite } = database();
  sqlite.exec("UPDATE users SET timezone = NULL WHERE id=1");
  const replies: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as { text?: string };
    if (body.text) replies.push(body.text);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1, chat: { id: 1 } } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    await runUpdate({ message: { message_id: 1, from: { id: 1 }, chat: { id: 1 }, text: "/income 50 Salary" } }, db);
    assert.equal(sqlite.prepare("SELECT * FROM incomes ORDER BY id").all().length, 0);
    assert.match(replies[0], /Set your timezone first/);

    await runUpdate({ message: { message_id: 2, from: { id: 1 }, chat: { id: 1 }, text: "/timezone Europe/Paris" } }, db);
    assert.equal(sqlite.prepare("SELECT timezone FROM users WHERE id=1").get()?.timezone, "Europe/Paris");
    assert.match(replies[1], /Timezone set to Europe\/Paris/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("registration rejects invalid timezones", async () => {
  const { db, sqlite } = database();
  let reply = "";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    reply = (JSON.parse(String(init?.body)) as { text: string }).text;
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1, chat: { id: 1 } } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    await runUpdate({ message: { message_id: 1, from: { id: 9 }, chat: { id: 9 }, text: "/register EUR Mars/Olympus" } }, db);
    assert.equal(sqlite.prepare("SELECT * FROM users WHERE id=9").get(), undefined);
    assert.match(reply, /Usage: \/register/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("image updates are queued before the webhook responds", async () => {
  const update = {
    update_id: 42,
    message: {
      message_id: 1,
      from: { id: 1 },
      chat: { id: 1 },
      photo: [{ file_id: "photo" }],
    },
  };
  const queued: object[] = [];
  let waited = false;
  const env = {
    DB: {},
    BACKUP: {},
    RECEIPT_QUEUE: { send: async (body: object) => queued.push(body) },
    TG_TOKEN: "telegram-token",
    TG_SECRET: "secret",
    HF_TOKEN: "hf-token",
  };
  const response = await worker.fetch(new Request("https://worker.test", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": "secret" },
    body: JSON.stringify(update),
  }), env as never, { waitUntil: () => { waited = true; } } as never);
  const documentUpdate = {
    update_id: 43,
    message: {
      message_id: 2,
      from: { id: 1 },
      chat: { id: 1 },
      document: { file_id: "document" },
    },
  };
  const documentResponse = await worker.fetch(new Request("https://worker.test", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": "secret" },
    body: JSON.stringify(documentUpdate),
  }), env as never, { waitUntil: () => { waited = true; } } as never);

  assert.equal(response.status, 200);
  assert.equal(documentResponse.status, 200);
  assert.deepEqual(queued, [update, documentUpdate]);
  assert.equal(waited, false);
});

test("a failed image enqueue asks Telegram to retry", async () => {
  const originalError = console.error;
  console.error = () => undefined;
  const env = {
    DB: {},
    BACKUP: {},
    RECEIPT_QUEUE: { send: async () => { throw new Error("queue unavailable"); } },
    TG_TOKEN: "telegram-token",
    TG_SECRET: "secret",
    HF_TOKEN: "hf-token",
  };
  try {
    const response = await worker.fetch(new Request("https://worker.test", {
      method: "POST",
      headers: { "X-Telegram-Bot-Api-Secret-Token": "secret" },
      body: JSON.stringify({
        update_id: 43,
        message: {
          message_id: 1,
          from: { id: 1 },
          chat: { id: 1 },
          document: { file_id: "image", mime_type: "image/png" },
        },
      }),
    }), env as never, { waitUntil: () => undefined } as never);

    assert.equal(response.status, 503);
  } finally {
    console.error = originalError;
  }
});
