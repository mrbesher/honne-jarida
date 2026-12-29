import assert from "node:assert/strict";
import test from "node:test";
import { chatWithTools } from "../src/llm.ts";
import { extract } from "../src/extract.ts";

const completion = (transactions: unknown[]) => new Response(JSON.stringify({
  choices: [{ message: { content: JSON.stringify({ transactions }) } }],
}), { status: 200, headers: { "Content-Type": "application/json" } });

test("extracts mixed income and expense transactions", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => completion([
    {
      kind: "income",
      date: "2026-07-20",
      amount: 2500,
      currency: "EUR",
      source: "JYU Salary",
      note: "July salary",
    },
    {
      kind: "expense",
      date: "2026-07-20",
      amount: 4.5,
      currency: "EUR",
      category: "Eating Out",
      subcategory: "Cafe",
      source: "Cash",
      note: "Coffee",
    },
  ]);
  try {
    assert.deepEqual(await extract("token", null, "salary and coffee", "2026-07-21", "EUR"), [
      {
        kind: "income",
        date: "2026-07-20",
        amount_cents: 250000,
        source: "JYU Salary",
        note: "July salary",
      },
      {
        kind: "expense",
        date: "2026-07-20",
        amount_cents: 450,
        category: "Eating Out",
        subcategory: "Cafe",
        source: "Cash",
        note: "Coffee",
      },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("income mode rejects expense results", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => completion([
    {
      kind: "expense",
      date: "2026-07-20",
      amount: 10,
      currency: "EUR",
      category: "Eating Out",
      subcategory: "Cafe",
      source: null,
      note: "Lunch",
    },
    {
      kind: "income",
      date: "2026-07-20",
      amount: 25,
      currency: "EUR",
      source: "Refund from Store",
      note: "",
    },
  ]);
  try {
    assert.deepEqual(await extract("token", null, "refund", "2026-07-21", "EUR", "income"), [{
      kind: "income",
      date: "2026-07-20",
      amount_cents: 2500,
      source: "Refund from Store",
      note: null,
    }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("converts foreign income via Frankfurter v2 and preserves the original amount", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async url => {
    const href = String(url);
    urls.push(href);
    if (href.includes("huggingface.co")) return completion([{
      kind: "income",
      date: "2026-07-20",
      amount: 100,
      currency: "USD",
      source: "Freelance",
      note: "Project payment",
    }]);
    return new Response(JSON.stringify([{ date: "2026-07-20", base: "USD", quote: "EUR", rate: 0.85 }]), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    assert.deepEqual(await extract("token", null, "100 USD freelance payment", "2026-07-21", "EUR"), [{
      kind: "income",
      date: "2026-07-20",
      amount_cents: 8500,
      source: "Freelance",
      note: "Project payment (100.00 USD)",
      original: { currency: "USD", amount_cents: 10000, note: "Project payment" },
    }]);
    assert.equal(urls[1], "https://api.frankfurter.dev/v2/rates?base=USD&quotes=EUR&date=2026-07-20");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("uses latest endpoints for today and falls back from Frankfurter v2 to HexaRate", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = async url => {
    const href = String(url);
    urls.push(href);
    if (href.includes("huggingface.co")) return completion([{
      kind: "expense",
      date: "2026-12-23",
      amount: 100,
      currency: "SAR",
      category: "Eating Out",
      subcategory: "Cafe",
      source: null,
      note: "Coffee",
    }]);
    if (href.includes("frankfurter.dev")) throw new Error("network error");
    return new Response(JSON.stringify({ status_code: 200, data: { base: "SAR", target: "EUR", timestamp: "2026-12-22T00:00:00Z", mid: 25, unit: 100 } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    assert.deepEqual(await extract("token", null, "100 SAR coffee", "2026-12-23", "EUR"), [{
      kind: "expense",
      date: "2026-12-23",
      amount_cents: 2500,
      category: "Eating Out",
      subcategory: "Cafe",
      source: null,
      note: "Coffee (100.00 SAR)",
    }]);
    assert.deepEqual(urls.slice(1), [
      "https://api.frankfurter.dev/v2/rates?base=SAR&quotes=EUR",
      "https://hexarate.paikama.co/api/rates/SAR/EUR/latest",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("races fawazahmed0 mirrors when Frankfurter v2 and HexaRate fail", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  let cdnSignal: AbortSignal | undefined;
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    urls.push(href);
    if (href.includes("huggingface.co")) return completion([{
      kind: "expense",
      date: "2026-12-23",
      amount: 40,
      currency: "SAR",
      category: "Eating Out",
      subcategory: "Cafe",
      source: null,
      note: "Tea",
    }]);
    if (href.includes("frankfurter.dev")) return new Response("[]", { status: 200 });
    if (href.includes("hexarate.paikama.co")) return new Response("err", { status: 503 });
    if (href.includes("cdn.jsdelivr.net")) {
      cdnSignal = init?.signal ?? undefined;
      return new Response("missing", { status: 404 });
    }
    return new Response(JSON.stringify({ date: "2026-12-22", sar: { eur: 0.25 } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    assert.deepEqual(await extract("token", null, "40 SAR tea", "2026-12-23", "EUR"), [{
      kind: "expense",
      date: "2026-12-23",
      amount_cents: 1000,
      category: "Eating Out",
      subcategory: "Cafe",
      source: null,
      note: "Tea (40.00 SAR)",
    }]);
    assert.deepEqual(urls.slice(1, 3), [
      "https://api.frankfurter.dev/v2/rates?base=SAR&quotes=EUR",
      "https://hexarate.paikama.co/api/rates/SAR/EUR/latest",
    ]);
    assert.deepEqual(urls.slice(3).sort(), [
      "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/sar.json",
      "https://latest.currency-api.pages.dev/v1/currencies/sar.json",
    ]);
    assert.equal(cdnSignal?.aborted, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("throws when all FX providers fail", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).includes("huggingface.co")) return completion([{
      kind: "expense",
      date: "2026-12-20",
      amount: 10,
      currency: "SAR",
      category: "Eating Out",
      subcategory: "Cafe",
      source: null,
      note: "Tea",
    }]);
    return new Response("err", { status: 503 });
  };
  try {
    await assert.rejects(
      () => extract("token", null, "10 SAR tea", "2026-12-23", "EUR"),
      /fx SAR->EUR \(2026-12-20\) unavailable/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("tool chat gets eight query rounds plus a final synthesis", async () => {
  const originalFetch = globalThis.fetch;
  const bodies: Record<string, unknown>[] = [];
  let calls = 0;
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    calls++;
    const message = calls <= 8
      ? { content: null, tool_calls: [{ id: `call-${calls}`, type: "function", function: { name: "query", arguments: "{}" } }] }
      : { content: "Final answer from all results." };
    return new Response(JSON.stringify({ choices: [{ message }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  try {
    let handled = 0;
    const answer = await chatWithTools(
      "token",
      [{ role: "user", content: "question" }],
      [{ type: "function", function: { name: "query", description: "test", parameters: { type: "object" } } }],
      async () => ({ value: ++handled }),
      8,
    );
    assert.equal(answer, "Final answer from all results.");
    assert.equal(handled, 8);
    assert.equal(calls, 9);
    assert.equal("tools" in bodies.at(-1)!, false);
    assert.equal("tool_choice" in bodies.at(-1)!, false);
    const finalMessages = bodies.at(-1)!.messages as { role: string }[];
    assert.equal(finalMessages.filter(message => message.role === "tool").length, 8);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("split receipts use integer cents, creating loans only for explicit IOUs", async t => {
  const receipt = { kind: "expense", date: "2026-11-01", amount: 20.1, currency: "EUR",
    category: "Essentials", subcategory: "Groceries" };
  const split = { type: "their_share", amount: 6.05, currency: "EUR", person: "Sam" };
  t.mock.method(globalThis, "fetch", async () => completion([{ ...receipt, split }]));
  const read = () => extract("token", "data:image/jpeg;base64,abc", "split", "2026-11-01", "EUR");
  assert.deepEqual((await read()).map(e => e.amount_cents), [1405]);
  split.type = "my_share";
  assert.deepEqual((await read()).map(e => e.amount_cents), [605]);
  split.type = "i_covered";
  assert.deepEqual((await read()).map(e => [e.kind, e.amount_cents]), [["expense", 1405], ["lend", 605]]);
  split.type = "they_covered";
  assert.deepEqual((await read()).map(e => [e.kind, e.amount_cents]), [["expense", 2010], ["borrow", 605]]);
  split.amount = 21;
  await assert.rejects(read, /exceeds/);
});

test("times out to a second model and ignores stale or mismatched exchange quotes", async t => {
  const models: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    assert.ok(init.signal);
    if (input.includes("huggingface.co")) {
      models.push(JSON.parse(String(init.body)).model);
      if (models.length === 1) throw new DOMException("timeout", "TimeoutError");
      return completion([{ kind: "income", date: "2026-05-01", amount: 10, currency: "USD" }]);
    }
    if (input.includes("frankfurter")) return Response.json([{ date: "2026-05-01", base: "CAD", quote: "EUR", rate: 3 }]);
    if (input.includes("hexarate")) return Response.json({ status_code: 200, data: {
      base: "USD", target: "EUR", mid: 3, unit: 1, timestamp: "2026-04-15T00:00:00Z",
    } });
    return Response.json({ date: "2026-05-01", usd: { eur: 0.9 } });
  });
  const result = await extract("token", null, "refund 10 USD", "2026-06-01", "EUR");
  assert.notEqual(models[0], models[1]);
  assert.equal(result[0].amount_cents, 900);
});
