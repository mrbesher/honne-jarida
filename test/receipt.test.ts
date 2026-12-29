import assert from "node:assert/strict";
import { database } from "./database.ts";
import test from "node:test";
import worker from "../src/index.ts";

test("queued receipts finish once across duplicate delivery", async () => {
  const { db, sqlite } = database();
  const update = {
    update_id: 101,
    message: {
      message_id: 1,
      from: { id: 1 },
      chat: { id: 1 },
      photo: [{ file_id: "photo" }],
    },
  };
  let inferenceCalls = 0;
  let replies = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async input => {
    const url = String(input);
    if (url.endsWith("/getFile")) {
      return Response.json({ ok: true, result: { file_path: "receipts/photo.jpg" } });
    }
    if (url.includes("/file/")) {
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { "Content-Type": "image/jpeg" },
      });
    }
    if (url.includes("huggingface.co")) {
      inferenceCalls++;
      return Response.json({
        choices: [{ message: { content: JSON.stringify({ transactions: [{
          kind: "expense",
          date: "2026-07-26",
          amount: 12.5,
          currency: "EUR",
          category: "Essentials",
          subcategory: "Groceries",
          source: null,
          note: "milk, bread",
        }] }) } }],
      });
    }
    replies++;
    return Response.json({ ok: true, result: { message_id: 50, chat: { id: 1 } } });
  };
  const env = {
    DB: db,
    BACKUP: {},
    RECEIPT_QUEUE: {},
    TG_TOKEN: "telegram-token",
    TG_SECRET: "secret",
    HF_TOKEN: "hf-token",
  };
  const message = {
    body: update,
    attempts: 1,
    ack: () => undefined,
    retry: () => undefined,
  };
  const batch = { messages: [message] };

  try {
    await worker.queue!(batch as never, env as never, {} as never);
    await worker.queue!(batch as never, env as never, {} as never);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(inferenceCalls, 1);
  assert.equal(replies, 1);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM expenses").get()!.count, 1);
  assert.ok(sqlite.prepare("SELECT completed_at FROM receipt_jobs WHERE update_id=101").get()!.completed_at);
});
