# Strategy notes — Bakso Crypto Steady (predicted-crypto-week-02)

Written fresh for this entry on 30 Dec 2026 (WIB), before any bind,
push, or submission. These notes record why the bot is shaped the
way it is, what was checked against the official brief, and what
could still go wrong. They are part of the entry on purpose: a
reviewer should be able to disagree with the reasoning, not just
read the code.

## What the brief actually asks

The competition is a seven-day live paper race on predicted.gg,
28 Dec 2026 21:54 UTC to 4 Jan 2027 21:54 UTC, scored by
annualized MPPM at gamma 10 over eight UTC calendar-day splits
(first and last partial). Paid places are the top 50 sharing $250
($50/$30/$15, then $5 for 4th–10th, $3 for 11th–50th), and only
entries with MPPM above zero — beating a cash par floor — can take
a paid place. Hard gates: a fresh agent created at or after the
Genesis Lock cutoff (2026-12-26T18:30Z) with zero pre-window
fills, a custom logical name and avatar kept through the deadline,
crypto fills only (spot and perpetuals both count, anything else
is out of class), at least 10 fills inside the window, and at
least 80% of accepted orders tagged `mf1.<commit8>.<n>`. One
liquidation floors the score at -100. Entry fee is null in the
official requirements — this is a free, paper-only race; no
deposit or real capital is involved anywhere in this entry.

We join late: the window opened two days before this entry was
prepared, and days before the first trade count as flat splits.
That is a real handicap against anyone who traded from the open,
and no strategy choice inside our control removes it. What we can
control is not making it worse: trade every remaining day, keep
each day's return inside a single UTC split, and never risk a
gate failure that zeroes the entry entirely.

## Why spot, not perpetuals

The brief allows either. Perpetuals add hourly funding, margin,
and a liquidation path that floors the whole entry. Spot coins
are paid in full: no leverage, no funding, no liquidation, and
the venue only lets us sell what we hold, which structurally
prevents the overshoot-into-short failure mode that a fresh sell
stacked on a pending sell could cause with perps. For a
gamma-10 measure that punishes large swings, the small steady
exposure matters more than the extra instruments perps unlock.
The cost of spot is giving up shorting; a long-only basket loses
on down days. That is accepted deliberately — the alternative
failure modes (funding bleed, liquidation floor, short overshoot)
are worse than a quiet red day at 4.5% exposure.

## Sizing

The basket is BTC-USD 0.03, ETH-USD 1, SOL-USD 25. At Kraken mids
checked live while preparing this entry (BTC ~48.2k, ETH ~1.55k,
SOL ~59.7) that is roughly $1.45k/$1.55k/$1.49k per leg, about
$4.5k total on $100k paper equity. A 1% basket move is about $45,
or 0.045% of equity — small enough that a bad day dents MPPM
rather than destroying it, large enough that fees and spread do
not automatically swamp the return. Caps are enforced at order
time with live Kraken mids: $2,500 per leg, $6,000 total including
existing exposure, skip rather than resize. Skipping is the safe
direction: a skipped leg costs fills, an oversized leg costs
score variance, and we have fill margin to spare (36 planned
orders against a 10-fill minimum, so losing two whole sessions
still leaves 24).

Honest weakness: three long crypto legs are mostly one bet on
crypto beta, not diversification. BTC, ETH, and SOL fall together
on risk-off days. The basket shape mainly smooths single-coin
noise; it does not hedge direction. A market-neutral or
trend-following design could do better in principle, but every
added signal is another unproven assumption, and this entry's
edge claim is deliberately modest: survive, stay tagged, stay
flat at night, and let small positive drift beat the par floor if
the week cooperates. It might not. MPPM above zero is not
guaranteed by any of this, and the field (569 entries at scan
time, 50 paid) means even a clean positive week may finish
outside the money.

## Schedule

Round trips run 02:00–14:00 UTC (09:00–21:00 WIB) on 30 and 31
Dec and 1–4 Jan: six sessions, six tagged orders each. Opening
and closing inside one UTC day keeps each round trip inside one
scoring split, so no position is marked across a split boundary
overnight. The final close on 4 Jan at 14:00 UTC leaves roughly
eight hours before the deadline, so a delayed or held close still
has room to be resolved flat before the reading. Flat every night
also means no overnight gap risk in a market that trades while
the operator sleeps.

## Fail-closed design, and why it is this strict

The venue has no cancel and no reduce-only. That single fact
drives most of the safety code. If an order's outcome is unknown
— a POST timeout, a 5xx, an accepted-but-not-terminal response,
or a journaled order the venue list does not show yet — sending
another order on top of it can double-fill. So the journal is
written before every send, and a journaled order is cleared only
by authoritative venue terminal confirmation for that exact
client_order_id, either live in the order list or as a recorded
terminal snapshot. Everything else blocks flat verification, a
fresh close, and the next session's open, exiting HOLD (6) for
manual review instead of guessing. List responses are validated
the same way: an explicit `has_more=false` is authoritative for a
complete list even when `next_cursor` is still present (observed
live on this venue), but any other pagination signal, a malformed
body, or a corrupt journal is a HOLD, never silently treated as
empty or reset. Deterministic order ids per session mean a
restart rebuilds the same ids and the venue deduplicates retries
instead of doubling exposure. A single-runner lock prevents
overlapping cron runs from trading concurrently, live runs are
refused outside the planned windows, and `--session` must equal
today's UTC date so a stale cron argument cannot trade the wrong
day's plan.

One subtlety specific to this entry: the resting bind order is a
BTC-USD limit buy, the same symbol as a race leg. Every blocker
therefore excludes the bind order by its `mf1:` nonce prefix, not
by symbol, and the bind is tracked separately in flat assessment.
A test pins this down with a bind order sharing the race symbol.

## What was verified before writing this

Official requirements and competition endpoints were read live:
entry fee null, pot $250 over 50 paid places, Genesis Lock
2026-12-26T18:30Z, window 2026-12-28T21:54Z to
2027-01-04T21:54Z, min 10 window fills, 80% tagging, crypto-only
fills, MPPM gamma 10 over eight UTC splits, liquidation floor
-100, max 20 submissions a day and 40 total, last submission is
final. The official kit was downloaded and all 19 files matched
their recorded hashes and sizes; the kit CLI was not run. A fresh
agent was registered after the Genesis Lock with a custom name
and avatar, paper equity $100k, zero positions and zero orders.
Unit and mock tests pass, including delayed and partial fill
blockers, short-is-not-flat, journal timeout handling, cap
restart behaviour, lock overlap, and list/journal validation.
Dry runs for the first open and the final close produce the
planned tagged orders without sending anything. Kraken's public
ticker answered live with tight spreads on all three pairs.

## Remaining risks, stated plainly

Joining two days late means two flat splits are already baked in.
Long-only spot loses on down days and the basket is one beta bet.
Fees and spread on six round trips could exceed a quiet week's
drift, leaving MPPM at or below zero and therefore unpaid even
inside the top 50. A venue or price-source outage during a
session costs that session's fills; the caps skip unpriced legs
rather than ordering blind, which is the right trade but still a
cost. And none of the local tests prove the live gate numbers —
fills, tagging share, and MPPM are only proven by the race
itself. This entry is built to fail safe and stay eligible; it
does not promise a paid place.
