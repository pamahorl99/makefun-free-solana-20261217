// Free Solana hourly bars entry: deep-dip mean reversion with a participation fallback.
//
// Idea, from a parameter search over the kit's dev window (and mirrored /
// volatility-scaled copies of it, so the choice is a plateau rather than a
// spike): hourly Solana assets that fall well below their own trailing mean
// tend to bounce back toward it within the 72-hour scoring window, while a
// plain trend sleeve churned and lost to fees. So:
//
//   - Track each symbol's closes and its trailing 42-bar mean (partial mean
//     early on, so the bot can act from the first bars of a cold 72h window).
//   - Buy, deepest dislocation first, any symbol closing at least 2.5% below
//     that mean. At most 4 positions, each sized at 24% of equity (under the
//     25% weight cap), buys scaled to the cash actually on hand because a
//     same-reply sell's proceeds cannot fund them.
//   - Sell a position whole once its close recovers to 0.75% above the mean:
//     no fixed take-profit (that truncated the uptrend case in testing) and
//     no stop-loss (stops sold the deepest, best bounces in testing).
//   - Participation fallback: if fewer than 4 buys have been sent by bar 36
//     (a calm, rising window where dips never trigger), buy the strongest
//     12-bar momentum symbols once, same sizing, same exit rule. This keeps
//     the entry invested and above the minimum-trades guardrail instead of
//     sitting in cash while buy-and-hold runs away.
//
// Deterministic: no clock, no randomness, no network, no environment reads.

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const MEAN_BARS = 42;
const DIP = 0.025; // buy at >=2.5% below the trailing mean
const EXIT_ABOVE = 0.0075; // sell at >=0.75% above the trailing mean
const MAX_POSITIONS = 4;
const SIZE_BPS = 2400; // 24% of equity per position, and never within 1% of the weight cap
const MIN_HISTORY_BARS = 8; // a mean of fewer closes is noise, not a dislocation signal
const FALLBACK_BAR = 36;
const FALLBACK_MIN_BUYS = 4;
const MOMENTUM_BARS = 12;
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 1000;

const closes = new Map<string, number[]>();
const lastSellBar = new Map<string, number>();
const REENTRY_COOLDOWN_BARS = 2; // after an exit, do not immediately rebuy the same dip
let buyOrdersSent = 0;
let fallbackDone = false;

function mean(symbol: string): number | null {
  const series = closes.get(symbol);
  if (!series || series.length === 0) return null;
  const window = series.slice(-MEAN_BARS);
  let sum = 0;
  for (const value of window) sum += value;
  return sum / window.length;
}

function latest(symbol: string): number | null {
  const series = closes.get(symbol);
  return series && series.length > 0 ? series[series.length - 1] : null;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const series = closes.get(bar.symbol) ?? [];
      series.push(Number(bar.c));
      closes.set(bar.symbol, series);
    }
    if (state.warmingUp) return [];
    const scoredBar = batch.seq - state.warmupBars;

    const sells: SellInput[] = [];
    for (const [symbol, position] of state.positions) {
      const close = latest(symbol);
      const avg = mean(symbol);
      if (close !== null && avg !== null && close >= avg * (1 + EXIT_ABOVE)) {
        sells.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
        lastSellBar.set(symbol, scoredBar);
      }
    }
    const selling = new Set(sells.map((order) => order.symbol));

    const room = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions) - state.positions.size + sells.length;
    const candidates: { symbol: string; deviation: number }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (state.positions.has(symbol)) continue;
      if (scoredBar - (lastSellBar.get(symbol) ?? -Infinity) < REENTRY_COOLDOWN_BARS) continue;
      if ((closes.get(symbol)?.length ?? 0) < MIN_HISTORY_BARS) continue;
      const close = latest(symbol);
      const avg = mean(symbol);
      if (close === null || avg === null || avg <= 0) continue;
      const deviation = close / avg - 1;
      if (deviation <= -DIP) candidates.push({ symbol, deviation });
    }
    candidates.sort((a, b) => a.deviation - b.deviation || (a.symbol < b.symbol ? -1 : 1));

    const picks = candidates.slice(0, Math.max(0, room)).map((candidate) => candidate.symbol);

    if (!fallbackDone && scoredBar >= FALLBACK_BAR && buyOrdersSent + picks.length < FALLBACK_MIN_BUYS) {
      fallbackDone = true;
      const momentum: { symbol: string; change: number }[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol) || picks.includes(symbol)) continue;
        const series = closes.get(symbol);
        if (!series || series.length === 0) continue;
        const then = series[Math.max(0, series.length - 1 - MOMENTUM_BARS)];
        const now = series[series.length - 1];
        if (then > 0) momentum.push({ symbol, change: now / then - 1 });
      }
      momentum.sort((a, b) => b.change - a.change || (a.symbol < b.symbol ? -1 : 1));
      for (const entry of momentum) {
        if (picks.length >= Math.max(0, room)) break;
        picks.push(entry.symbol);
      }
    }

    const buys: BuyInput[] = [];
    if (picks.length > 0 && state.cash > 0n) {
      const sizeBps = BigInt(Math.min(SIZE_BPS, Math.max(0, state.hello.caps.max_weight_bps - 100)));
      let slice = (state.equity * sizeBps) / 10000n;
      const affordable = state.cash / BigInt(picks.length);
      if (affordable < slice) slice = affordable;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      if (slice >= minNotional) {
        for (const symbol of picks) {
          if (selling.has(symbol)) continue;
          buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: BUY_SLIPPAGE_BPS });
        }
      }
    }
    const orders: OrderInput[] = [...sells, ...buys].slice(0, state.hello.caps.max_orders_per_bar);
    // Count only buys that actually leave in the reply, so the participation
    // fallback's trade count cannot be inflated by orders the cap cut off.
    buyOrdersSent += orders.filter((order) => order.side === 'buy').length;
    return orders;
  },
});
