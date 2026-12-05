// BTC Ledger bot: drawdown-aware trend following on BTC-quoted 15-minute candles.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per stdin line
//   {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
// prices are pBTC-per-unit integer strings. Each line is answered with exactly one JSON decision
//   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}   (N whole, 20..100)
// before the next line is read. Orders fill at the asset's next candle open with a 0.3% fee.
// Score is final BTC x (1 - worst drawdown), so this bot optimizes for shallow drawdowns first:
// it stays in BTC unless a statistically decisive uptrend is present, sizes by volatility,
// pyramids once into strength, and exits on a volatility-scaled trailing stop or trend break.
// See STRATEGY.md for the full description. Deterministic: no randomness, no clock, no I/O
// beyond stdin/stdout. Money and quantities are exact BigInt integers mirroring the engine;
// only signal statistics (EMAs, momentum z-scores, volatility) use floats.

const STEP_MS = 900_000;
const PBTC = 1_000_000_000_000n; // pBTC per BTC; also quantity units per whole asset unit
const HOLD = '{"action":"hold"}';

// Strategy parameters (see STRATEGY.md).
const P = {
  emaFast: 12,
  emaSlow: 36,
  minBars: 26, // closes needed before indicators exist
  entryZ24: 1.45, // 6h momentum z-score needed to enter (raised from 1.3: fewer marginal entries)
  entryZ96: 0.35, // 24h momentum z-score floor (raised from 0.2: require day-scale confirmation)
  mktZ: 0.4, // mean 24h z across assets must exceed this (risk-on regime; raised from 0.3)
  hiZ24: 2.0, // above this, use the larger entry size
  minVol: 0.0004, // below this 15m vol, z-scores are noise-dominated; treat as no signal
  maxVol: 0.03, // above this 15m vol, entries are blocked (gap/news regime; stops cannot keep up)
  entryPct: 34,
  entryPctHi: 50,
  volRef: 0.0035, // reference 15m volatility for sizing
  addPct: 22,
  maxAdds: 1,
  addZ24: 1.0,
  maxW: 0.60, // max weight per asset for adds (tightened from 0.65 to cap single-name drawdown)
  maxTot: 0.88, // max total invested weight for entries (tightened from 0.95; always keep >=12% BTC buffer)
  maxPos: 2,
  maxEntryW: 0.55, // hard cap: no single entry may push one asset above this weight
  hardStop: 0.055, // absolute loss cap vs entry fill: exit even if trailing stop has not triggered
  stopMult: 10.0, // trailing stop = clamp(stopMult * vol, stopMin, stopMax)
  stopMin: 0.034,
  stopMax: 0.060,
  beGain: 0.025, // once peak gain exceeds this, stop never goes below entry * 1.002
  exitMom24: -0.006, // trend exit: price below slow EMA and 6h momentum below this
  cool: 20, // bars of no re-entry after an exit
  trimW: 0.72, // trim positions above this weight down toward trimTo
  trimTo: 0.55,
  brakeDd: 0.06, // portfolio drawdown brake: entries need z24 >= brakeZ24 beyond this drawdown
  brakeZ24: 2.2,
  lastBuyStep: 274, // no new buys from this step on (of 288)
  forceStep: 216, // if still no filled trade, force a minimum trade from here
} as const;

interface Candle {
  asset: string;
  t: number;
  o: bigint;
  c: bigint;
}

interface Pending {
  asset: string;
  side: 'buy' | 'sell';
  pct: number;
  amt: bigint; // buy: spend pBTC; sell: quantity units
  t: number; // decision candle close time
  forced?: boolean; // buy issued only to satisfy the minimum-trade bar
}

interface AssetState {
  closes: number[]; // BTC-quoted closes as floats (price / 1e12), oldest first
  emaF: number | null;
  emaS: number | null;
  lastZ96: number | null;
  latestClose: bigint | null;
  peak: bigint | null; // highest close since entry
  entryPx: bigint | null; // fill open of the opening buy
  entryStep: number; // step index of the opening buy's fill
  forced: boolean; // position opened only to satisfy the minimum-trade bar
  added: number;
  coolUntil: number; // step index; no entry while step < coolUntil
  lastT: number | null; // last accepted candle close time (duplicate/stale guard)
}

const assets = new Map<string, AssetState>();
let btc = PBTC; // BTC balance in pBTC
const pos = new Map<string, bigint>(); // asset -> quantity (1e-12 units)
let pending: Pending[] = [];
let trades = 0; // filled orders of our own (as far as we can observe them)
let eqPeak = PBTC;
let firstT: number | null = null;

function stateOf(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = {
      closes: [],
      emaF: null,
      emaS: null,
      lastZ96: null,
      latestClose: null,
      peak: null,
      entryPx: null,
      entryStep: -1,
      forced: false,
      added: 0,
      coolUntil: -1,
      lastT: null,
    };
    assets.set(asset, s);
  }
  return s;
}

function totalHoldings(): bigint {
  let e = btc;
  for (const [a, q] of pos) {
    if (q > 0n) {
      const lc = assets.get(a)?.latestClose;
      if (lc !== null && lc !== undefined) e += (q * lc) / PBTC;
    }
  }
  return e;
}

/** Apply this asset's pending order if it fills at this candle's open (next-step candle). */
function applyFills(c: Candle): void {
  const keep: Pending[] = [];
  for (const p of pending) {
    if (p.asset !== c.asset) {
      keep.push(p);
      continue;
    }
    if (c.t !== p.t + STEP_MS) continue; // no candle at the next step: rejected, drop
    const s = stateOf(c.asset);
    if (p.side === 'buy') {
      const qty = (((p.amt * 9970n) / 10000n) * PBTC) / c.o;
      if (qty > 0n) {
        if ((pos.get(c.asset) ?? 0n) === 0n) {
          s.entryPx = c.o;
          s.peak = c.c;
          s.added = 0;
          s.entryStep = firstT === null ? 0 : Math.round((c.t - firstT) / STEP_MS);
          s.forced = p.forced === true;
        }
        btc -= p.amt;
        pos.set(c.asset, (pos.get(c.asset) ?? 0n) + qty);
        trades += 1;
      }
    } else {
      const gross = (p.amt * c.o) / PBTC;
      btc += (gross * 9970n) / 10000n;
      pos.set(c.asset, (pos.get(c.asset) ?? 0n) - p.amt);
      trades += 1;
      if ((pos.get(c.asset) ?? 0n) <= 0n) {
        s.peak = null;
        s.entryPx = null;
      }
    }
  }
  pending = keep;
}

interface Indicators {
  px: number;
  ef: number;
  es: number;
  mom24: number;
  z24: number;
  z96: number;
  vol: number;
  hi48: number;
}

function indicators(s: AssetState): Indicators | null {
  const h = s.closes;
  if (h.length < P.minBars || s.emaF === null || s.emaS === null) return null;
  if (!Number.isFinite(s.emaF) || !Number.isFinite(s.emaS)) return null;
  const n = h.length;
  const px = h[n - 1];
  // Edge cases: missing/zero/negative closes anywhere in the lookback windows
  // invalidate the signal rather than producing NaN/Infinity z-scores.
  if (!Number.isFinite(px) || px <= 0) return null;
  const base24 = h[n - 25];
  const n96 = Math.min(96, n - 1);
  const base96 = h[n - 1 - n96];
  if (!Number.isFinite(base24) || base24 <= 0 || !Number.isFinite(base96) || base96 <= 0) return null;
  const mom24 = px / base24 - 1;
  const mom96 = px / base96 - 1;
  if (!Number.isFinite(mom24) || !Number.isFinite(mom96)) return null;
  let ss = 0;
  let cnt = 0;
  for (let i = Math.max(1, n - 48); i < n; i++) {
    if (!Number.isFinite(h[i]) || !Number.isFinite(h[i - 1]) || h[i] <= 0 || h[i - 1] <= 0) continue;
    const r = Math.log(h[i] / h[i - 1]);
    if (!Number.isFinite(r)) continue;
    ss += r * r;
    cnt += 1;
  }
  if (cnt < 12) return null; // too few usable returns to trust the vol estimate
  const vol = Math.sqrt(ss / cnt);
  if (!Number.isFinite(vol)) return null;
  // Near-zero vol makes z-scores explode on trivial moves. Floor the vol used
  // for z-scores at minVol (entries then fail on merit), but still return
  // indicators so trailing/hard stops keep protecting open positions.
  const zVol = Math.max(vol, P.minVol);
  const z24 = mom24 / (zVol * Math.sqrt(24));
  const z96 = mom96 / (zVol * Math.sqrt(n96));
  if (!Number.isFinite(z24) || !Number.isFinite(z96)) return null;
  let hi48 = px;
  for (let i = Math.max(0, n - 48); i < n; i++) {
    if (Number.isFinite(h[i]) && h[i] > hi48) hi48 = h[i];
  }
  return { px, ef: s.emaF, es: s.emaS, mom24, z24, z96, vol, hi48 };
}

function marketZ(): number {
  let sum = 0;
  let cnt = 0;
  for (const s of assets.values()) {
    if (s.lastZ96 !== null) {
      sum += s.lastZ96;
      cnt += 1;
    }
  }
  return cnt > 0 ? sum / cnt : 0;
}

function sellAll(asset: string, t: number): string {
  pending.push({ asset, side: 'sell', pct: 100, amt: pos.get(asset) ?? 0n, t });
  return '{"action":"sell","pct":100}';
}

function buy(asset: string, pctIn: number, t: number, e: bigint, forced = false): string {
  let pct = pctIn;
  let reserved = 0n;
  for (const p of pending) if (p.side === 'buy') reserved += p.amt;
  let spend = (e * BigInt(pct)) / 100n;
  if (spend > btc - reserved) {
    if (e <= 0n) return HOLD;
    pct = Number(((btc - reserved) * 100n) / e);
    if (pct < 20) return HOLD;
    spend = (e * BigInt(pct)) / 100n;
  }
  pending.push({ asset, side: 'buy', pct, amt: spend, t, forced });
  return `{"action":"buy","pct":${pct}}`;
}

function decide(c: Candle): string {
  if (firstT === null) firstT = c.t;
  const k = Math.round((c.t - firstT) / STEP_MS);
  const a = c.asset;
  const s = stateOf(a);
  // Duplicate or out-of-order candle for this asset: answer hold without
  // double-counting the close in EMAs/momentum or re-applying fills.
  if (s.lastT !== null && c.t <= s.lastT) return HOLD;
  s.lastT = c.t;
  applyFills(c);
  s.latestClose = c.c;
  if (s.peak !== null && c.c > s.peak) s.peak = c.c;

  // Update signal state with this close.
  const pxF = Number(c.c) / 1e12;
  s.closes.push(pxF);
  if (s.closes.length > 220) s.closes.splice(0, s.closes.length - 220);
  const kF = 2 / (P.emaFast + 1);
  const kS = 2 / (P.emaSlow + 1);
  s.emaF = s.emaF === null ? pxF : pxF * kF + s.emaF * (1 - kF);
  s.emaS = s.emaS === null ? pxF : pxF * kS + s.emaS * (1 - kS);
  const I = indicators(s);
  if (I !== null) s.lastZ96 = I.z96;

  const e = totalHoldings();
  if (e > eqPeak) eqPeak = e;
  const dd = eqPeak > 0n ? 1 - Number(e) / Number(eqPeak) : 0;
  const heldQty = pos.get(a) ?? 0n;
  const held = heldQty > 0n;
  const w = e > 0n && held ? Number((heldQty * c.c) / PBTC) / Number(e) : 0;

  if (held) {
    if (I !== null) {
      // A forced minimum-trade position has no trend behind it: cap its stop tighter and
      // give it a time exit so it cannot bleed into a drawdown.
      const stop = s.forced
        ? Math.min(Math.max(P.stopMult * I.vol, P.stopMin), 0.02)
        : Math.min(Math.max(P.stopMult * I.vol, P.stopMin), P.stopMax);
      const peak = s.peak ?? c.c;
      let lvl = Number(peak) * (1 - stop);
      const ep = s.entryPx ?? c.c;
      if (Number(peak) > Number(ep) * (1 + P.beGain)) lvl = Math.max(lvl, Number(ep) * 1.002);
      if (Number(c.c) < lvl) {
        s.coolUntil = k + P.cool;
        return sellAll(a, c.t);
      }
      // Hard loss cap: independent of the peak-based trailing stop, never let a single
      // position lose more than hardStop from its entry fill. Guards gap-downs where the
      // peak was only marginally above entry and vol-based stop is at its ceiling.
      if (Number(c.c) < Number(ep) * (1 - P.hardStop)) {
        s.coolUntil = k + P.cool;
        return sellAll(a, c.t);
      }
      if (s.forced && k - s.entryStep >= 48 && Number(c.c) < Number(ep) * 1.006) {
        s.coolUntil = k + P.cool;
        return sellAll(a, c.t);
      }
      if (I.px < I.es && I.mom24 < P.exitMom24) {
        s.coolUntil = k + P.cool;
        return sellAll(a, c.t);
      }
    }
    if (w > P.trimW) {
      const pct = Math.max(20, Math.round((w - P.trimTo) * 100));
      let qty = (((e * BigInt(pct)) / 100n) * PBTC) / c.c;
      if (qty > heldQty) qty = heldQty;
      if (qty > 0n) {
        pending.push({ asset: a, side: 'sell', pct, amt: qty, t: c.t });
        return `{"action":"sell","pct":${pct}}`;
      }
      return HOLD;
    }
    if (
      I !== null &&
      k < P.lastBuyStep &&
      s.added < P.maxAdds &&
      I.px >= I.hi48 * 0.999 &&
      I.z24 > P.addZ24 &&
      I.z96 > 0 &&
      w < P.maxW
    ) {
      s.added += 1;
      s.forced = false; // a real trend developed; manage it as a trend position from here
      return buy(a, P.addPct, c.t, e);
    }
    return HOLD;
  }

  // Flat. Guarantee at least one filled trade: near the end, take a minimum position
  // in the asset with the strongest 24h trend if we have never traded.
  if (trades === 0 && pending.length === 0 && k >= P.forceStep && k < P.lastBuyStep) {
    let best: string | null = null;
    let bz = -Infinity;
    for (const [name, st] of assets) {
      if (st.lastZ96 !== null && st.lastZ96 > bz) {
        bz = st.lastZ96;
        best = name;
      }
    }
    if (best === a) return buy(a, 20, c.t, e, true);
  }

  if (I === null || k >= P.lastBuyStep || k < s.coolUntil) return HOLD;

  let nHeld = 0;
  let totW = 0;
  for (const [name, q] of pos) {
    if (q > 0n) {
      nHeld += 1;
      const lc = assets.get(name)?.latestClose;
      if (lc !== null && lc !== undefined && e > 0n) totW += Number((q * lc) / PBTC) / Number(e);
    }
  }

  let up =
    I.px > I.es &&
    I.ef > I.es &&
    I.z24 > P.entryZ24 &&
    I.z96 > P.entryZ96 &&
    marketZ() > P.mktZ &&
    I.vol <= P.maxVol; // extreme-vol regime: next-open fills can gap through stops; stay in BTC
  if (dd > P.brakeDd && I.z24 < P.brakeZ24) up = false;
  if (up && nHeld < P.maxPos && totW < P.maxTot) {
    const base = I.z24 > P.hiZ24 ? P.entryPctHi : P.entryPct;
    let pct = Math.round((base * P.volRef) / Math.max(I.vol, 0.0015));
    pct = Math.max(20, Math.min(55, pct));
    // Position-cap guards: respect both the per-asset entry cap and the total
    // invested-weight cap after this buy fills, not just before it. If the
    // remaining headroom cannot fund the 20% minimum order, skip the entry.
    const headroomPct = Math.floor(Math.min(P.maxEntryW, P.maxTot - totW) * 100);
    if (headroomPct < 20) return HOLD;
    pct = Math.min(pct, headroomPct);
    return buy(a, pct, c.t, e);
  }
  return HOLD;
}

function parseCandle(line: string): Candle | null {
  try {
    const x: unknown = JSON.parse(line);
    if (x === null || typeof x !== 'object' || Array.isArray(x)) return null;
    const o = x as Record<string, unknown>;
    if (typeof o.asset !== 'string' || o.asset.length === 0 || o.asset.length > 32) return null;
    if (typeof o.t !== 'number' || !Number.isSafeInteger(o.t) || o.t <= 0) return null;
    if (typeof o.open !== 'string' || typeof o.close !== 'string') return null;
    // Integer-string prices only: reject decimals/signs/whitespace that BigInt
    // would otherwise throw on or silently misread, and reject absurd magnitudes.
    if (!/^\d{1,30}$/.test(o.open) || !/^\d{1,30}$/.test(o.close)) return null;
    const open = BigInt(o.open);
    const close = BigInt(o.close);
    if (open <= 0n || close <= 0n) return null;
    return { asset: o.asset, t: o.t, o: open, c: close };
  } catch {
    return null;
  }
}

/** Every stdin line (split on "\n" only), each answered before the next is read. */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  const c = parseCandle(line);
  process.stdout.write((c === null ? HOLD : decide(c)) + '\n');
}
