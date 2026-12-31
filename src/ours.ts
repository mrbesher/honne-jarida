import { getUser, type User } from "./db.ts";
import { personKey } from "./debts.ts";
import { Clarify, money } from "./money.ts";
import { localDate } from "./time.ts";
import * as tg from "./telegram.ts";
import type { Draft } from "./share.ts";

export type Charge = {
  key: string;
  label: string;
  total: number;
  mine: number | null;
  paid: number;
  purchased: number;
  settled: number;
  actor: number;
};
type Binding = { snapshot(): Promise<Charge[]>; createPayment(draft: Draft): Promise<boolean> };
export type Connection = { DB: D1Database; TG_TOKEN: string; OURS?: Binding };
type Link = {
  id: number;
  origin: string;
  applied: string;
  review: string | null;
  token: string | null;
  version: number;
};
type Profile = { user_id: number; roommate: string };
const eur = (n: number) => money(n, "EUR");

export const profile = async (env: Connection) =>
  env.OURS ? env.DB.prepare("SELECT user_id,roommate FROM ours_profile WHERE slot=1").first<Profile>() : null;

const category = (label: string, bill: boolean) => {
  if (/\b(rent|vuokra)\b/i.test(label)) return ["Essentials", "Rent/Mortgage"];
  if (/insurance|vakuutus/i.test(label)) return ["Financial", "Insurance"];
  if (/pizza|dinner|lunch|restaurant|takeaway/i.test(label)) return ["Eating Out", "Restaurant"];
  return ["Essentials", bill ? "Utilities" : "Groceries"];
};

// Negative update IDs are reserved for these links. Their item indices identify
// spending (0), the outstanding principal (1), and settlement (2), and any additional expense paid at settlement (3).
function posting(db: D1Database, p: Profile, zone: string, link: Link, c: Charge | null) {
  const who = p.user_id,
    uid = -link.id;
  const statements = [
    db
      .prepare(
        `UPDATE ours_links SET version=CASE WHEN version=? THEN version+1 END, applied=?,review=NULL,token=NULL
      WHERE id=? AND user_id=?`,
      )
      .bind(link.version, JSON.stringify(c), link.id, who),
  ];
  // Keep the original principal and its ID when only settlement changes.
  const prev = JSON.parse(link.applied) as Charge | null;
  const keepPrincipal =
    prev &&
    c &&
    prev.paid === c.paid &&
    prev.mine === c.mine &&
    prev.purchased === c.purchased &&
    prev.label === c.label;
  for (const i of keepPrincipal ? [2] : [2, 1])
    statements.push(
      db
        .prepare("DELETE FROM debt_events WHERE user_id=? AND telegram_update_id=? AND telegram_item_index=?")
        .bind(who, uid, i),
    );
  const expense = c?.mine == null ? 0 : Math.min(c.mine, c.paid);
  const later = c?.mine != null && c.settled ? Math.max(0, c.mine - c.paid) : 0;
  if (!later)
    statements.push(
      db
        .prepare("DELETE FROM expenses WHERE user_id=? AND telegram_update_id=? AND telegram_item_index=3")
        .bind(who, uid),
    );
  if (!expense)
    statements.push(
      db
        .prepare("DELETE FROM expenses WHERE user_id=? AND telegram_update_id=? AND telegram_item_index=0")
        .bind(who, uid),
    );
  if (!c || c.mine === null) return statements;

  const start = localDate(zone, new Date(c.purchased));
  const end = c.settled ? localDate(zone, new Date(Math.max(c.settled, c.purchased))) : start;
  const note = c.label + " · Ours";
  const delta = c.paid - c.mine;
  for (const [index, amount, date] of [
    [0, expense, start],
    [3, later, end],
  ] as const) {
    if (!amount) continue;
    // Preserve the private category and entry ID across settlement and corrections.
    const [cat, sub] = category(c.label, c.key.startsWith("b:"));
    statements.push(
      db
        .prepare(
          `INSERT INTO expenses(user_id,date,amount_cents,category,subcategory,note,telegram_update_id,telegram_item_index)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(telegram_update_id,telegram_item_index) WHERE telegram_update_id IS NOT NULL
      DO UPDATE SET date=excluded.date,amount_cents=excluded.amount_cents,note=excluded.note`,
        )
        .bind(who, date, amount, cat, sub, note, uid, index),
    );
  }
  if (delta) {
    const principal = Math.abs(delta);
    const person = p.roommate + " (Ours)";
    const debt = (index: number, date: string, action: string, cash: number) =>
      db
        .prepare(
          `INSERT INTO debt_events(user_id,date,person,person_key,action,amount_cents,currency,base_cents,
        paid_currency,paid_cents,note,telegram_update_id,telegram_item_index) VALUES (?,?,?,?,?,?,'EUR',?,?,?,?,?,?)`,
        )
        .bind(
          who,
          date,
          person,
          personKey(person),
          action,
          principal,
          cash,
          cash ? "EUR" : null,
          cash || null,
          note,
          uid,
          index,
        );
    if (!keepPrincipal) statements.push(debt(1, start, delta > 0 ? "lend" : "owe", Math.max(0, delta)));
    // Our reimbursement to the other member is already counted in the expense.
    if (c.settled) statements.push(debt(2, end, delta > 0 ? "collect" : "repay", Math.max(0, delta)));
  }
  return statements;
}

function summary(c: Charge | null, old: Charge | null) {
  if (!c) return "Removed from Ours · " + old?.label + " · " + eur(old?.total ?? 0);
  if (c.mine == null) return c.label + " · " + eur(c.paid) + " paid · Split pending";
  const net = c.paid - c.mine;
  const status = c.settled
    ? "Settled"
    : net > 0
      ? "Owed to you " + eur(net)
      : net < 0
        ? "You owe " + eur(-net)
        : "Even";
  return c.label + " · " + eur(c.total) + "\nYou paid " + eur(c.paid) + " · Your share " + eur(c.mine) + "\n" + status;
}

export async function sync(
  env: Connection,
  decision?: { user: User; token: string; accept: boolean },
  quietId?: string,
) {
  const p = await profile(env);
  if (!p || !env.OURS || (decision && decision.user.id !== p.user_id)) return;
  const user = await getUser(env.DB, p.user_id);
  if (!user?.timezone || user.status === "pending" || user.currency !== "EUR") return;
  const db = env.DB;
  const links = (await db.prepare("SELECT * FROM ours_links WHERE user_id=?").bind(user.id).all<Link>()).results;
  const current = new Map(
    (await env.OURS.snapshot()).map(({ key, label, total, mine, paid, purchased, settled, actor }) => [
      key,
      { key, label, total, mine, paid, purchased, settled, actor },
    ]),
  );
  if (decision && !links.some((l) => l.token === decision.token)) throw new Clarify("Review expired. Check /ours.");
  // An old split might be undone and regrouped before our next poll. Hold overlapping
  // replacements until the member approves removing the old postings.
  const held = new Set(
    links
      .filter((l) => l.origin.startsWith("s:") && l.applied !== "null" && !current.has(l.origin))
      .flatMap((l) => l.origin.slice(2).split(",")),
  );
  const linked = new Set(links.map((l) => l.origin));
  for (const key of current.keys())
    if (!linked.has(key) && !decision) {
      const row = await db
        .prepare("INSERT OR IGNORE INTO ours_links(user_id,origin) VALUES (?,?) RETURNING *")
        .bind(user.id, key)
        .first<Link>();
      if (row) links.push(row);
    }
  for (const link of links) {
    if (decision && link.token !== decision.token) continue;
    const c = current.get(link.origin) ?? null;
    if (
      c?.key.startsWith("s:") &&
      c.key
        .slice(2)
        .split(",")
        .some((id) => held.has(id))
    ) {
      if (decision) throw new Clarify("Review the earlier split first.");
      continue;
    }
    const next = JSON.stringify(c);
    const old: Charge | null = JSON.parse(link.applied);
    if (decision && next !== link.review) throw new Clarify("Changed in Ours. Review again.");
    if (next === link.applied) {
      if (link.review)
        await db
          .prepare("UPDATE ours_links SET review=NULL,token=NULL,version=version+1 WHERE id=? AND version=?")
          .bind(link.id, link.version)
          .run();
      continue;
    }
    const message = summary(c, old);
    if (decision && !decision.accept) {
      await db
        .prepare("UPDATE ours_links SET token=NULL,version=version+1 WHERE id=? AND version=?")
        .bind(link.id, link.version)
        .run();
      continue;
    }
    if (!decision && (c?.actor === 2 || (!c && old?.mine != null))) {
      if (link.review === next) continue;
      const token = crypto.randomUUID();
      const saved = await db
        .prepare("UPDATE ours_links SET review=?,token=?,version=version+1 WHERE id=? AND version=? RETURNING id")
        .bind(next, token, link.id, link.version)
        .first();
      if (!saved) continue;
      try {
        await tg.sendMessage(env.TG_TOKEN, user.id, "Update Honne?\n" + message, {
          inline_keyboard: [
            [
              { text: "Confirm", callback_data: "sync:yes:" + token },
              { text: "Skip", callback_data: "sync:no:" + token },
            ],
          ],
        });
      } catch (e) {
        await db
          .prepare("UPDATE ours_links SET review=NULL,token=NULL,version=version+1 WHERE token=?")
          .bind(token)
          .run();
        throw e;
      }
      continue;
    }
    await db.batch(posting(db, p, user.timezone, link, c));
    if (c && !decision && c.key.slice(2) !== quietId) {
      const result = await tg.sendMessage(env.TG_TOKEN, user.id, "Ours · " + message);
      await db
        .prepare("INSERT INTO pending_prompts VALUES (?,?,datetime('now','+2 hours'))")
        .bind(user.id, result.message_id)
        .run();
    }
  }
}
