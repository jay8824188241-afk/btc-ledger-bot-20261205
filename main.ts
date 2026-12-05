// Ledger keeper for the BTC-quoted multi-asset arena (protocol agent-fun/btc-ledger/v1).
//
// Wire contract, restated from scratch:
//   * stdin delivers one JSON candle per line:
//       {"asset":"ETH","t":<close time ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are integer strings denominated in pico-BTC per whole unit.
//   * Every line must be answered with exactly one JSON decision on stdout:
//       {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     where N is a whole number between 20 and 100. A buy spends N percent of
//     current account equity; a sell liquidates N percent of equity value
//     (100 therefore means "close the whole position").
//   * Orders settle at the open of the same asset's next 15-minute candle and
//     pay a 0.3% fee. Final score rewards the closing BTC balance and punishes
//     the worst peak-to-trough drawdown, so capital preservation outranks
//     squeezing the last basis point out of a rally.
//
// Design stance of this rewrite: "cash is a position". The book sits in BTC
// by default and only rents exposure to an alt when four independent witnesses
// agree — the slow trend points up, price is pressing against a multi-hour
// breakout shelf, the broader basket is risk-on, and realized volatility sits
// in a tradable middle band. Position size shrinks as volatility grows, total
// exposure is hard-capped so at least 30% of equity always stays in BTC, and
// exits are mechanical: a volatility-scaled trailing stop, an absolute loss
// cap, a trend-break rule, and a time stop for positions that go nowhere.
// Everything is deterministic; the only floating-point math is signal
// statistics, while cash and quantities are tracked in exact BigInt units
// mirroring the matching engine.

const BAR_MS = 900_000; // 15 minutes between closes
const SCALE = 1_000_000_000_000n; // pico-BTC per BTC; quantity units per whole asset
const FEE_NUM = 9_970n; // keep 99.70% after the 0.30% execution fee
const FEE_DEN = 10_000n;
const HOLD_LINE = '{"action":"hold"}';
const SESSION_BARS = 288; // 72 hours of quarter-hour bars

// Tunables for the rewritten rule set.
const CFG = {
  warmupBars: 60, // closes required before an asset may be traded
  fastSpan: 20, // fast EMA span (5 hours)
  slowSpan: 50, // slow EMA span (12.5 hours)
  breakoutBars: 20, // lookback for the breakout shelf
  shelfTolerance: 0.998, // close must reach 99.8% of the shelf high
  momShortBars: 16, // 4-hour momentum window
  momLongBars: 64, // 16-hour momentum window
  momLongFloor: 0.01, // long momentum must exceed +1% to enter
  breadthFloor: 0.5, // at least half the basket must look healthy
  volAlpha: 0.06, // EWMA weight for squared log returns
  volMin: 0.0008, // quieter than this: signals are mostly noise
  volMax: 0.02, // wilder than this: fills can gap through stops
  volReference: 0.004, // volatility at which base size applies unscaled
  baseBuyPct: 30, // baseline entry size, percent of equity
  minBuyPct: 20, // protocol minimum order size
  maxBuyPct: 40, // largest single entry, percent of equity
  maxOpenNames: 3, // concurrent positions allowed
  exposureCeiling: 0.7, // never invest more than 70% of equity in total
  nameCeiling: 0.38, // never let one entry target more than 38% weight
  trailVolMultiple: 18, // trailing stop distance = multiple * EWMA vol
  trailFloor: 0.025, // tightest trailing stop (2.5%)
  trailCap: 0.07, // widest trailing stop (7%)
  lossCap: 0.06, // absolute stop: exit 6% below the entry fill
  breakevenArm: 0.03, // after a +3% peak, the stop never sits below entry
  trendBreakMom: -0.004, // short momentum that confirms a trend break
  staleBars: 96, // positions older than 24h with no progress are closed
  staleGain: 0.004, // progress threshold for the stale-position rule
  cooldownBars: 24, // bars to sit out after any exit (6 hours)
  drawdownBrake: 0.08, // beyond 8% portfolio drawdown, demand stronger proof
  brakeMomFloor: 0.03, // long momentum required while the brake is engaged
  lastEntryBar: 258, // no fresh entries from here on
  flattenBar: 284, // liquidate everything so the score is realized in BTC
  forcedTradeBar: 190, // if nothing has traded by here, take a token position
  forcedExitBars: 40, // token positions get 10 hours to justify themselves
} as const;

type Side = 'buy' | 'sell';

interface Bar {
  asset: string;
  t: number;
  open: bigint;
  close: bigint;
}

interface Ticket {
  asset: string;
  side: Side;
  pct: number;
  // For buys: pico-BTC earmarked to spend. For sells: quantity units to deliver.
  amount: bigint;
  decidedAt: number; // close time of the bar that produced this ticket
  token: boolean; // true when opened only to satisfy the minimum-trade rule
}

interface Tracker {
  closes: number[]; // float closes (BTC per unit), oldest first
  fast: number | null; // fast EMA of closes
  slow: number | null; // slow EMA of closes
  fastPrev: number | null; // previous bar's fast EMA (slope check)
  volVar: number | null; // EWMA of squared log returns
  lastClose: bigint | null; // most recent accepted close, exact units
  lastSeenT: number | null; // guards against duplicate / stale bars
  entryFill: bigint | null; // open price of the fill that opened the position
  entryBar: number; // session bar index of that fill
  peakClose: bigint | null; // highest close observed while holding
  token: boolean; // position exists only to satisfy the minimum-trade rule
  restingUntil: number; // session bar index; entries blocked before this
}

// ---- account book -----------------------------------------------------------

let cash: bigint = SCALE; // start with exactly 1 BTC
const holdings = new Map<string, bigint>(); // asset -> quantity units
const trackers = new Map<string, Tracker>();
let tickets: Ticket[] = []; // orders awaiting their settlement bar
let filledCount = 0; // settlements observed so far
let equityPeak: bigint = SCALE; // high-water mark for the drawdown brake
let sessionStart: number | null = null; // close time of the very first bar

function trackerFor(asset: string): Tracker {
  let tr = trackers.get(asset);
  if (tr === undefined) {
    tr = {
      closes: [],
      fast: null,
      slow: null,
      fastPrev: null,
      volVar: null,
      lastClose: null,
      lastSeenT: null,
      entryFill: null,
      entryBar: -1,
      peakClose: null,
      token: false,
      restingUntil: -1,
    };
    trackers.set(asset, tr);
  }
  return tr;
}

function barIndex(t: number): number {
  if (sessionStart === null) return 0;
  return Math.round((t - sessionStart) / BAR_MS);
}

/** Mark-to-market equity: cash plus every holding valued at its latest close. */
function equityNow(): bigint {
  let total = cash;
  for (const [asset, qty] of holdings) {
    if (qty <= 0n) continue;
    const mark = trackers.get(asset)?.lastClose;
    if (mark !== null && mark !== undefined) total += (qty * mark) / SCALE;
  }
  return total;
}

function positionWeight(asset: string, equity: bigint): number {
  const qty = holdings.get(asset) ?? 0n;
  const mark = trackers.get(asset)?.lastClose;
  if (qty <= 0n || mark === null || mark === undefined || equity <= 0n) return 0;
  return Number((qty * mark) / SCALE) / Number(equity);
}

function investedWeight(equity: bigint): number {
  let w = 0;
  for (const asset of holdings.keys()) w += positionWeight(asset, equity);
  return w;
}

function openNames(): number {
  let n = 0;
  for (const qty of holdings.values()) if (qty > 0n) n += 1;
  return n;
}

// ---- settlement --------------------------------------------------------------

/**
 * Settle any ticket for this asset whose decision bar is exactly one step in
 * the past; it fills at this bar's open. Tickets whose settlement bar never
 * arrives are dropped, matching the engine's rejection behaviour.
 */
function settle(bar: Bar): void {
  const survivors: Ticket[] = [];
  for (const tk of tickets) {
    if (tk.asset !== bar.asset) {
      survivors.push(tk);
      continue;
    }
    if (bar.t !== tk.decidedAt + BAR_MS) continue; // settlement bar missing: void
    const tr = trackerFor(bar.asset);
    if (tk.side === 'buy') {
      const afterFee = (tk.amount * FEE_NUM) / FEE_DEN;
      const qty = (afterFee * SCALE) / bar.open;
      if (qty <= 0n) continue;
      if ((holdings.get(bar.asset) ?? 0n) === 0n) {
        tr.entryFill = bar.open;
        tr.entryBar = barIndex(bar.t);
        tr.peakClose = bar.close;
        tr.token = tk.token;
      }
      cash -= tk.amount;
      holdings.set(bar.asset, (holdings.get(bar.asset) ?? 0n) + qty);
      filledCount += 1;
    } else {
      const deliver = tk.amount < (holdings.get(bar.asset) ?? 0n)
        ? tk.amount
        : (holdings.get(bar.asset) ?? 0n);
      if (deliver <= 0n) continue;
      const gross = (deliver * bar.open) / SCALE;
      cash += (gross * FEE_NUM) / FEE_DEN;
      holdings.set(bar.asset, (holdings.get(bar.asset) ?? 0n) - deliver);
      filledCount += 1;
      if ((holdings.get(bar.asset) ?? 0n) <= 0n) {
        tr.entryFill = null;
        tr.peakClose = null;
        tr.token = false;
      }
    }
  }
  tickets = survivors;
}

// ---- signal statistics ---------------------------------------------------------

interface Signals {
  price: number;
  fast: number;
  slow: number;
  fastRising: boolean;
  momShort: number;
  momLong: number;
  vol: number;
  shelf: number; // highest close across the breakout lookback, excluding now
}

function computeSignals(tr: Tracker): Signals | null {
  const h = tr.closes;
  if (h.length < CFG.warmupBars) return null;
  if (tr.fast === null || tr.slow === null || tr.fastPrev === null) return null;
  if (tr.volVar === null) return null;
  const n = h.length;
  const price = h[n - 1];
  if (!Number.isFinite(price) || price <= 0) return null;

  const shortBase = h[n - 1 - CFG.momShortBars];
  const longBase = h[n - 1 - CFG.momLongBars];
  if (!Number.isFinite(shortBase) || shortBase <= 0) return null;
  if (!Number.isFinite(longBase) || longBase <= 0) return null;
  const momShort = price / shortBase - 1;
  const momLong = price / longBase - 1;
  if (!Number.isFinite(momShort) || !Number.isFinite(momLong)) return null;

  const vol = Math.sqrt(tr.volVar);
  if (!Number.isFinite(vol)) return null;

  let shelf = 0;
  for (let i = n - 1 - CFG.breakoutBars; i < n - 1; i++) {
    if (Number.isFinite(h[i]) && h[i] > shelf) shelf = h[i];
  }
  if (shelf <= 0) return null;

  return {
    price,
    fast: tr.fast,
    slow: tr.slow,
    fastRising: tr.fast > tr.fastPrev,
    momShort,
    momLong,
    vol,
    shelf,
  };
}

/** Share of warmed-up assets whose slow trend and long momentum both point up. */
function basketBreadth(): number {
  let healthy = 0;
  let counted = 0;
  for (const tr of trackers.values()) {
    const sig = computeSignals(tr);
    if (sig === null) continue;
    counted += 1;
    if (sig.fast > sig.slow && sig.momLong > 0) healthy += 1;
  }
  return counted === 0 ? 0 : healthy / counted;
}

/** Asset with the strongest long momentum right now (for the token trade). */
function strongestAsset(): string | null {
  let best: string | null = null;
  let bestMom = -Infinity;
  for (const [asset, tr] of trackers) {
    const sig = computeSignals(tr);
    if (sig !== null && sig.momLong > bestMom) {
      bestMom = sig.momLong;
      best = asset;
    }
  }
  return best;
}

// ---- order placement -----------------------------------------------------------

function placeBuy(asset: string, pctWanted: number, t: number, equity: bigint, token = false): string {
  let reserved = 0n;
  for (const tk of tickets) if (tk.side === 'buy') reserved += tk.amount;
  const spendable = cash - reserved;
  if (spendable <= 0n || equity <= 0n) return HOLD_LINE;

  let pct = pctWanted;
  let spend = (equity * BigInt(pct)) / 100n;
  if (spend > spendable) {
    pct = Number((spendable * 100n) / equity);
    if (pct < CFG.minBuyPct) return HOLD_LINE;
    spend = (equity * BigInt(pct)) / 100n;
  }
  if (spend <= 0n) return HOLD_LINE;
  tickets.push({ asset, side: 'buy', pct, amount: spend, decidedAt: t, token });
  return `{"action":"buy","pct":${pct}}`;
}

function placeSellAll(asset: string, t: number): string {
  const qty = holdings.get(asset) ?? 0n;
  if (qty <= 0n) return HOLD_LINE;
  tickets.push({ asset, side: 'sell', pct: 100, amount: qty, decidedAt: t, token: false });
  return '{"action":"sell","pct":100}';
}

function hasTicket(asset: string, side: Side): boolean {
  return tickets.some((tk) => tk.asset === asset && tk.side === side);
}

// ---- decision logic --------------------------------------------------------------

function decide(bar: Bar): string {
  if (sessionStart === null) sessionStart = bar.t;
  const k = barIndex(bar.t);
  const tr = trackerFor(bar.asset);

  // A repeated or out-of-order bar must not double-count in the indicators
  // or settle the same ticket twice.
  if (tr.lastSeenT !== null && bar.t <= tr.lastSeenT) return HOLD_LINE;
  tr.lastSeenT = bar.t;

  settle(bar);
  tr.lastClose = bar.close;
  if (tr.peakClose !== null && bar.close > tr.peakClose) tr.peakClose = bar.close;

  // Fold this close into the running statistics.
  const priceF = Number(bar.close) / 1e12;
  const prevClose = tr.closes.length > 0 ? tr.closes[tr.closes.length - 1] : null;
  tr.closes.push(priceF);
  if (tr.closes.length > 320) tr.closes.splice(0, tr.closes.length - 320);
  tr.fastPrev = tr.fast;
  const kFast = 2 / (CFG.fastSpan + 1);
  const kSlow = 2 / (CFG.slowSpan + 1);
  tr.fast = tr.fast === null ? priceF : priceF * kFast + tr.fast * (1 - kFast);
  tr.slow = tr.slow === null ? priceF : priceF * kSlow + tr.slow * (1 - kSlow);
  if (prevClose !== null && prevClose > 0 && priceF > 0) {
    const r = Math.log(priceF / prevClose);
    if (Number.isFinite(r)) {
      tr.volVar = tr.volVar === null ? r * r : CFG.volAlpha * r * r + (1 - CFG.volAlpha) * tr.volVar;
    }
  }

  const equity = equityNow();
  if (equity > equityPeak) equityPeak = equity;
  const drawdown = equityPeak > 0n ? 1 - Number(equity) / Number(equityPeak) : 0;
  const qty = holdings.get(bar.asset) ?? 0n;
  const holding = qty > 0n;
  const sig = computeSignals(tr);

  // ---- exits: checked before anything else, in strict priority order ----
  if (holding) {
    if (hasTicket(bar.asset, 'sell')) return HOLD_LINE; // exit already queued

    // End of session: convert everything back to BTC so the score is realized.
    if (k >= CFG.flattenBar) return placeSellAll(bar.asset, bar.t);

    const entry = tr.entryFill ?? bar.close;
    const peak = tr.peakClose ?? bar.close;
    const closeN = Number(bar.close);
    const entryN = Number(entry);
    const peakN = Number(peak);
    const gain = entryN > 0 ? closeN / entryN - 1 : 0;
    const heldBars = k - tr.entryBar;

    // Token positions (opened only to satisfy the minimum-trade rule) get a
    // short leash: they must quickly prove a real trend or be closed.
    if (tr.token) {
      const proven = sig !== null && sig.price > sig.slow && sig.momLong > 0.02;
      if (!proven && (heldBars >= CFG.forcedExitBars || gain < -0.02)) {
        tr.restingUntil = k + CFG.cooldownBars;
        return placeSellAll(bar.asset, bar.t);
      }
      if (!proven) return HOLD_LINE;
      tr.token = false; // a genuine trend developed; manage it normally below
    }

    if (sig !== null) {
      // Volatility-scaled trailing stop, floored at breakeven once the trade
      // has banked a meaningful peak gain.
      const trail = Math.min(Math.max(CFG.trailVolMultiple * sig.vol, CFG.trailFloor), CFG.trailCap);
      let stopLevel = peakN * (1 - trail);
      if (peakN > entryN * (1 + CFG.breakevenArm)) stopLevel = Math.max(stopLevel, entryN * 1.001);
      if (closeN < stopLevel) {
        tr.restingUntil = k + CFG.cooldownBars;
        return placeSellAll(bar.asset, bar.t);
      }
      // Trend break: price under the fast EMA with short momentum confirming.
      if (sig.price < sig.fast && sig.momShort < CFG.trendBreakMom) {
        tr.restingUntil = k + CFG.cooldownBars;
        return placeSellAll(bar.asset, bar.t);
      }
    }
    // Absolute loss cap, independent of how the trailing stop is behaving.
    if (closeN < entryN * (1 - CFG.lossCap)) {
      tr.restingUntil = k + CFG.cooldownBars;
      return placeSellAll(bar.asset, bar.t);
    }
    // Time stop: a day-old position that has made no progress is dead weight
    // tying up the exposure budget; release it.
    if (heldBars >= CFG.staleBars && gain < CFG.staleGain) {
      tr.restingUntil = k + CFG.cooldownBars;
      return placeSellAll(bar.asset, bar.t);
    }
    return HOLD_LINE;
  }

  // ---- entries ----
  if (hasTicket(bar.asset, 'buy')) return HOLD_LINE;
  if (k >= CFG.lastEntryBar) return HOLD_LINE;

  // Minimum-trade guarantee: if the book has never traded and the session is
  // well advanced, take a minimum-size position in the strongest asset. Its
  // exit is governed by the short-leash token rules above.
  if (filledCount === 0 && tickets.length === 0 && k >= CFG.forcedTradeBar) {
    if (strongestAsset() === bar.asset) return placeBuy(bar.asset, CFG.minBuyPct, bar.t, equity, true);
    return HOLD_LINE;
  }

  if (sig === null) return HOLD_LINE;
  if (k < tr.restingUntil) return HOLD_LINE; // still cooling down after an exit
  if (openNames() >= CFG.maxOpenNames) return HOLD_LINE;

  const invested = investedWeight(equity);
  if (invested >= CFG.exposureCeiling) return HOLD_LINE;

  // Four-witness entry test.
  const trendUp = sig.price > sig.slow && sig.fast > sig.slow && sig.fastRising;
  const atShelf = sig.price >= sig.shelf * CFG.shelfTolerance;
  const momentumOk = sig.momLong > CFG.momLongFloor && sig.momShort > 0;
  const volOk = sig.vol >= CFG.volMin && sig.vol <= CFG.volMax;
  const breadthOk = basketBreadth() >= CFG.breadthFloor;
  if (!trendUp || !atShelf || !momentumOk || !volOk || !breadthOk) return HOLD_LINE;

  // While the portfolio is in a meaningful drawdown, only exceptional
  // momentum earns fresh exposure.
  if (drawdown > CFG.drawdownBrake && sig.momLong < CFG.brakeMomFloor) return HOLD_LINE;

  // Volatility-scaled sizing, then clipped by both the per-name ceiling and
  // the remaining total-exposure headroom. If the headroom cannot fund the
  // protocol minimum, skip rather than force an undersized order.
  let pct = Math.round((CFG.baseBuyPct * CFG.volReference) / Math.max(sig.vol, 0.0012));
  pct = Math.max(CFG.minBuyPct, Math.min(CFG.maxBuyPct, pct));
  const headroomPct = Math.floor(Math.min(CFG.nameCeiling, CFG.exposureCeiling - invested) * 100);
  if (headroomPct < CFG.minBuyPct) return HOLD_LINE;
  pct = Math.min(pct, headroomPct);
  return placeBuy(bar.asset, pct, bar.t, equity);
}

// ---- input parsing & main loop -------------------------------------------------

function parseBar(line: string): Bar | null {
  try {
    const raw: unknown = JSON.parse(line);
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const rec = raw as Record<string, unknown>;
    if (typeof rec.asset !== 'string' || rec.asset.length === 0 || rec.asset.length > 32) return null;
    if (typeof rec.t !== 'number' || !Number.isSafeInteger(rec.t) || rec.t <= 0) return null;
    if (typeof rec.open !== 'string' || typeof rec.close !== 'string') return null;
    // Prices must be plain non-negative integer strings; anything else would
    // either throw inside BigInt or silently misparse.
    if (!/^\d{1,30}$/.test(rec.open) || !/^\d{1,30}$/.test(rec.close)) return null;
    const open = BigInt(rec.open);
    const close = BigInt(rec.close);
    if (open <= 0n || close <= 0n) return null;
    return { asset: rec.asset, t: rec.t, open, close };
  } catch {
    return null;
  }
}

/** Yield stdin lines split strictly on "\n", answering each before reading more. */
async function* readLines(): AsyncGenerator<string> {
  let buffer: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    let nl = buffer.indexOf(0x0a);
    while (nl !== -1) {
      yield buffer.subarray(0, nl).toString('utf8');
      buffer = buffer.subarray(nl + 1);
      nl = buffer.indexOf(0x0a);
    }
  }
  if (buffer.length > 0) yield buffer.toString('utf8');
}

for await (const line of readLines()) {
  const bar = parseBar(line);
  process.stdout.write((bar === null ? HOLD_LINE : decide(bar)) + '\n');
}
