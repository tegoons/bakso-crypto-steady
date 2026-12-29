// Bakso Crypto Steady — conservative paper crypto spot strategy.
// Goal: MPPM(gamma=10) > 0 with >=10 tagged fills in the
// predicted-crypto-week-02 window, not maximum return. Spot only
// (BTC-USD/ETH-USD/SOL-USD, asset_class crypto): paid in full, no
// leverage, no funding, no liquidation path, sell only what is
// held. Small fixed-qty long basket (~4-5% of $100k paper equity),
// daily round trips inside one UTC day (splits are UTC calendar
// days), flat every night and ~8 hours before the
// 2027-01-04T21:54Z deadline. Race window opened 2026-12-28T21:54Z;
// days before the first trade count as flat splits, so the plan
// uses the six remaining UTC days 30 Dec - 4 Jan, 6 tagged orders
// a day = 36 planned orders (min 10 fills). Per-leg and total
// notional caps use live Kraken mids; an over-cap or unpriced leg
// is skipped, never resized upward. The resting bind order shares
// the BTC-USD symbol but is excluded everywhere by its mf1: nonce.

export const BASKET = [
  { symbol: 'BTC-USD', qty: '0.03' },
  { symbol: 'ETH-USD', qty: '1' },
  { symbol: 'SOL-USD', qty: '25' },
];
export const MAX_LEG_NOTIONAL_USD = 2500;
export const MAX_EXPOSURE_PCT = 8;
export const MAX_TOTAL_NOTIONAL_USD = 6000; // 6% of $100k paper equity
export const MIN_WINDOW_FILLS = 10;
export const MIN_TAGGED_SHARE = 0.8;

export const SESSION_PLAN = [
  { date: '2026-12-30', openUtc: '02:00', closeUtc: '14:00', openWib: '2026-12-30 09:00', closeWib: '2026-12-30 21:00' },
  { date: '2026-12-31', openUtc: '02:00', closeUtc: '14:00', openWib: '2026-12-31 09:00', closeWib: '2026-12-31 21:00' },
  { date: '2027-01-01', openUtc: '02:00', closeUtc: '14:00', openWib: '2027-01-01 09:00', closeWib: '2027-01-01 21:00' },
  { date: '2027-01-02', openUtc: '02:00', closeUtc: '14:00', openWib: '2027-01-02 09:00', closeWib: '2027-01-02 21:00' },
  { date: '2027-01-03', openUtc: '02:00', closeUtc: '14:00', openWib: '2027-01-03 09:00', closeWib: '2027-01-03 21:00' },
  { date: '2027-01-04', openUtc: '02:00', closeUtc: '14:00', openWib: '2027-01-04 09:00', closeWib: '2027-01-04 21:00' },
];
export const SESSIONS = SESSION_PLAN.map((s) => s.date);
export const ENTRIES_CLOSE_UTC = '2027-01-04T21:54:00.000Z';
export const ENTRIES_CLOSE_WIB = '2027-01-05 04:54 WIB';

export function tag(commit8, n) {
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('commit8 must be 8 hex chars');
  if (!Number.isInteger(n) || n < 1) throw new Error('n must be a positive integer');
  return `mf1.${commit8}.${n}`;
}

// Deterministic order numbers: session i uses n = i*6+1..i*6+6
// (open legs +1..+3, close legs +4..+6). A restart therefore rebuilds
// exactly the same client_order_ids, and predicted.gg answers a retry
// with the same id as the first order instead of duplicating it.
export function sessionIndex(dateUtc) {
  const i = SESSIONS.indexOf(dateUtc);
  if (i < 0) throw new Error(`not a race session: ${dateUtc}`);
  return i;
}

export function planOrders(phase, commit8, sessionDate) {
  if (phase !== 'open' && phase !== 'close') throw new Error('phase open|close');
  const i = sessionIndex(sessionDate);
  const startN = i * 6 + (phase === 'open' ? 1 : 4);
  const side = phase === 'open' ? 'buy' : 'sell';
  return BASKET.map((leg, j) => ({
    client_order_id: tag(commit8, startN + j),
    symbol: leg.symbol,
    asset_class: 'crypto',
    side,
    qty: leg.qty,
    type: 'market',
    time_in_force: 'gtc',
  }));
}

// Signed position qty per venue schema: qty may already be signed, or
// side may carry direction ('short'/'sell' with positive qty = short).
// A negative result is a short and is NEVER flat.
export function signedQty(p) {
  const q = Number(p?.qty);
  if (!Number.isFinite(q)) return NaN;
  const side = String(p?.side ?? p?.direction ?? '').toLowerCase();
  if ((side === 'short' || side === 'sell') && q > 0) return -q;
  return q;
}

export function isBindOrder(o) {
  return typeof o?.client_order_id === 'string' && o.client_order_id.startsWith('mf1:');
}
const RACE_SYMBOLS = new Set(BASKET.map((l) => l.symbol));
export function isRaceOrder(o) {
  return typeof o?.symbol === 'string' && RACE_SYMBOLS.has(o.symbol);
}
const TERMINAL_STATUSES = new Set([
  'filled', 'cancelled', 'canceled', 'rejected', 'expired', 'failed', 'closed',
]);
export function orderRemaining(o) {
  const qty = Number(o?.qty);
  const filled = Number(o?.filled_qty ?? 0);
  if (!Number.isFinite(qty)) return NaN;
  return qty - (Number.isFinite(filled) ? filled : 0);
}
// Unknown/non-terminal status is treated as still able to fill: the
// venue has no cancel or reduce-only, so a fresh opposite order sent
// while one is pending could overshoot into a short.
export function isTerminalOrder(o) {
  if (TERMINAL_STATUSES.has(String(o?.status ?? '').toLowerCase())) return true;
  const rem = orderRemaining(o);
  return Number.isFinite(rem) && rem <= 0;
}
export function activeRaceOrders(orders) {
  return (orders || []).filter((o) => isRaceOrder(o) && !isBindOrder(o) && !isTerminalOrder(o));
}
// --- Journal reconciliation, fail-closed ---
// A journaled race order is ONLY cleared by authoritative venue
// confirmation of a terminal state for that exact client_order_id:
// either the venue order list currently shows it terminal, or a
// terminal venue snapshot was recorded in the journal when observed
// (venue_terminal). Everything else blocks flat, a fresh close, and
// the next session's open: sent_unknown (POST timeout), accepted /
// pending / partially_filled, an HTTP error code, a venue order that
// is present but non-terminal, and a journaled order the venue list
// does not show at all (it may appear and fill later). An ambiguous
// outcome is never rewritten into a "known safe" status.
// Normalize a terminal venue order to a terminal status word (an
// order can be terminal by remaining qty <= 0 while its status still
// reads partially_filled).
export function terminalStatusOf(order) {
  const s = String(order?.status ?? '').toLowerCase();
  return TERMINAL_STATUSES.has(s) ? s : 'filled';
}
export function journalEntryConfirmedTerminal(id, entry, orders) {
  if (entry?.venue_terminal && TERMINAL_STATUSES.has(
    String(entry.venue_terminal.status ?? '').toLowerCase())) return true;
  const venue = (orders || []).find((o) => o.client_order_id === id);
  return !!venue && isTerminalOrder(venue);
}
export function journalBlockers(journal = {}, orders = [], { symbol = null, excludeIds = [] } = {}) {
  const exclude = new Set(excludeIds);
  const blockers = [];
  for (const [id, entry] of Object.entries(journal || {})) {
    if (exclude.has(id)) continue;
    const sym = entry?.order?.symbol;
    if (!isRaceOrder({ symbol: sym })) continue; // bind not journaled here
    if (symbol && sym !== symbol) continue;
    if (journalEntryConfirmedTerminal(id, entry, orders)) continue;
    const venue = (orders || []).find((o) => o.client_order_id === id);
    blockers.push({
      client_order_id: id,
      symbol: sym,
      status: entry?.status ?? 'unknown',
      venue_status: venue ? (venue.status ?? 'unknown') : null, // null = not in venue list
      reason: venue ? 'venue order non-terminal' : 'journaled order absent from venue list',
    });
  }
  return blockers;
}
// Fold a venue order list into the journal: record terminal snapshots
// (authoritative confirmation that survives later list truncation),
// mirror non-terminal venue statuses, and NEVER clear an entry the
// venue does not show. Returns the remaining blockers.
export function reconcileJournal(journal = {}, orders = [], now = new Date()) {
  const byId = new Map((orders || []).map((o) => [o.client_order_id, o]));
  for (const [id, entry] of Object.entries(journal || {})) {
    const venue = byId.get(id);
    if (!venue) continue; // absent: stays exactly as journaled, still blocking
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
}
// Classify a POST /v1/orders response. Only a venue order object with
// a terminal status is authoritative confirmation. Accepted/pending
// is known-but-non-terminal (still blocking until the venue list
// shows it terminal). Anything else (5xx, bare error code, malformed
// body) is ambiguous: the journal entry must stay sent_unknown.
export function classifyPostResponse(status, body, clientOrderId) {
  if (status === 429 || status === 503) return { kind: 'retry', status };
  const order = body?.order;
  const idOk = order && (order.client_order_id == null
    || order.client_order_id === clientOrderId);
  if (status >= 200 && status < 300 && idOk && typeof order.status === 'string') {
    if (isTerminalOrder(order)) {
      return { kind: 'terminal_confirmed', status, venue_status: order.status, filled_qty: order.filled_qty ?? null };
    }
    return { kind: 'nonterminal_known', status, venue_status: order.status, filled_qty: order.filled_qty ?? null };
  }
  return {
    kind: 'ambiguous_unknown', status,
    code: body?.code ?? null,
    retryable: status >= 500, // same-id retry is idempotent; 4xx will not change
  };
}
// Validate a venue list response fail-closed: HTTP 200 alone is not
// proof of an empty list. Missing/non-array items, malformed items,
// or pagination metadata saying more pages exist all throw, so the
// caller HOLDs instead of treating unknown as empty.
export function parseListResponse(status, body, what = 'list') {
  if (status !== 200) throw new Error(`${what} HTTP ${status}`);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new Error(`${what} response is not an object`);
  }
  if (!Array.isArray(body.items)) throw new Error(`${what} response has no items array`);
  // Venue semantics (observed live 28 Dec 2026): has_more=false is
  // authoritative for a complete list even when next_cursor is still
  // present (it echoes the item count). Only when has_more is not
  // explicitly false do cursor/next fields indicate more pages.
  const more = body.has_more === true
    || (body.has_more !== false && body.next_cursor != null && body.next_cursor !== '')
    || (body.has_more !== false && body.next != null && body.next !== '')
    || (Number.isFinite(Number(body.total)) && Number(body.total) > body.items.length)
    || (Number.isFinite(Number(body.total_count)) && Number(body.total_count) > body.items.length);
  if (more) throw new Error(`${what} pagination incomplete (${body.items.length} items, more pages indicated)`);
  for (const item of body.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${what} item is not an object`);
    }
  }
  return body.items;
}
// Parse + validate the on-disk journal state fail-closed: a corrupt
// or malformed journal throws (caller HOLDs), it is never silently
// reset to empty, which would erase unreconciled sends.
export function parseJournalState(text) {
  let state;
  try { state = JSON.parse(text); } catch { throw new Error('journal state is not valid JSON'); }
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new Error('journal state is not an object');
  }
  if (!state.journal || typeof state.journal !== 'object' || Array.isArray(state.journal)) {
    throw new Error('journal state has no journal object');
  }
  for (const [id, entry] of Object.entries(state.journal)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || !entry.order || typeof entry.order !== 'object'
      || typeof entry.order.symbol !== 'string'
      || typeof entry.status !== 'string') {
      throw new Error(`journal entry ${id} is malformed`);
    }
  }
  return state;
}

// Flat means: every position signed qty is exactly zero AND no race
// order can still fill later AND no journaled race order is without
// authoritative venue terminal confirmation. The official resting
// bind order (mf1: nonce, spot, never fills) is tracked separately,
// not a flat blocker.
export function assessFlat(positions, orders, journal = {}) {
  const nonzero = [];
  for (const p of positions || []) {
    const q = signedQty(p);
    if (!Number.isFinite(q) || q !== 0) nonzero.push({ symbol: p.symbol, qty: p.qty, signed: q });
  }
  const active = activeRaceOrders(orders);
  const bind = (orders || []).filter(isBindOrder);
  const journalPending = journalBlockers(journal, orders);
  return {
    flat: nonzero.length === 0 && active.length === 0 && journalPending.length === 0,
    nonzero, active, bind, journalPending,
  };
}
// A new close/emergency sell for a symbol is only safe when no race
// order for that symbol is pending/partial/unknown and no journaled
// send for that symbol lacks venue terminal confirmation (whatever
// status the journal recorded: sent_unknown, accepted, pending, or
// an HTTP error).
export function closeBlockers(symbol, orders, journal = {}) {
  const byId = new Map();
  for (const o of activeRaceOrders(orders).filter((x) => x.symbol === symbol)) {
    byId.set(o.client_order_id, o);
  }
  for (const b of journalBlockers(journal, orders, { symbol })) {
    if (!byId.has(b.client_order_id)) byId.set(b.client_order_id, b);
  }
  return [...byId.values()];
}
// Existing exposure (positions + still-fillable orders) at live mids,
// so a restart cannot stack a fresh basket on top of an old one.
export function existingExposureUsd(positions, orders, prices) {
  let total = 0;
  const bySymbol = {};
  const add = (symbol, qty) => {
    const mid = Number(prices?.[symbol]);
    if (!Number.isFinite(mid) || mid <= 0 || !Number.isFinite(qty)) return;
    const usd = Math.abs(qty) * mid;
    total += usd;
    bySymbol[symbol] = (bySymbol[symbol] || 0) + usd;
  };
  for (const p of positions || []) add(p.symbol, signedQty(p));
  for (const o of activeRaceOrders(orders)) add(o.symbol, orderRemaining(o));
  return { total, bySymbol };
}

// Close orders must sell exactly what is held (partial fills included),
// never the planned qty blindly. Only long (signed qty > 0) legs are
// sold; a short leg is a HOLD/manual-review state for the caller.
export function planCloseOrders(commit8, sessionDate, positions) {
  const held = new Map();
  for (const p of positions || []) {
    const q = signedQty(p);
    if (Number.isFinite(q) && q > 0) held.set(p.symbol, String(Math.abs(Number(p.qty))));
  }
  return planOrders('close', commit8, sessionDate)
    .filter((o) => held.has(o.symbol))
    .map((o) => ({ ...o, qty: held.get(o.symbol) }));
}

// Per-leg notional cap using live mids: returns the legs allowed to
// open. A leg with no price or notional above the cap is skipped,
// never resized upward.
export function legsWithinCap(prices, existing = { total: 0, bySymbol: {} }) {
  const allowed = [];
  let total = Number(existing?.total) || 0; // restart: old exposure counts
  for (const leg of BASKET) {
    const mid = Number(prices?.[leg.symbol]);
    const notional = mid * Number(leg.qty);
    const legExisting = Number(existing?.bySymbol?.[leg.symbol]) || 0;
    if (!Number.isFinite(mid) || mid <= 0 || legExisting + notional > MAX_LEG_NOTIONAL_USD) continue;
    if (total + notional > MAX_TOTAL_NOTIONAL_USD) continue; // total cap
    total += notional;
    allowed.push(leg.symbol);
  }
  return allowed;
}

// Emergency flatten: ONLY after every earlier order for the symbol is
// terminal (caller enforces via closeBlockers + wait-for-terminal; a
// fresh sell while an old sell is pending/partial could fill twice and
// open a short, and the venue has no cancel/reduce-only). Fresh tagged
// ids (n >= 101) sell exactly the long held qty; shorts are never sold.
export function planEmergencyClose(commit8, sessionDate, positions, round = 1) {
  const i = sessionIndex(sessionDate);
  const held = new Map();
  for (const p of positions || []) {
    const q = signedQty(p);
    if (Number.isFinite(q) && q > 0) held.set(p.symbol, String(Math.abs(Number(p.qty))));
  }
  return BASKET.filter((leg) => held.has(leg.symbol)).map((leg, j) => ({
    client_order_id: tag(commit8, 100 + round * 100 + i * 3 + j + 1),
    symbol: leg.symbol,
    asset_class: 'crypto',
    side: 'sell',
    qty: held.get(leg.symbol),
    type: 'market',
    time_in_force: 'gtc',
  }));
}

export function utcParts(now = new Date()) {
  const iso = now.toISOString();
  return {
    date: iso.slice(0, 10),
    minutes: now.getUTCHours() * 60 + now.getUTCMinutes(),
  };
}

// Live guard: open only in the planned morning UTC window, close only
// in the afternoon UTC window, same UTC race day, always before the
// 23:48 UTC deadline. Returns null when allowed, else the reason.
export function windowBlockReason(phase, now = new Date()) {
  const { date, minutes } = utcParts(now);
  if (!SESSIONS.includes(date)) return `not a race session (${date} UTC)`;
  if (phase === 'open' && (minutes < 2 * 60 || minutes > 10 * 60)) {
    return `open window is 02:00-10:00 UTC, now ${date} minute ${minutes} UTC`;
  }
  if (phase === 'close' && (minutes < 14 * 60 || minutes >= 23 * 60)) {
    return `close window is 14:00-23:00 UTC, now ${date} minute ${minutes} UTC`;
  }
  return null;
}

// Live --session must be today's UTC date: a stale/wrong session arg
// from cron must never trade a different day's plan.
export function sessionArgError(sessionArg, now = new Date()) {
  if (!sessionArg) return null;
  const today = utcParts(now).date;
  return sessionArg === today ? null
    : `--session ${sessionArg} != today ${today} UTC`;
}
