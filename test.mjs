// Offline checks for the basket rules: `node test.mjs`.
// No network, no orders — venue behaviour is mocked with plain
// objects shaped like the real replies.
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BASKET, MAX_LEG_NOTIONAL_USD, SESSIONS, activeRaceOrders,
  assessFlat, classifyPostResponse, closeBlockers,
  existingExposureUsd, journalBlockers, legsWithinCap,
  parseJournalState, parseListResponse, planCloseOrders,
  planEmergencyClose, planOrders, reconcileJournal, sessionArgError,
  signedQty, tag, windowBlockReason,
} from './strategy.mjs';
import { acquireLock } from './runner.mjs';

let checks = 0;
const eq = (actual, expected, label) => {
  checks += 1;
  assert.equal(actual, expected, label);
};
const ok = (value, label) => { checks += 1; assert.ok(value, label); };
const throws = (fn, label) => { checks += 1; assert.throws(fn, undefined, label); };

const COMMIT = 'abcd1234';
const BTC = 'BTC-USD';

// --- tagging and the six-day plan -------------------------------------

eq(tag(COMMIT, 7), 'mf1.abcd1234.7', 'tag format');
throws(() => tag('XYZ', 1), 'short commit rejected');
throws(() => tag(COMMIT, 0), 'sequence starts at 1');

const plannedIds = [];
for (const date of SESSIONS) {
  for (const phase of ['open', 'close']) {
    const orders = planOrders(phase, COMMIT, date);
    eq(orders.length, 3, `${date} ${phase} has three legs`);
    for (const order of orders) {
      eq(order.asset_class, 'crypto', 'spot crypto only');
      ok(/^(BTC|ETH|SOL)-USD$/.test(order.symbol), 'basket symbols only');
      eq(order.side, phase === 'open' ? 'buy' : 'sell', 'side follows phase');
      eq(order.type, 'market', 'market orders');
      plannedIds.push(order.client_order_id);
    }
  }
}
eq(plannedIds.length, 36, '36 planned orders across the race');
eq(new Set(plannedIds).size, 36, 'every planned id unique');
eq(plannedIds[0], 'mf1.abcd1234.1', 'numbering starts at 1');
eq(plannedIds[35], 'mf1.abcd1234.36', 'numbering ends at 36');

// --- close sizing -------------------------------------------------------

const partialClose = planCloseOrders(COMMIT, SESSIONS[0], [
  { symbol: BTC, qty: '0.02' },
  { symbol: 'ETH-USD', qty: '0' },
  { symbol: 'SOL-USD', qty: '25' },
]);
eq(partialClose.length, 2, 'flat legs are not sold');
eq(partialClose[0].qty, '0.02', 'sell matches the partial fill held');
eq(partialClose[1].qty, '25', 'full leg sold in full');
eq(planCloseOrders(COMMIT, SESSIONS[0], []).length, 0, 'nothing held, no sells');

// --- notional caps --------------------------------------------------------

const mids = { [BTC]: 49247.5, 'ETH-USD': 1577.85, 'SOL-USD': 59.7595 };
eq(legsWithinCap(mids).length, 3, 'all legs fit at reference mids');
eq(legsWithinCap({ ...mids, [BTC]: 200000 }).length, 2, 'over-cap leg skipped');
eq(legsWithinCap({}).length, 0, 'unpriced legs never open');
for (const leg of BASKET) {
  ok(mids[leg.symbol] * Number(leg.qty) <= MAX_LEG_NOTIONAL_USD,
    `${leg.symbol} inside the per-leg cap`);
}
// Each leg fits alone, but 2400+2400+2400 breaks the $6,000 total.
eq(legsWithinCap({ [BTC]: 80000, 'ETH-USD': 2400, 'SOL-USD': 96 }).length, 2,
  'total cap drops the leg that overflows it');

// --- trading windows --------------------------------------------------------

eq(windowBlockReason('open', new Date('2026-12-30T02:00:00Z')), null,
  'morning open allowed');
ok(windowBlockReason('open', new Date('2026-12-30T01:00:00Z')),
  'too early to open');
ok(windowBlockReason('open', new Date('2026-12-29T02:00:00Z')),
  'day before the plan is not a session');
eq(windowBlockReason('close', new Date('2027-01-04T14:00:00Z')), null,
  'final afternoon close allowed');
ok(windowBlockReason('close', new Date('2027-01-04T23:30:00Z')),
  'late-night close refused');
eq(sessionArgError('2026-12-30', new Date('2026-12-30T02:00:00Z')), null,
  'session arg matching today passes');
ok(sessionArgError('2026-12-29', new Date('2026-12-30T02:00:00Z')),
  'stale session arg refused');

// --- emergency flatten -------------------------------------------------------

const emergency = planEmergencyClose(COMMIT, SESSIONS[0], [
  { symbol: 'SOL-USD', qty: '12.5' },
], 1);
eq(emergency.length, 1, 'one held leg, one emergency sell');
eq(emergency[0].qty, '12.5', 'emergency sell matches held qty');
eq(emergency[0].side, 'sell', 'emergency orders sell');
ok(/^mf1\.abcd1234\.\d+$/.test(emergency[0].client_order_id),
  'emergency id still tagged');
ok(Number(emergency[0].client_order_id.split('.')[2]) > 36,
  'emergency ids clear of the planned range');

// --- mocked venue state -------------------------------------------------------

const bindOrder = {
  client_order_id: 'mf1:noncebind', symbol: BTC, side: 'buy',
  qty: '0.0001', filled_qty: '0', status: 'accepted',
};
const sellAt = (status, filled = '0') => ({
  client_order_id: 'mf1.abcd1234.4', symbol: BTC, side: 'sell',
  qty: '0.03', filled_qty: filled, status,
});

// Shorts: negative either by sign or by side, never flat, never sold.
eq(signedQty({ symbol: BTC, qty: '-0.01' }), -0.01, 'signed qty stays negative');
eq(signedQty({ symbol: BTC, qty: '0.01', side: 'short' }), -0.01,
  'side=short means negative');
eq(assessFlat([{ symbol: BTC, qty: '-0.01' }], [bindOrder]).flat, false,
  'a short is not flat');
eq(planCloseOrders(COMMIT, SESSIONS[0], [{ symbol: BTC, qty: '-0.01' }]).length, 0,
  'close never sells a short');
eq(planEmergencyClose(COMMIT, SESSIONS[0], [{ symbol: BTC, qty: '-0.01' }], 1).length, 0,
  'emergency never sells a short');

// The resting bind order alone does not block flatness.
eq(assessFlat([], [bindOrder]).flat, true, 'bind order is not a blocker');
eq(assessFlat([{ symbol: BTC, qty: '0' }], [bindOrder]).flat, true,
  'zero position plus bind order is flat');

// A sell that can still fill blocks any fresh sell for that symbol,
// through pending and partial states, clearing only when terminal.
const pendingSell = sellAt('pending');
eq(assessFlat([{ symbol: BTC, qty: '0.03' }], [bindOrder, pendingSell]).flat, false,
  'pending sell means not flat');
eq(closeBlockers(BTC, [pendingSell]).length, 1, 'pending sell blocks a fresh sell');
eq(closeBlockers(BTC, [sellAt('partially_filled', '0.01')]).length, 1,
  'partial fill still blocks');
const filledSell = sellAt('filled', '0.03');
eq(closeBlockers(BTC, [filledSell]).length, 0, 'filled sell clears the blocker');
eq(activeRaceOrders([filledSell, bindOrder]).length, 0,
  'filled and bind orders are not active');
eq(assessFlat([], [bindOrder, filledSell]).flat, true,
  'flat once the sell is filled');
eq(closeBlockers(BTC, [sellAt('weird_new_status')]).length, 1,
  'unknown status is treated as still fillable');

// Journaled sends block even when the venue list is silent, and a
// venue sighting of the same id does not double-count.
const unknownJournal = {
  'mf1.abcd1234.4': { status: 'sent_unknown', order: { symbol: BTC, side: 'sell' } },
};
eq(closeBlockers(BTC, [bindOrder], unknownJournal).length, 1,
  'sent_unknown blocks a fresh sell');
eq(closeBlockers(BTC, [pendingSell], unknownJournal).length, 1,
  'same id from journal and venue counts once');

// Restart exposure: what is already held or pending eats the caps.
const exposure = existingExposureUsd(
  [{ symbol: BTC, qty: '0.03' }],
  [{
    client_order_id: 'mf1.abcd1234.2', symbol: 'ETH-USD', side: 'buy',
    qty: '1', filled_qty: '0', status: 'pending',
  }],
  mids,
);
ok(exposure.total > 3000, 'held plus pending exposure is counted');
eq(legsWithinCap(mids, exposure).length, 1, 'only SOL still fits the caps');
eq(legsWithinCap(mids, { total: 6000, bySymbol: {} }).length, 0,
  'a full book opens nothing new');

// --- single-runner lock ---------------------------------------------------------

const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crypto-lock-'));
const lockPath = path.join(lockDir, 'bot.lock');
const first = acquireLock(lockPath);
eq(first.ok, true, 'first runner takes the lock');
eq(acquireLock(lockPath, { pid: 999999 }).ok, false,
  'overlapping runner is refused');
first.release();
const second = acquireLock(lockPath);
eq(second.ok, true, 'released lock can be taken again');
second.release();
fs.writeFileSync(lockPath, JSON.stringify({
  pid: 999999, started_at: new Date().toISOString(),
}));
const afterStale = acquireLock(lockPath);
eq(afterStale.ok, true, 'dead-pid lock is broken as stale');
afterStale.release();

// --- fail-closed journal behaviour ----------------------------------------------
//
// Mirror of the bot flow: journal before send, classify the reply,
// reconcile against the venue list, then judge flatness.
const mockSend = (order, outcome) => {
  const journal = { [order.client_order_id]: { status: 'sent_unknown', order } };
  if (outcome === 'timeout') return journal;
  const verdict = classifyPostResponse(outcome.status, outcome.body, order.client_order_id);
  const entry = journal[order.client_order_id];
  if (verdict.kind === 'terminal_confirmed') {
    entry.status = verdict.venue_status;
    entry.venue_terminal = { status: verdict.venue_status, filled_qty: verdict.filled_qty };
  } else if (verdict.kind === 'nonterminal_known') {
    entry.status = verdict.venue_status;
  } else if (verdict.kind === 'ambiguous_unknown') {
    entry.status = 'sent_unknown';
    entry.last_http = verdict.status;
    entry.last_code = verdict.code;
  }
  return journal;
};
const sellOrder = {
  client_order_id: 'mf1.abcd1234.4', symbol: BTC, side: 'sell', qty: '0.03',
};
const replyWith = (status, orderStatus) => ({
  status,
  body: {
    order: {
      client_order_id: sellOrder.client_order_id,
      status: orderStatus, filled_qty: '0',
    },
  },
});

// Timeout with an empty-looking venue: not flat, everything blocked.
let journal = mockSend(sellOrder, 'timeout');
eq(assessFlat([], [bindOrder], journal).flat, false,
  'timed-out send is not flat');
eq(journalBlockers(journal, [bindOrder]).length, 1, 'timeout blocks flat checks');
eq(closeBlockers(BTC, [bindOrder], journal).length, 1, 'timeout blocks closes');

// Accepted but missing from the venue list: still blocking, and a
// pending sighting does not clear it either.
journal = mockSend(sellOrder, replyWith(201, 'accepted'));
eq(journal[sellOrder.client_order_id].status, 'accepted', 'accepted is recorded');
eq(assessFlat([], [bindOrder], journal).flat, false,
  'accepted-but-absent is not flat');
eq(journalBlockers(journal, []).length, 1, 'accepted-but-absent blocks');
eq(closeBlockers(BTC, [], journal).length, 1, 'accepted-but-absent blocks closes');
eq(journalBlockers(journal, [pendingSell]).length, 1,
  'accepted and pending at the venue still blocks');
eq(assessFlat([], [bindOrder, pendingSell], journal).flat, false,
  'pending at the venue is not flat');

// Error replies never upgrade the journal entry to known-safe.
for (const outcome of [
  { status: 500, body: { code: 'internal' } },
  { status: 502, body: { raw: 'bad gateway' } },
  { status: 400, body: { code: 'validation' } },
  { status: 200, body: { code: 'weird' } },
]) {
  const afterError = mockSend(sellOrder, outcome);
  eq(afterError[sellOrder.client_order_id].status, 'sent_unknown',
    `http ${outcome.status} leaves the entry sent_unknown`);
  eq(assessFlat([], [bindOrder], afterError).flat, false,
    `http ${outcome.status} is not flat`);
  eq(journalBlockers(afterError, [bindOrder]).length, 1,
    `http ${outcome.status} keeps blocking`);
}
eq(classifyPostResponse(503, {}, sellOrder.client_order_id).kind, 'retry',
  '503 is retryable');
eq(classifyPostResponse(429, {}, sellOrder.client_order_id).kind, 'retry',
  '429 is retryable');

// Delayed appearance: pending sighting keeps blocking, terminal
// sighting clears, and the stored snapshot survives later omission.
journal = mockSend(sellOrder, 'timeout');
eq(reconcileJournal(journal, [bindOrder]).length, 1,
  'still blocking while absent');
eq(reconcileJournal(journal, [bindOrder, pendingSell]).length, 1,
  'still blocking while pending');
eq(journal[sellOrder.client_order_id].status, 'pending',
  'venue status is mirrored into the journal');
eq(reconcileJournal(journal, [bindOrder, filledSell]).length, 0,
  'terminal sighting clears the blocker');
eq(assessFlat([], [bindOrder, filledSell], journal).flat, true,
  'flat after terminal confirmation');
eq(assessFlat([], [bindOrder], journal).flat, true,
  'terminal snapshot survives list omission');
const noSnapshot = {
  [sellOrder.client_order_id]: { status: 'filled', order: sellOrder },
};
eq(assessFlat([], [bindOrder], noSnapshot).flat, false,
  'a filled claim without venue proof still blocks');

// A terminal POST reply is authoritative on its own.
journal = mockSend(sellOrder, {
  status: 201,
  body: {
    order: {
      client_order_id: sellOrder.client_order_id,
      status: 'filled', filled_qty: '0.03',
    },
  },
});
eq(assessFlat([], [bindOrder], journal).flat, true,
  'terminal reply confirms flatness');

// Same-session ids may be excluded for retry reconciliation; other
// exclusions do not hide an old blocker.
journal = mockSend(sellOrder, 'timeout');
eq(journalBlockers(journal, [], { excludeIds: ['mf1.abcd1234.7'] }).length, 1,
  'excluding a different id hides nothing');
eq(journalBlockers(journal, [], { excludeIds: [sellOrder.client_order_id] }).length, 0,
  'excluding the id itself clears it for retry');

// --- venue list validation -------------------------------------------------------

assert.deepEqual(parseListResponse(200, { items: [] }, 'orders'), []);
checks += 1;
throws(() => parseListResponse(200, {}, 'orders'), 'missing items throws');
throws(() => parseListResponse(200, { items: 'nope' }, 'orders'),
  'non-array items throws');
throws(() => parseListResponse(200, { items: [null] }, 'orders'),
  'malformed item throws');
throws(() => parseListResponse(200, null, 'orders'), 'null body throws');
throws(() => parseListResponse(500, { items: [] }, 'orders'),
  'non-200 throws');
throws(() => parseListResponse(200, { items: [], has_more: true }, 'orders'),
  'has_more throws');
throws(
  () => parseListResponse(200, { items: [], has_more: true, next_cursor: 1 }, 'orders'),
  'has_more with cursor throws',
);
throws(() => parseListResponse(200, { items: [], next_cursor: 'abc' }, 'orders'),
  'bare cursor throws');
// Live shape: has_more=false is complete even with a cursor echo,
// but a larger total still betrays missing pages.
eq(parseListResponse(200, { items: [bindOrder], has_more: false, next_cursor: 1 }, 'orders').length, 1,
  'has_more=false means complete');
throws(
  () => parseListResponse(200, { items: [bindOrder], has_more: false, next_cursor: 1, total: 5 }, 'orders'),
  'total beyond items throws',
);
throws(() => parseListResponse(200, { items: [bindOrder], total: 5 }, 'orders'),
  'total alone can throw');
eq(parseListResponse(200, { items: [bindOrder], total: 1 }, 'orders').length, 1,
  'matching total passes');

// --- journal file validation -------------------------------------------------------

throws(() => parseJournalState('{not json'), 'broken JSON throws');
throws(() => parseJournalState('[]'), 'array state throws');
throws(() => parseJournalState('{}'), 'missing journal throws');
throws(() => parseJournalState('{"journal":[]}'), 'array journal throws');
throws(
  () => parseJournalState('{"journal":{"x":{"status":"sent_unknown"}}}'),
  'entry without an order throws',
);
assert.deepEqual(parseJournalState('{"journal":{}}'), { journal: {} });
checks += 1;
eq(
  parseJournalState(JSON.stringify({ journal })).journal[sellOrder.client_order_id].status,
  'sent_unknown',
  'a sound journal round-trips',
);

console.log(`all ${checks} checks passed: tagging, 36 planned orders, spot-only,`);
console.log('  close=held, caps, emergency ids, windows, short-not-flat, lock,');
console.log('  fail-closed journal/list parsing, delayed terminal reconciliation');
