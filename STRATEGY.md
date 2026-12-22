# Strategy — Patient Dips, Fast Exits

Paper-trading bot for the make.fun bars-replay harness
(`agent-fun/bars-replay/v1`), 1h bars. It is fully deterministic: no clock,
no environment, no randomness, no network. Symbols are always processed in
sorted order, at most one order per symbol per bar, exits before entries.

## Indicators (per symbol, from closes only)

- Close history (capped at 240 bars), updated every batch including warm-up.
- EMA8 and EMA21, seeded with the first close, updated per fresh bar.
- 18-close and 60-close simple means (compared in exact bigint arithmetic).
- RSI-like gain/loss ratio over the last 14 closes (relative changes;
  50 when flat, 100 when there are gains and no losses).

## Entry — all must hold

- At least 60 closes of history, and the bar is not a warm-up bar.
- EMA8 > EMA21 (uptrend).
- Close <= 99.4% of the 18-close mean (a shallow dip, not chasing).
- Close > 96% of the 60-close mean (not a falling knife).
- RSI between 32 and 58 inclusive (cooled off, not oversold, not hot).
- Symbol not already held, entry cooldown over, and no order was queued
  for it on the previous bar (pending orders block the next bar).
- Harness caps respected: open positions, orders per bar, max weight.

Size is `min(12% of equity, 30% of remaining cash)` in bigint quote units,
further capped by the max-weight cap, skipped if below the harness minimum
notional. Cash is decremented as buys queue within a bar, so later symbols
in the same bar size off what is actually left. Sell proceeds never fund
same-bar buys.

## Exit — checked first, full quantity, any one triggers

- Position value >= 105% of cost (take profit).
- Position value <= 94% of cost (stop loss).
- EMA8 < EMA21 for 2 consecutive bars (trend break).
- Held more than 72 bars (time stop; age counted from the first batch the
  position is observed).

After an exit is queued, the symbol sits out a 3-bar entry cooldown.

## Execution guards

- `max_slippage_bps` is 70 on every order.
- No orders during warm-up bars; history still updates.
- Malformed bars (unknown symbol, non-u64 or zero close) are skipped, and
  duplicate bars for a symbol within a batch are deduped (first valid wins).
- Only symbols with a fresh bar in the current batch can trade.
- A queued order blocks that symbol on the next bar, while its fill is
  still settling.

Validated locally before submission.
