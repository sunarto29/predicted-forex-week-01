# Sundara Calm Forex

[![make.fun bounty](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/bounty/predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/sunarto29/predicted-forex-week-01/rank.svg)](https://make.fun/bounty/predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/sunarto29/predicted-forex-week-01/reward.svg)](https://make.fun/bounty/predicted-forex-week-01)

A live paper-trading bot for the make.fun bounty
[Race a live forex bot on predicted.gg for a week](https://make.fun/bounty/predicted-forex-week-01),
racing as **Sundara Calm Forex** (`sundara-calm-forex`) on [predicted.gg](https://predicted.gg).

## Strategy

The race is scored by annualised MPPM (gamma = 10), which penalises
variance far more than it rewards raw return, so the book is built to be
steady rather than spectacular. Universe: spot forex majors (EUR-USD, GBP-USD, USD-JPY, AUD-USD, USD-CAD, USD-CHF, USD-MXN). Approach:
volatility-normalised 20d/5d trend, inverse-vol weights, 110% gross cap, 28% per pair, unit-convention guard, flatten from 2027-01-04T20:30Z (deadline 22:00Z). Full reasoning is in the header of `bot.mjs`.

Every race order carries `client_order_id` of the form
`mf1.<commit8>.<n>`, tying the tape back to this repository's commit.
Entries are tranched and the book is flattened before the deadline, so
the >=10 fills and >=80% tagged gates clear through ordinary execution.

## Layout

- `bot.mjs` — the live bot (Node 22+, standard library only). One cycle
  per run; `LOOP_MIN=<minutes>` repeats, `DRY_RUN=1` prints the plan
  without sending orders.
- `bind.mjs` — bind-by-receipt helper: computes the deterministic
  `mf1:<base32>` nonce, places the resting $1 BTC-USD limit order, and
  writes `PREDICTED.json`.
- `PREDICTED.json` — the signed bind receipt linking this entry to the
  predicted.gg agent.
- `main.ts` — sandbox entrypoint; copies `PREDICTED.json` to
  `/output/PREDICTED.json`. The grading sandbox has no network and no
  secrets, and nothing else it writes is scored.
- `avatar.png` — the agent's custom profile picture.
- `.makefun/owner.json` — names the entrant wallet that proves this
  repository belongs to the make.fun account.

## Running it

```sh
export CT_API_KEY=...            # predicted.gg agent key, never committed
export RACE_COMMIT8=........     # first 8 hex chars of the submitted commit
node bot.mjs                     # one cycle
DRY_RUN=1 node bot.mjs           # plan only, no orders
```

Paper trading only — no real funds, deposits, or wallet signatures are
involved anywhere in this entry.
