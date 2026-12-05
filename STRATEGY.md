# Strategy: cash-first breakout with volatility-scaled risk

## Objective

The score rewards the closing BTC balance and penalizes the worst peak-to-trough
drawdown along the way. Drawdown is therefore doubly expensive: it drags the equity
path down and shrinks the final multiplier. This rewrite treats BTC cash as the
default position and rents exposure to altcoins only when several independent
witnesses agree that a trend is real. Capital preservation comes first, trend
harvesting second, and every position carries a pre-committed exit so no single
trade can dig a deep hole.

## Signals (per asset, on BTC-quoted 15-minute closes)

- Fast EMA (20 bars, 5 hours) and slow EMA (50 bars, 12.5 hours) of the close,
  plus the fast EMA's one-bar slope.
- Momentum over 16 bars (4 hours) and 64 bars (16 hours).
- A breakout shelf: the highest close of the previous 20 bars, excluding the
  current one.
- Volatility as an exponentially weighted moving average (alpha 0.06) of squared
  one-bar log returns, square-rooted back to a per-bar figure.
- Basket breadth: the share of warmed-up assets whose fast EMA sits above the
  slow EMA with positive 64-bar momentum.

An asset needs 60 closes before it can be traded, so roughly the first 15 hours
are observation only. Duplicate or out-of-order bars are answered with hold and
never double-counted in the statistics; malformed lines also get hold.

## Entry: the four-witness test

A flat asset is bought only when all of the following hold at the same close:

- **Trend witness:** price above the slow EMA, fast EMA above slow EMA, and the
  fast EMA still rising.
- **Breakout witness:** the close reaches at least 99.8% of the 20-bar shelf
  high, i.e. price is pressing on fresh multi-hour highs rather than bouncing
  inside a range.
- **Momentum witness:** 64-bar momentum above +1% with 16-bar momentum also
  positive.
- **Regime witness:** at least half the basket looks healthy (breadth ≥ 50%)
  and this asset's volatility sits in a tradable middle band (0.08%–2% per
  bar). Too quiet and the signals are noise; too wild and next-open fills can
  gap through stops.

Portfolio-level guards apply on top: at most 3 concurrent positions, total
invested weight never above 70% of equity (so at least 30% always stays in
BTC), and while portfolio drawdown from its high-water mark exceeds 8%, entries
additionally require 64-bar momentum of at least +3%.

### Sizing

Entry size is volatility-scaled: a 30%-of-equity baseline multiplied by
`0.004 / vol`, clamped to [20%, 40%], then clipped by the per-name ceiling
(38% weight) and the remaining total-exposure headroom. If the headroom cannot
fund the protocol's 20% minimum order, the entry is skipped instead of forced.
Calm assets therefore earn larger positions than jumpy ones for a similar
drawdown contribution. There is no pyramiding: one entry per position keeps
turnover — and the 0.3% per-fill fee — low.

## Exits: mechanical and pre-committed

Positions are closed in full (no partial trims) when any rule fires:

- **Trailing stop:** exit when the close falls below `peak × (1 − trail)`,
  where `peak` is the highest close since entry and
  `trail = clamp(18 × vol, 2.5%, 7%)`. Once the peak gain exceeds +3%, the
  stop is floored at the entry fill, so a proven winner cannot round-trip into
  a loser.
- **Trend break:** exit when price closes below the fast EMA with 16-bar
  momentum under −0.4%.
- **Absolute loss cap:** exit 6% below the entry fill regardless of the
  trailing stop, bounding gap-down damage.
- **Time stop:** a position held 96 bars (24 hours) with less than +0.4% gain
  is closed; dead weight should not occupy the exposure budget.
- **Cooldown:** after any exit the asset rests for 24 bars (6 hours) before it
  can be re-entered, which prevents stop-and-rebuy churn in choppy markets.

## Endgame and the minimum-trade bar

No new entries from bar 258 of 288: a late entry pays the round-trip fee with
almost no time to earn it back. From bar 284 every open position is liquidated
so the final score is realized in BTC rather than left in open inventory.

Sitting in BTC all session would fail the one-trade requirement, so if nothing
has filled by bar 190 the bot takes a minimum 20% token position in the asset
with the strongest 64-bar momentum. Token positions are on a short leash: they
are closed within 40 bars (or on a −2% dip) unless a genuine trend develops
(price above the slow EMA with 64-bar momentum above +2%), in which case they
graduate to normal management.

## Bookkeeping

The bot mirrors the engine's integer arithmetic with BigInt: BTC cash,
quantities, pending tickets and their settlement at the next bar's open, the
0.3% fee, and mark-to-market equity at latest closes. Buys are capped by free
cash minus already-reserved spends so orders are not rejected for insufficient
funds. Input validation is strict — non-integer or non-positive prices,
malformed timestamps and oversized asset names are answered with hold.
Floating-point math is confined to signal statistics. The bot is fully
deterministic: no randomness, no clock, no network, no files.

## Risk posture

The expected behaviour across regimes: in bear or choppy resamples the
four-witness test rarely passes, so the book stays in BTC near a score of 1.0
with negligible drawdown; in trending resamples it joins confirmed breakouts
with volatility-scaled size, lets the trailing stop ride winners, and keeps at
least 30% of equity in BTC at all times, which bounds the worst drawdown the
score can punish. Parameters were chosen for this robustness profile rather
than to maximize any single practice window.
