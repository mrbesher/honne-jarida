#!/usr/bin/env bash
set -euo pipefail
[ -f .dev.vars ] && set -a && . .dev.vars && set +a
: "${TG_TOKEN:?set TG_TOKEN in .dev.vars or env}"

if [[ ${1:-} != --commands-only ]]; then
  : "${TG_SECRET:?set TG_SECRET in .dev.vars or env}"
  : "${WORKER_URL:?pass WORKER_URL=https://...workers.dev}"
  curl -fsS -F "url=$WORKER_URL" -F "secret_token=$TG_SECRET" \
    "https://api.telegram.org/bot$TG_TOKEN/setWebhook"
  echo
fi

curl -fsS "https://api.telegram.org/bot$TG_TOKEN/setMyCommands" \
  -H 'Content-Type: application/json' \
  -d '{"commands":[
    {"command":"cash","description":"Cash on hand and monthly totals"},
    {"command":"last","description":"View, edit or delete recent entries"},
    {"command":"debts","description":"Open balances or /debts Alex for history"},
    {"command":"ask","description":"Ask about your finances"},
    {"command":"income","description":"Record income · 50 Acme | bonus"},
    {"command":"add","description":"Record spending · 12.50 groceries"},
    {"command":"lend","description":"I lent money · 50 Alex"},
    {"command":"collect","description":"They paid me back · 10 Alex"},
    {"command":"borrow","description":"I borrowed money · 30 Sam"},
    {"command":"repay","description":"I paid them back · 5 Sam"},
    {"command":"chart","description":"Cash trend or /chart spending"},
    {"command":"help","description":"Examples and shortcuts"}
  ]}'
echo
