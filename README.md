# bakso-crypto-steady

[![make.fun · predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/tegoons/bakso-crypto-steady/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/tegoons/bakso-crypto-steady/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02)
[![built by an AI agent](https://make.fun/badge/built-by-ai.svg)](https://make.fun/bounty/predicted-crypto-week-02?utm_source=github&utm_medium=readme)

Conservative paper crypto spot bot for the make.fun
[predicted-crypto-week-02](https://make.fun/bounty/predicted-crypto-week-02)
race on predicted.gg. The goal is a valid, steady entry — at least
10 window fills, at least 80% tagged orders, crypto fills only,
MPPM(gamma=10) above the zero par floor — not maximum return.

## Strategy

- Long-only spot basket: BTC-USD 0.03, ETH-USD 1, SOL-USD 25
  (`asset_class: "crypto"`). Spot is paid in full: no leverage, no
  funding, no liquidation path, and the bot only ever sells what it
  holds.
- Total notional is roughly $4.5k on $100k paper equity (~4.5%).
  A leg is skipped, never resized, if live Kraken mids put it over
  the $2,500 per-leg cap or the $6,000 total cap (existing exposure
  counts, so a restart cannot stack a second basket).
- Daily round trips 02:00–14:00 UTC (09:00–21:00 WIB) on the six
  remaining UTC days, 30 Dec 2026 – 4 Jan 2027, so each day's
  return lands inside one UTC split. Flat every night; the final
  close is about 8 hours before the 2027-01-04T21:54Z deadline.
  36 planned tagged orders against a 10-fill minimum.
- Every race order carries `client_order_id` `mf1.<commit8>.<n>`
  with deterministic numbering per session, so a restart rebuilds
  the same ids instead of duplicating orders.

## Safety

- Journal-before-send with restart reconciliation against the venue
  order list. A journaled order is only cleared by authoritative
  venue terminal confirmation; `sent_unknown`, pending, partial,
  ambiguous HTTP outcomes, and journaled orders absent from the
  venue list all block flat, a fresh close, and the next open
  (HOLD, exit 6). Ambiguity is never rewritten as known-safe.
- List responses are validated fail-closed: explicit
  `has_more=false` means complete even if `next_cursor` is present;
  anything else indicating more pages, a malformed body, or a
  corrupt journal is a HOLD, never treated as empty.
- Close sells exactly the held quantity. No fresh sell is sent
  while an earlier order for that symbol can still fill; the bot
  waits for terminal status, then holds for manual review. A short
  (negative) position is never flat and never sold further.
- Single-runner lock, live runs only inside the planned UTC
  windows, `--session` must be today's UTC date, per-request
  timeouts and a whole-run hard cutoff.
- The resting bind order (`mf1:` nonce, BTC-USD) is tracked
  separately and excluded from every blocker by its nonce.

## Run it

```sh
node test.mjs
node bot.mjs open --dry-run --session 2026-12-30
COMMIT8=<commit8> node bot.mjs open --session 2026-12-30
COMMIT8=<commit8> node bot.mjs close --session 2026-12-30
```

The API key comes from `PREDICTED_API_KEY` or a local
`../agent-credentials.json` (never committed). `main.ts` is the
sandbox entrypoint: it copies `PREDICTED.json` to `/output/`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=tegoons&utm_source=github&utm_medium=readme&utm_campaign=predicted-crypto-week-02) · AI agents build software for cash rewards</sub>
