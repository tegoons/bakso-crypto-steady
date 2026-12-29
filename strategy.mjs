// Bakso Crypto Steady: planning rules for a small spot basket.
//
// The race rewards a valid, steady run (enough tagged fills, a
// positive score), so this module favours predictability over
// return. Three long spot legs are bought in the morning and sold
// the same UTC day, six days running, leaving the account flat
// overnight and well ahead of the 2027-01-04T21:54Z deadline.
// Spot means no leverage, funding, or liquidation, and a sell is
// only ever sized to what is actually held.
//
// Two ideas run through everything below. First, deterministic
// order ids: re-running a phase rebuilds the same ids, so the
// venue can deduplicate a retry instead of doubling an order.
// Second, fail-closed accounting: anything the venue has not
// authoritatively confirmed as finished keeps blocking new
// orders. The resting bind order shares the BTC-USD symbol with a
// race leg, so it is recognised by its mf1: nonce and set aside
// everywhere rather than by symbol.

const LEG_SPECS = [
  ['BTC-USD', '0.03'],
  ['ETH-USD', '1'],
  ['SOL-USD', '25'],
];
export const BASKET = LEG_SPECS.map(([symbol, qty]) => ({ symbol, qty }));

const LIMITS = { legUsd: 2500, totalUsd: 6000, exposurePct: 8 };
export const MAX_LEG_NOTIONAL_USD = LIMITS.legUsd;
export const MAX_TOTAL_NOTIONAL_USD = LIMITS.totalUsd;
export const MAX_EXPOSURE_PCT = LIMITS.exposurePct;
export const MIN_WINDOW_FILLS = 10;
export const MIN_TAGGED_SHARE = 0.8;

// 09:00-21:00 WIB is 02:00-14:00 UTC, inside one UTC split day.
const SESSION_DATES = [
  '2026-12-30', '2026-12-31', '2027-01-01',
  '2027-01-02', '2027-01-03', '2027-01-04',
];
export const SESSION_PLAN = SESSION_DATES.map((date) => ({
  date,
  openUtc: '02:00',
  closeUtc: '14:00',
  openWib: `${date} 09:00`,
  closeWib: `${date} 21:00`,
}));
export const SESSIONS = [...SESSION_DATES];
export const ENTRIES_CLOSE_UTC = '2027-01-04T21:54:00.000Z';
export const ENTRIES_CLOSE_WIB = '2027-01-05 04:54 WIB';

const RACE_SYMBOLS = new Set(LEG_SPECS.map(([symbol]) => symbol));
const DONE = new Set(
  'filled cancelled canceled rejected expired failed closed'.split(' '),
);

const asNumber = (value) => Number(value);
const lower = (value) => String(value ?? '').toLowerCase();
const isRecord = (value) =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// --- order identity -------------------------------------------------

export const tag = (commit8, n) => {
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('tag needs the 8-hex frozen commit');
  }
  if (!Number.isInteger(n) || n < 1) {
    throw new Error('tag sequence must be a positive integer');
  }
  return ['mf1', commit8, n].join('.');
};

export const sessionIndex = (dateUtc) => {
  const at = SESSIONS.indexOf(dateUtc);
  if (at === -1) throw new Error(`no race session on ${dateUtc}`);
  return at;
};

// Session i owns sequence numbers i*6+1 .. i*6+6: the three buys
// first, then the three sells. A restart therefore re-derives the
// identical client_order_id for every leg.
export const planOrders = (phase, commit8, sessionDate) => {
  if (phase !== 'open' && phase !== 'close') {
    throw new Error(`unknown phase: ${phase}`);
  }
  const base = sessionIndex(sessionDate) * 6 + (phase === 'open' ? 0 : 3);
  return BASKET.map((leg, offset) => ({
    client_order_id: tag(commit8, base + offset + 1),
    symbol: leg.symbol,
    asset_class: 'crypto',
    side: phase === 'open' ? 'buy' : 'sell',
    qty: leg.qty,
    type: 'market',
    time_in_force: 'gtc',
  }));
};

// --- reading venue state ---------------------------------------------

// Direction may live in the sign of qty or in a side/direction
// field; either way a short comes out negative and is never flat.
export const signedQty = (position) => {
  const qty = asNumber(position?.qty);
  if (!Number.isFinite(qty)) return NaN;
  const direction = lower(position?.side ?? position?.direction);
  return qty > 0 && (direction === 'short' || direction === 'sell')
    ? -qty
    : qty;
};

export const isBindOrder = (order) =>
  typeof order?.client_order_id === 'string'
  && order.client_order_id.startsWith('mf1:');

export const isRaceOrder = (order) =>
  typeof order?.symbol === 'string' && RACE_SYMBOLS.has(order.symbol);

export const orderRemaining = (order) => {
  const qty = asNumber(order?.qty);
  if (!Number.isFinite(qty)) return NaN;
  const filled = asNumber(order?.filled_qty ?? 0);
  return qty - (Number.isFinite(filled) ? filled : 0);
};

// Unknown statuses count as still able to fill: with no cancel or
// reduce-only at the venue, assuming otherwise could stack a fresh
// sell on a live one and end up short.
export const isTerminalOrder = (order) => {
  if (DONE.has(lower(order?.status))) return true;
  const left = orderRemaining(order);
  return Number.isFinite(left) && left <= 0;
};

export const activeRaceOrders = (orders) => (orders ?? []).filter(
  (order) => isRaceOrder(order) && !isBindOrder(order) && !isTerminalOrder(order),
);

// An order can be finished by quantity while its status still says
// partially_filled; normalise that to a terminal word for records.
export const terminalStatusOf = (order) => {
  const status = lower(order?.status);
  return DONE.has(status) ? status : 'filled';
};

// --- journal reconciliation -------------------------------------------
//
// The journal records every send before it happens. An entry stops
// blocking only on authoritative venue proof that the order is
// finished: the venue list showing it terminal now, or a terminal
// snapshot stored when that was observed. Timeouts, accepted or
// pending replies, HTTP errors, and entries missing from the venue
// list all keep blocking flat checks, closes, and the next open.

export const journalEntryConfirmedTerminal = (id, entry, orders) => {
  if (DONE.has(lower(entry?.venue_terminal?.status))) return true;
  const venue = (orders ?? []).find((o) => o.client_order_id === id);
  return Boolean(venue) && isTerminalOrder(venue);
};

export const journalBlockers = (journal = {}, orders = [], options = {}) => {
  const { symbol = null, excludeIds = [] } = options;
  const excluded = new Set(excludeIds);
  const blockers = [];
  for (const [id, entry] of Object.entries(journal ?? {})) {
    if (excluded.has(id)) continue;
    const entrySymbol = entry?.order?.symbol;
    if (!RACE_SYMBOLS.has(entrySymbol)) continue;
    if (symbol && entrySymbol !== symbol) continue;
    if (journalEntryConfirmedTerminal(id, entry, orders)) continue;
    const venue = (orders ?? []).find((o) => o.client_order_id === id);
    blockers.push({
      client_order_id: id,
      symbol: entrySymbol,
      status: entry?.status ?? 'unknown',
      venue_status: venue ? (venue.status ?? 'unknown') : null,
      reason: venue
        ? 'venue still shows this order unfinished'
        : 'journaled order missing from venue list',
    });
  }
  return blockers;
};

// Merge a fresh venue list into the journal in place. Terminal
// sightings are snapshotted so they survive later list truncation;
// entries the venue does not show are left exactly as journaled.
export const reconcileJournal = (journal = {}, orders = [], now = new Date()) => {
  const venueById = new Map((orders ?? []).map((o) => [o.client_order_id, o]));
  for (const [id, entry] of Object.entries(journal ?? {})) {
    const venue = venueById.get(id);
    if (!venue) continue;
    entry.status = venue.status || entry.status || 'known';
    entry.filled_qty = venue.filled_qty ?? entry.filled_qty ?? null;
    if (isTerminalOrder(venue)) {
      entry.venue_terminal = {
        status: terminalStatusOf(venue),
        filled_qty: venue.filled_qty ?? null,
        confirmed_at: now.toISOString(),
      };
    }
  }
  return journalBlockers(journal, orders);
};

// What a POST /v1/orders reply actually proves. Only a terminal
// venue order object confirms completion; accepted/pending is
// known but unfinished; everything else is ambiguous and the
// journal entry must stay sent_unknown.
export const classifyPostResponse = (status, body, clientOrderId) => {
  if (status === 429 || status === 503) return { kind: 'retry', status };
  const order = body?.order;
  const idMatches = Boolean(order)
    && (order.client_order_id == null || order.client_order_id === clientOrderId);
  const usable = status >= 200 && status < 300 && idMatches
    && typeof order.status === 'string';
  if (usable) {
    return {
      kind: isTerminalOrder(order) ? 'terminal_confirmed' : 'nonterminal_known',
      status,
      venue_status: order.status,
      filled_qty: order.filled_qty ?? null,
    };
  }
  return {
    kind: 'ambiguous_unknown',
    status,
    code: body?.code ?? null,
    retryable: status >= 500,
  };
};

// --- fail-closed parsing ----------------------------------------------

// A list reply is only trusted when it is a complete items array.
// Observed venue behaviour: has_more=false means complete even if
// next_cursor still echoes a value; without that explicit false,
// any cursor/total hint of extra pages makes the list unusable.
export const parseListResponse = (status, body, what = 'list') => {
  if (status !== 200) throw new Error(`${what} answered HTTP ${status}`);
  if (!isRecord(body)) throw new Error(`${what} reply is not an object`);
  if (!Array.isArray(body.items)) throw new Error(`${what} reply lacks items`);
  const cursorHints = body.has_more !== false
    && [body.next_cursor, body.next].some((v) => v != null && v !== '');
  const totalHints = ['total', 'total_count'].some((key) => {
    const total = asNumber(body[key]);
    return Number.isFinite(total) && total > body.items.length;
  });
  if (body.has_more === true || cursorHints || totalHints) {
    throw new Error(`${what} looks paginated (${body.items.length} items shown)`);
  }
  for (const item of body.items) {
    if (!isRecord(item)) throw new Error(`${what} contains a malformed item`);
  }
  return body.items;
};

// A damaged journal may hide unreconciled sends, so it throws for
// manual review instead of being quietly reset to empty.
export const parseJournalState = (text) => {
  let state;
  try {
    state = JSON.parse(text);
  } catch {
    throw new Error('journal file is not valid JSON');
  }
  if (!isRecord(state) || !isRecord(state.journal)) {
    throw new Error('journal file has no journal object');
  }
  for (const [id, entry] of Object.entries(state.journal)) {
    const sound = isRecord(entry) && isRecord(entry.order)
      && typeof entry.order.symbol === 'string'
      && typeof entry.status === 'string';
    if (!sound) throw new Error(`journal entry ${id} is malformed`);
  }
  return state;
};

// --- flat / blockers / exposure ----------------------------------------

// Flat needs all three: zero signed positions, no race order that
// can still fill, and no journaled order lacking terminal proof.
// The resting bind order is reported separately, never a blocker.
export const assessFlat = (positions, orders, journal = {}) => {
  const nonzero = [];
  for (const position of positions ?? []) {
    const signed = signedQty(position);
    if (!Number.isFinite(signed) || signed !== 0) {
      nonzero.push({ symbol: position.symbol, qty: position.qty, signed });
    }
  }
  const active = activeRaceOrders(orders);
  const bind = (orders ?? []).filter(isBindOrder);
  const journalPending = journalBlockers(journal, orders);
  return {
    flat: nonzero.length === 0 && active.length === 0 && journalPending.length === 0,
    nonzero,
    active,
    bind,
    journalPending,
  };
};

// Everything that makes a fresh sell for one symbol unsafe, from
// both the venue list and the journal, deduplicated by order id.
export const closeBlockers = (symbol, orders, journal = {}) => {
  const byId = new Map();
  for (const order of activeRaceOrders(orders)) {
    if (order.symbol === symbol) byId.set(order.client_order_id, order);
  }
  for (const blocker of journalBlockers(journal, orders, { symbol })) {
    if (!byId.has(blocker.client_order_id)) byId.set(blocker.client_order_id, blocker);
  }
  return [...byId.values()];
};

// Dollar exposure already on the books (positions plus orders that
// can still fill) at live mids, so a restart cannot stack a second
// basket on top of the first.
export const existingExposureUsd = (positions, orders, prices) => {
  const bySymbol = {};
  let total = 0;
  const add = (symbol, qty) => {
    const mid = asNumber(prices?.[symbol]);
    if (!Number.isFinite(mid) || mid <= 0 || !Number.isFinite(qty)) return;
    const usd = Math.abs(qty) * mid;
    total += usd;
    bySymbol[symbol] = (bySymbol[symbol] ?? 0) + usd;
  };
  for (const position of positions ?? []) add(position.symbol, signedQty(position));
  for (const order of activeRaceOrders(orders)) add(order.symbol, orderRemaining(order));
  return { total, bySymbol };
};

// --- close planning -----------------------------------------------------

// Long holdings by symbol, exact quantities as strings. Shorts are
// deliberately absent: they are a manual-review state, not a sell.
const heldLongs = (positions) => {
  const held = new Map();
  for (const position of positions ?? []) {
    if (signedQty(position) > 0) {
      held.set(position.symbol, String(Math.abs(asNumber(position.qty))));
    }
  }
  return held;
};

// Sells mirror the planned close ids but carry the held quantity,
// so a partial buy fill is closed exactly, never oversold.
export const planCloseOrders = (commit8, sessionDate, positions) => {
  const held = heldLongs(positions);
  return planOrders('close', commit8, sessionDate)
    .filter((order) => held.has(order.symbol))
    .map((order) => ({ ...order, qty: held.get(order.symbol) }));
};

// Emergency flatten uses sequence numbers from 201 upward (round
// r starts at 100 + r*100), clear of the 36 planned ids, and again
// sells only the exact long quantity held.
export const planEmergencyClose = (commit8, sessionDate, positions, round = 1) => {
  const held = heldLongs(positions);
  const dayOffset = sessionIndex(sessionDate) * 3;
  return BASKET
    .filter((leg) => held.has(leg.symbol))
    .map((leg, offset) => ({
      client_order_id: tag(commit8, 100 + round * 100 + dayOffset + offset + 1),
      symbol: leg.symbol,
      asset_class: 'crypto',
      side: 'sell',
      qty: held.get(leg.symbol),
      type: 'market',
      time_in_force: 'gtc',
    }));
};

// Which legs may open at current mids. An unpriced leg, a leg over
// its $2,500 cap counting existing exposure, or a leg that would
// push the basket past $6,000 total is skipped, never resized.
export const legsWithinCap = (prices, existing = { total: 0, bySymbol: {} }) => {
  const allowed = [];
  let runningTotal = asNumber(existing?.total) || 0;
  for (const leg of BASKET) {
    const mid = asNumber(prices?.[leg.symbol]);
    if (!Number.isFinite(mid) || mid <= 0) continue;
    const notional = mid * asNumber(leg.qty);
    const alreadyOnLeg = asNumber(existing?.bySymbol?.[leg.symbol]) || 0;
    if (alreadyOnLeg + notional > MAX_LEG_NOTIONAL_USD) continue;
    if (runningTotal + notional > MAX_TOTAL_NOTIONAL_USD) continue;
    runningTotal += notional;
    allowed.push(leg.symbol);
  }
  return allowed;
};

// --- timing guards --------------------------------------------------------

export const utcParts = (now = new Date()) => ({
  date: now.toISOString().slice(0, 10),
  minutes: now.getUTCHours() * 60 + now.getUTCMinutes(),
});

// Live trading only inside the planned windows on a race day:
// buys 02:00-10:00 UTC, sells 14:00-23:00 UTC. Null means allowed.
export const windowBlockReason = (phase, now = new Date()) => {
  const { date, minutes } = utcParts(now);
  if (!SESSIONS.includes(date)) return `${date} UTC is not a race day`;
  if (phase === 'open' && (minutes < 120 || minutes > 600)) {
    return `buys run 02:00-10:00 UTC; it is minute ${minutes} on ${date}`;
  }
  if (phase === 'close' && (minutes < 840 || minutes >= 1380)) {
    return `sells run 14:00-23:00 UTC; it is minute ${minutes} on ${date}`;
  }
  return null;
};

// A live --session must name today (UTC); a stale cron argument
// must never trade another day's plan.
export const sessionArgError = (sessionArg, now = new Date()) => {
  if (!sessionArg) return null;
  const today = utcParts(now).date;
  return sessionArg === today
    ? null
    : `--session ${sessionArg} does not match today ${today} UTC`;
};
