# Strategy: drawdown-aware trend following

## Objective

The score is `final BTC × (1 − worst drawdown)`. That makes drawdown doubly expensive: a 5%
drawdown both lowers the equity path and multiplies the final result by 0.95. So this bot is
built to keep drawdowns shallow first and to harvest trends second. Sitting in BTC scores
exactly 1.0 (but ranks below every entry that traded), so the bot only risks capital when the
evidence for an uptrend is statistically decisive, and it caps the loss of every position.

## Signals (per asset, on BTC-quoted 15-minute closes)

- EMA12 and EMA36 of the close.
- Momentum z-scores: 6-hour (24 bars) and 24-hour (96 bars) log-momentum divided by
  `vol × sqrt(bars)`, where `vol` is the RMS of the last 48 one-bar log returns. A z-score
  above ~1.45 means the move is large relative to what noise alone produces over that horizon.
  The vol used for z-scores is floored at 0.04% so near-zero-vol stretches cannot manufacture
  large z-scores from trivial moves; indicators still return in that regime so stops keep
  protecting open positions. Windows containing zero, negative or non-finite closes yield no
  signal, and duplicate or out-of-order candles for an asset are answered with hold without
  double-counting the close.
- Market regime: the mean 24-hour z-score across ETH, SOL and RAY.

Indicators need 26 closes, so the first ~6.5 hours are observation only.

## Entry

An asset is bought only when all of these hold:

- price above EMA36 and EMA12 above EMA36 (trend alignment),
- 6h z-score > 1.45 and 24h z-score > 0.35 (decisive short trend with day-scale confirmation),
- market regime z > 0.4 (the move is broad, not one asset's noise),
- 15-minute vol at or below 3% (above that, next-open fills can gap through stops),
- fewer than 2 positions open and total invested weight below 88% (a BTC buffer of at
  least 12% is always kept).

Position size is volatility-targeted: 34% of holdings (50% when the 6h z-score exceeds 2.0),
scaled by `0.0035 / vol` and clamped to [20%, 55%], then further capped so the fill cannot
push the asset above 55% weight or total invested weight above 88%; if the remaining
headroom cannot fund the 20% minimum order the entry is skipped. A calmer asset therefore
gets a larger position than a jumpy one for the same expected drawdown contribution, and no
single entry can dominate the book.

## Position management

- **Pyramiding:** one add of 22% when price is at a new 48-bar high with 6h z > 1.0 and
  24h z > 0, while the asset's weight is under 60%.
- **Trailing stop:** exit when the close falls below `peak × (1 − stop)`, where
  `stop = clamp(10 × vol, 3.4%, 6.0%)` and `peak` is the highest close since entry. Once the
  peak gain exceeds 2.5%, the stop never goes below `entry × 1.002`, locking in the round-trip
  fee and a small profit.
- **Hard loss cap:** independently of the trailing stop, exit if the close falls more than
  5.5% below the entry fill, so a gap-down from a barely-profitable peak cannot exceed the
  per-position loss budget.
- **Trend exit:** exit when price is below EMA36 and 6h momentum is below −0.6%.
- **Trim:** a position above 72% of holdings is trimmed toward 55%.
- **Cooldown:** after any exit, the asset cannot be re-entered for 20 bars (5 hours), which
  prevents stop-and-rebuy churn in chop.
- **Portfolio brake:** while portfolio drawdown from its equity peak exceeds 6%, new entries
  require a 6h z-score of at least 2.2 (an exceptional trend), so the bot stops digging in a
  losing regime but can still join a decisive reversal.

## Endgame and the minimum-trade bar

No new buys from step 274 of 288: a late entry pays the 0.6% round-trip fee with almost no
time to earn it back. Stops stay active to the end. If no trade has filled by step 216, the
bot buys a minimum 20% position in the asset with the strongest 24h z-score so the entry
clears the one-trade bar; that forced position gets a tighter 2% stop and a 48-bar time exit
if it has not gained 0.6%, so the insurance costs as little as possible.

## Bookkeeping

The bot mirrors the engine's integer arithmetic with BigInt: BTC balance, quantities, pending
orders and their fills at the next candle's open, the 0.3% fee, and total holdings marked at
latest closes. Buys are capped by free BTC minus pending spends so they are not rejected for
insufficient funds. Input is validated strictly: non-integer or non-positive prices, malformed
timestamps and oversized asset names are answered with hold, as are duplicate or out-of-order
candles. Floats are used only for signal statistics. The bot is deterministic: no
randomness, no clock, no network, no files — identical input produces identical decisions.

## Validation

On the practice window (2026-12-01 to 2026-12-04) `grade-local` reports score
1.017441 BTC (final BTC 1.036774, worst drawdown 1.86%, 7 trades, 0 rejected decisions)
after the risk-cap and signal-threshold revision described above (previously 1.022537 with
2.06% drawdown: the revision trades a little practice-window upside for a shallower worst
drawdown, which is the quantity the score penalizes twice).
Parameters were chosen for robustness across block-bootstrapped variants of the practice data
(bull, bear, high-volatility and calm resamples), not to maximize the practice score: in bear
resamples the bot stays near 0.99 by remaining in BTC, and in bull resamples it captures most
of the trend while keeping drawdowns near 1–2%.
