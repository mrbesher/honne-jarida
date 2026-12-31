# Honne Jarida

Private Telegram bot for income, spending and personal loans.

## Daily use

| Message | Result |
| --- | --- |
| `/add 12.50 groceries` | Adds a purchase. Text and photos also work. |
| `/income 50 Acme \| bonus` | Records 50 from Acme with an optional note. |
| `/last` | Lists by transaction date. Tap Recently saved to find backdated entries, or open an ID directly with `/last D1`. |
| `/edit I12 amount 60` | Corrects an income amount. The Edit button also accepts replies. |
| `/edit I12 make it 60 and move it to yesterday` | Shows what changed. Tap Revert within 10 minutes to restore the previous values. |
| `/undo` | Removes the last saved entry, even if backdated. |
| `/cash` or `/cash 2026-03` | Shows cash on hand, outstanding loans and the month's activity. |
| `/chart` or `/chart spending` | Shows cash history or the spending mix. |
| `/ask Why did groceries change vs the previous 3 months?` | Runs read-only queries and calculations. |
| `/recurring` or `/why` | Shows recurring charges or explains monthly spending. |

For a shared receipt, put your share or another person's contribution in the caption. Only your portion counts as spending. Mention any amount owed to record a loan too.

Exact edit commands run directly. For natural language, include the ID anywhere or pick from recently saved entries when prompted. The bot applies a valid correction immediately. Tap Keep to dismiss the summary or leave it to expire. Revert checks for newer changes and dependent repayments before restoring the original entry.

## Loans

| Event | Cash effect | Example |
| --- | --- | --- |
| You lend | Out | `/lend 100 USD Alex` |
| They pay you back | In | `/collect 25 USD Alex` |
| You borrow | In | `/borrow 30 Sam` |
| You pay them back | Out | `/repay 5 Sam` |
| Existing balance owed to you | None | `/owed 50 Alex` |
| Existing balance you owe | None | `/owe 40 Sam` |

Use `/debts` for open balances and `/debts Alex` for a dated history, including settled balances. Each person appears once, with separate balances by currency and direction. The first spelling you save stays on display until you delete that person's entire history. Enter each opening balance once.

Use full names when adding a loan. For repayments, `/debts` and loan questions in `/ask`, a first or last name works when unique. If several people match, tap a name. For an unclear incoming payment from a borrower, choose repayment or income. Choices expire in 10 minutes. Cancelling leaves the whole message unsaved.

Amounts default to your account currency. Add a currency after the amount or a date at the end, as in `/lend 100 USD Alex 2026-03-01`. A repayment in another currency uses the payment date's rate unless you give the agreed credit (“Alex paid me €45, clearing 50 USD”) or confirm full settlement (“Alex paid me €88 and we’re settled”). If multiple currencies could apply, name the debt currency. Repayments cannot take any dated balance below zero.

Only principal is tracked. Each transfer affects cash at its own date's rate, while the balance stays in the agreed currency. An exchange-rate difference can remain in cash after settlement.

In `/last`, tap an ID (E for expense, I for income, D for debt), then Edit. Reply with a date (YYYY-MM-DD) or amount. For simple loans you can also send a currency code or an amount with a currency code. Changing the repayment currency or a separately agreed credit requires deleting and re-entering the event. Corrections cannot leave a negative balance anywhere in the timeline.

## Optional Ours sync

Both apps work independently. To link the first Ours member to one approved EUR account, copy `wrangler.jsonc` to `wrangler.linked.jsonc` and add the service binding below.

```json
{"services": [{"binding":"OURS","service":"ours","entrypoint":"SharedExpenses"}]}
```

In Honne D1, run `INSERT INTO ours_profile VALUES (1, YOUR_TELEGRAM_ID, 'Roommate')` with your ID and roommate's name. Deploy both Workers.

Use `/ours dinner 30, my share 12` or caption a photo with `/ours`. Purchases stay open unless you say “settled” or tap **Mark settled**. Only **Share** publishes the preview. Save a split or settle in Ours. Review roommate changes privately in Telegram. Sync runs every ten minutes and before `/cash`, `/last` and `/debts`.

## Deployment

For an existing database, apply only pending migrations. For a new empty database, `schema.sql` already contains the current schema.

```sh
npm install
npm test
npm run typecheck
npx wrangler d1 migrations apply honne-jarida --remote
npm run deploy
WORKER_URL=https://your-worker.workers.dev ./scripts/setup-telegram.sh
```

Use `./scripts/setup-telegram.sh --commands-only` to refresh the menu without touching the webhook. The Worker needs `HF_TOKEN`, `TG_TOKEN` and `TG_SECRET`. Register with `/register EUR Europe/Helsinki`. An admin approves with `/approve <user_id>`.
