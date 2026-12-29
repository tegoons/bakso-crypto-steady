#!/usr/bin/env node
// Bakso Crypto Steady runner.
//
//   node bot.mjs <open|close> [--dry-run] [--session YYYY-MM-DD]
//
// Opens the spot basket in the morning and closes it in the
// evening (09:00 / 21:00 WIB) on each race day. The API key comes
// from PREDICTED_API_KEY or ../agent-credentials.json; it is never
// printed or committed. Every send and receipt is appended to
// ../logs/orders.jsonl, and the send journal lives in ../state.json.
//
// The safety posture is conservative throughout:
//   * one runner at a time via ../bot.lock (a live holder means
//     this process exits HOLD 5 without trading);
//   * deterministic order ids plus a journal written before each
//     send, reconciled against the venue list on every run;
//   * no fresh sell while an earlier order for that symbol might
//     still fill — the venue offers no cancel or reduce-only, so
//     stacking sells could overshoot into a short. Instead the
//     bot waits for terminal status, then HOLDs (exit 6);
//   * ambiguity is never upgraded to "probably fine": a timeout,
//     an accepted-but-unfinished reply, an HTTP error, or a
//     journaled order missing from the venue list all block flat
//     checks, closes, and the next open until the venue confirms
//     a terminal state for that exact id;
//   * a short position is not flat and is never sold further; the
//     resting mf1: bind order is tracked separately by nonce;
//   * corrupt journal files and incomplete venue lists HOLD
//     rather than reading as empty;
//   * live runs stay inside the planned UTC windows, --session
//     must be today (UTC), requests time out, and the whole run
//     has a hard cutoff. Open caps count existing exposure.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  BASKET, activeRaceOrders, assessFlat, classifyPostResponse,
  closeBlockers, existingExposureUsd, journalBlockers, legsWithinCap,
  parseJournalState, parseListResponse, planCloseOrders,
  planEmergencyClose, planOrders, reconcileJournal, sessionArgError,
  signedQty, terminalStatusOf, utcParts, windowBlockReason,
} from './strategy.mjs';
import { acquireLock } from './runner.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PARENT = path.dirname(HERE);
const CFG = {
  venueBase: 'https://api.predicted.gg',
  requestTimeoutMs: 10_000,
  settleWaitMs: 120_000,
  pollMs: 5_000,
  hardCutoffMs: 10 * 60_000,
  logFile: path.join(PARENT, 'logs', 'orders.jsonl'),
  stateFile: path.join(PARENT, 'state.json'),
  lockFile: path.join(PARENT, 'bot.lock'),
  credentialsFile: path.join(PARENT, 'agent-credentials.json'),
};
const bootTime = Date.now();
const overCutoff = () => Date.now() - bootTime > CFG.hardCutoffMs;
const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// --- arguments -------------------------------------------------------

const args = process.argv.slice(2);
const phase = args[0];
const dryRun = args.includes('--dry-run');
const sessionFlagAt = args.indexOf('--session');
const sessionArg = sessionFlagAt >= 0 ? args[sessionFlagAt + 1] : null;

if (phase !== 'open' && phase !== 'close') {
  console.error('usage: bot.mjs <open|close> [--dry-run] [--session YYYY-MM-DD]');
  process.exit(2);
}

const frozenCommit = () => {
  if (process.env.COMMIT8) return process.env.COMMIT8;
  try {
    return execSync('git rev-parse --short=8 HEAD', { cwd: HERE })
      .toString().trim();
  } catch {
    return '00000000';
  }
};
let commit8 = frozenCommit();
if (!/^[0-9a-f]{8}$/.test(commit8) || commit8 === '00000000') {
  if (!dryRun) {
    console.error('COMMIT8 must name the frozen commit (8 hex, non-zero)');
    process.exit(2);
  }
  commit8 = 'abcd1234'; // dry-run only; nothing is ever sent with it
}

const sessionDate = sessionArg ?? utcParts().date;
const planned = planOrders(phase, commit8, sessionDate);
console.log(JSON.stringify(
  { phase, sessionDate, commit8, dry: dryRun, planned }, null, 2,
));
if (dryRun) process.exit(0);

for (const problem of [sessionArgError(sessionArg), windowBlockReason(phase)]) {
  if (problem) {
    console.error(`blocked: ${problem}`);
    process.exit(3);
  }
}

// --- lock, credentials, journal ---------------------------------------

fs.mkdirSync(path.dirname(CFG.logFile), { recursive: true });
const lock = acquireLock(CFG.lockFile);
if (!lock.ok) {
  console.error(
    `HOLD: lock held by pid ${lock.holder?.pid ?? '?'} `
    + `since ${lock.holder?.started_at ?? '?'}; not trading`,
  );
  process.exit(5);
}
process.on('exit', () => lock.release());

const apiKey = process.env.PREDICTED_API_KEY
  ?? JSON.parse(fs.readFileSync(CFG.credentialsFile, 'utf8')).api_key;
const authHeaders = {
  Authorization: `Bearer ${apiKey}`,
  'Content-Type': 'application/json',
};

const appendLog = (record) => {
  fs.appendFileSync(
    CFG.logFile,
    `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`,
  );
};

// Exit 6: state is unknown or unsafe; a human looks before the
// next order goes out.
const holdForReview = (reason, detail) => {
  appendLog({ event: 'hold_manual_review', phase, sessionDate, reason, detail });
  console.error(`HOLD manual review: ${reason}`, detail ?? '');
  process.exit(6);
};

const readJournal = () => {
  if (!fs.existsSync(CFG.stateFile)) return { journal: {} };
  try {
    return parseJournalState(fs.readFileSync(CFG.stateFile, 'utf8'));
  } catch (err) {
    // Never reset a damaged journal: it may be hiding sends that
    // were never reconciled.
    return holdForReview('journal unreadable; left untouched', String(err));
  }
};
const state = readJournal();
const persistJournal = () => {
  const scratch = `${CFG.stateFile}.tmp`;
  fs.writeFileSync(scratch, JSON.stringify(state, null, 2));
  fs.renameSync(scratch, CFG.stateFile);
};

// --- venue access -------------------------------------------------------

const venueCall = async (route, options = {}) => {
  const response = await fetch(CFG.venueBase + route, {
    headers: authHeaders,
    signal: AbortSignal.timeout(CFG.requestTimeoutMs),
    ...options,
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 500) }; }
  return {
    status: response.status,
    body,
    retryAfter: response.headers.get('retry-after'),
  };
};

// Lists are trusted only when complete and well-formed; anything
// else HOLDs, because an order the list omits may still fill.
const venueList = async (route, label, requiredFields) => {
  let reply;
  try {
    reply = await venueCall(route);
  } catch (err) {
    holdForReview(`${label} request failed; venue state unknown`, String(err));
  }
  let items;
  try {
    items = parseListResponse(reply.status, reply.body, label);
  } catch (err) {
    holdForReview(
      `${label} reply invalid or incomplete; not read as empty`,
      `${String(err)} body=${JSON.stringify(reply.body).slice(0, 300)}`,
    );
  }
  for (const item of items) {
    for (const field of requiredFields) {
      if (typeof item[field] !== 'string' || item[field] === '') {
        holdForReview(`${label} item lacks ${field}; state unknown`, item);
      }
    }
  }
  return items;
};
const fetchOrders = () => venueList('/v1/orders', 'list orders', ['client_order_id', 'symbol']);
const fetchPositions = () => venueList('/v1/positions', 'list positions', ['symbol']);

// Poll until nothing race-related can still fill and every
// journaled send has terminal proof, or the wait/cutoff expires.
// Each poll also reconciles ids that appeared late at the venue.
const waitUntilSettled = async () => {
  const giveUpAt = Date.now() + CFG.settleWaitMs;
  let orders = await fetchOrders();
  reconcileJournal(state.journal, orders);
  persistJournal();
  const unsettled = () => activeRaceOrders(orders).length > 0
    || journalBlockers(state.journal, orders).length > 0;
  while (unsettled() && Date.now() <= giveUpAt && !overCutoff()) {
    await pause(CFG.pollMs);
    orders = await fetchOrders();
    reconcileJournal(state.journal, orders);
    persistJournal();
  }
  return orders;
};

// --- sending --------------------------------------------------------------

const dispatch = async (order, journalPhase) => {
  const prior = state.journal[order.client_order_id];
  if (prior?.venue_terminal) {
    appendLog({
      event: 'send_skipped_venue_terminal',
      phase: journalPhase, sessionDate,
      client_order_id: order.client_order_id,
    });
    return true;
  }
  // Journal first: a crash after this point is recoverable,
  // because the restart will reconcile this exact id.
  state.journal[order.client_order_id] = {
    phase: journalPhase,
    sessionDate,
    order,
    status: 'sent_unknown',
    sent_at: new Date().toISOString(),
  };
  persistJournal();

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (overCutoff()) holdForReview('hard cutoff during send', order.client_order_id);
    try {
      const reply = await venueCall('/v1/orders', {
        method: 'POST',
        body: JSON.stringify(order),
      });
      appendLog({
        event: 'order', phase: journalPhase, sessionDate,
        http: reply.status, attempt, order, response: reply.body,
      });
      console.log(
        order.client_order_id, order.symbol, order.side, reply.status,
        reply.body?.order?.status || reply.body?.code || '',
      );
      const verdict = classifyPostResponse(reply.status, reply.body, order.client_order_id);
      if (verdict.kind === 'retry') {
        const waitSec = Math.min(30, Number(reply.retryAfter) || attempt * 2);
        await pause(waitSec * 1000);
        continue; // same id: the venue deduplicates the retry
      }
      const entry = state.journal[order.client_order_id];
      entry.last_http = reply.status;
      entry.last_code = verdict.code ?? null;
      if (verdict.kind === 'terminal_confirmed') {
        entry.status = verdict.venue_status;
        entry.filled_qty = verdict.filled_qty;
        entry.venue_terminal = {
          status: terminalStatusOf(reply.body.order),
          filled_qty: verdict.filled_qty,
          confirmed_at: new Date().toISOString(),
        };
        persistJournal();
        return true;
      }
      if (verdict.kind === 'nonterminal_known') {
        // Accepted but unfinished: recorded as such, still
        // blocking until the venue list shows it terminal.
        entry.status = verdict.venue_status;
        entry.filled_qty = verdict.filled_qty;
        persistJournal();
        return true;
      }
      // Ambiguous outcome: the order may exist. The journal stays
      // sent_unknown; only a same-id retry that could change the
      // answer (5xx) is attempted.
      entry.status = 'sent_unknown';
      persistJournal();
      if (verdict.retryable && attempt < 3) {
        await pause(attempt * 2000);
        continue;
      }
      console.error(
        order.client_order_id,
        `ambiguous POST outcome (http ${reply.status}); journal stays `
        + 'sent_unknown and blocks flat/close/next open',
      );
      return false;
    } catch (err) {
      appendLog({
        event: 'order_error', phase: journalPhase, sessionDate,
        attempt, order, error: String(err),
      });
      console.error(order.client_order_id, 'request failed/timeout, retrying same id', String(err));
      await pause(attempt * 2000);
    }
  }
  console.error(
    order.client_order_id,
    'still unconfirmed after retries; journal kept, no fresh order for this symbol',
  );
  return false;
};

// --- price check for opens -------------------------------------------------

// Kraken public mids, the starter kit's price source. A failed
// lookup leaves legs unpriced, and unpriced legs are skipped.
const krakenMids = async () => {
  const pairs = BASKET.map((leg) => leg.symbol.replace('-', '/'));
  const url = 'https://api.kraken.com/0/public/Ticker'
    + `?pair=${encodeURIComponent(pairs.join(','))}&assetVersion=1`;
  const ticker = await fetch(url, {
    signal: AbortSignal.timeout(CFG.requestTimeoutMs),
  }).then((r) => r.json()).catch(() => null);
  const mids = {};
  for (const leg of BASKET) {
    const row = ticker?.result?.[leg.symbol.replace('-', '/')];
    const ask = Number(row?.a?.[0]);
    const bid = Number(row?.b?.[0]);
    if (ask > 0 && bid > 0) mids[leg.symbol] = (ask + bid) / 2;
  }
  return mids;
};

// --- main flow ---------------------------------------------------------------

const run = async () => {
  // Preflight: reconcile whatever earlier runs left unconfirmed.
  let venueOrders = await fetchOrders();
  const preflight = reconcileJournal(state.journal, venueOrders);
  persistJournal();
  if (preflight.length > 0) {
    appendLog({ event: 'journal_blockers_preflight', phase, sessionDate, blockers: preflight });
  }
  const venueIds = new Set(venueOrders.map((o) => o.client_order_id));
  let positions = await fetchPositions();
  let toSend;

  if (phase === 'open') {
    const plannedIds = planned.map((o) => o.client_order_id);
    // Older unconfirmed sends block this open. Today's own ids are
    // exempt here so a same-id retry can reconcile them; the
    // post-run check still HOLDs if they end unconfirmed.
    const staleJournal = journalBlockers(
      state.journal, venueOrders, { excludeIds: plannedIds },
    );
    if (staleJournal.length > 0) {
      holdForReview('earlier journaled order lacks terminal proof before open', staleJournal);
    }
    const staleActive = activeRaceOrders(venueOrders)
      .filter((o) => !plannedIds.includes(o.client_order_id));
    if (staleActive.length > 0) {
      holdForReview('active race order before open', staleActive);
    }
    const alreadySent = planned.filter((o) => venueIds.has(o.client_order_id));
    if (alreadySent.length === planned.length) {
      venueOrders = await waitUntilSettled();
      const pending = journalBlockers(state.journal, venueOrders);
      if (pending.length > 0) {
        holdForReview('open already sent but not confirmed terminal', pending);
      }
      console.log('open already sent and confirmed terminal; nothing to do');
      return;
    }
    const nonzero = positions.filter((p) => signedQty(p) !== 0);
    if (nonzero.length > 0 && alreadySent.length === 0) {
      holdForReview('nonzero position before open (long or short)', nonzero);
    }
    toSend = planned.filter((o) => !venueIds.has(o.client_order_id));
    if (toSend.length > 0) {
      const mids = await krakenMids();
      const exposure = existingExposureUsd(positions, venueOrders, mids);
      const allowed = new Set(legsWithinCap(mids, exposure));
      for (const order of toSend.filter((o) => !allowed.has(o.symbol))) {
        appendLog({
          event: 'leg_skipped_over_cap', phase, sessionDate, order,
          mid: mids[order.symbol] ?? null, exposure,
        });
        console.error(
          `skipped ${order.symbol}: over cap (existing exposure `
          + `$${exposure.total.toFixed(0)} counted) or unpriced`,
        );
      }
      toSend = toSend.filter((o) => allowed.has(o.symbol));
    }
  } else {
    // Close: let earlier orders settle first; never stack a fresh
    // sell on one that might still fill.
    venueOrders = await waitUntilSettled();
    const stillActive = activeRaceOrders(venueOrders);
    if (stillActive.length > 0) {
      holdForReview('race order still unfinished after wait; no fresh sell sent', stillActive);
    }
    const stillJournaled = journalBlockers(state.journal, venueOrders);
    if (stillJournaled.length > 0) {
      holdForReview('journaled order lacks terminal proof; no fresh sell sent', stillJournaled);
    }
    positions = await fetchPositions();
    const shorts = positions.filter((p) => signedQty(p) < 0);
    if (shorts.length > 0) {
      holdForReview('short position detected; not flat, no further sell', shorts);
    }
    const freshIds = new Set(venueOrders.map((o) => o.client_order_id));
    toSend = planCloseOrders(commit8, sessionDate, positions)
      .filter((o) => !freshIds.has(o.client_order_id));
    for (const order of toSend) {
      const blockers = closeBlockers(order.symbol, venueOrders, state.journal);
      if (blockers.length > 0) {
        holdForReview(`close blocked for ${order.symbol} by unfinished order`, blockers);
      }
    }
    if (toSend.length === 0) console.log('nothing to close (flat or close already terminal)');
  }

  for (const order of toSend) await dispatch(order, phase);

  // Post-run reconciliation; the journal is part of flatness.
  venueOrders = await waitUntilSettled();
  positions = await fetchPositions();
  const report = assessFlat(positions, venueOrders, state.journal);
  appendLog({
    event: 'reconcile', phase, sessionDate, flat: report.flat,
    nonzero: report.nonzero,
    active: report.active.map((o) => o.client_order_id),
    journal_pending: report.journalPending,
    bind_orders: report.bind.map((o) => o.client_order_id),
  });
  const listOrNone = (items) => items.join(' ') || 'none';
  console.log(
    'reconcile flat:', report.flat,
    '| nonzero:', listOrNone(report.nonzero.map((p) => `${p.symbol}x${p.signed}`)),
    '| active:', listOrNone(report.active.map((o) => o.client_order_id)),
    '| journal pending:', listOrNone(report.journalPending.map((o) => o.client_order_id)),
  );
  if (phase === 'open' && report.journalPending.length > 0) {
    holdForReview(
      'open order(s) without terminal proof after wait; state unknown',
      report.journalPending,
    );
  }
  if (phase !== 'close') return;

  // Emergency flatten, at most two rounds, each only once every
  // earlier order is terminal and the journal is fully reconciled.
  for (let round = 1; round <= 2; round += 1) {
    venueOrders = await waitUntilSettled();
    const active = activeRaceOrders(venueOrders);
    if (active.length > 0) {
      holdForReview('emergency blocked: order still unfinished', active);
    }
    const journaled = journalBlockers(state.journal, venueOrders);
    if (journaled.length > 0) {
      holdForReview('emergency blocked: journaled order lacks terminal proof', journaled);
    }
    positions = await fetchPositions();
    const shorts = positions.filter((p) => signedQty(p) < 0);
    if (shorts.length > 0) {
      holdForReview('short position detected; not flat, no further sell', shorts);
    }
    if (!positions.some((p) => signedQty(p) > 0)) {
      console.log('flat verified');
      break;
    }
    const emergency = planEmergencyClose(commit8, sessionDate, positions, round);
    for (const order of emergency) {
      const blockers = closeBlockers(order.symbol, venueOrders, state.journal);
      if (blockers.length > 0) {
        holdForReview(`emergency blocked for ${order.symbol} by unfinished order`, blockers);
      }
    }
    console.error(
      `emergency flatten round ${round}:`,
      emergency.map((o) => `${o.symbol}x${o.qty}`).join(' '),
    );
    for (const order of emergency) await dispatch(order, 'emergency_close');
    if (overCutoff()) holdForReview('hard cutoff after emergency round', round);
  }

  venueOrders = await waitUntilSettled();
  positions = await fetchPositions();
  const finalReport = assessFlat(positions, venueOrders, state.journal);
  if (!finalReport.flat) {
    holdForReview(
      'not flat after close/emergency (position, fillable order, or '
      + 'unconfirmed journal order remains)',
      finalReport,
    );
  }
  console.log(
    'flat verified after close (bind order tracked separately:',
    finalReport.bind.map((o) => o.client_order_id).join(' ') || 'none', ')',
  );
};

await run();
