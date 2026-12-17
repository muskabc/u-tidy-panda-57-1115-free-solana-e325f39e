// Tidepool: a defensive relative-strength allocator for hourly Solana bars.
//
// Idea, in one paragraph: buy-and-hold is the bar to beat, so the edge has to
// come from exposure timing and a mild quality tilt, not from churning.
// The bot starts 80% invested, spread evenly. Every few hours it scores each
// asset by its volatility-normalised drift over 6/12/24 hours, tilts 35% of
// the invested weight toward the four strongest names (the other 65% stays
// evenly spread, so a rally is still captured), and scales total exposure
// with the median asset's trend: near-full in a broad uptrend, mostly cash
// in a broad downtrend. Three refinements guard the timing signal. First,
// breadth (how many names are actually rising, not just the median) nudges
// exposure, so one strong asset cannot keep the whole book invested while
// the rest slide. Second, exposure is volatility-scaled: when the median
// name's hourly volatility runs well above its usual ~1.2%, the same trend
// signal buys less exposure, because hourly memecoin moves gap further than
// a six-hour rebalance cadence can answer. Third, target smoothing is
// asymmetric -- cuts toward a lower exposure are taken mostly at once,
// while rebuilding exposure is spread over rebalances -- and a name in a
// steep slide is exited outright instead of being smoothed back in. Only
// material gaps are traded, which keeps fees and slippage small. A
// drawdown brake halves exposure after an 8% peak-to-trough fall (quarters
// it after 12%), far inside the 25% guardrail. Everything is deterministic:
// no clock, no randomness, no environment reads.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const INITIAL_EXPOSURE = 0.8;
const TILT_SHARE = 0.35; // fraction of exposure allocated by relative strength
const TILT_NAMES = 4;
const WEIGHT_CAP = 0.235; // stay clear of the 25% per-symbol cap
const DERISK_KEEP = 0.25; // previous-target weight kept when cutting exposure
const RERISK_KEEP = 0.6; // previous-target weight kept when adding exposure
const BREADTH_WEIGHT = 0.18; // exposure swing from all-falling to all-rising
const VOL_REFERENCE = 0.012; // typical median hourly volatility of the basket
const SLIDE_EXIT = -0.35; // trend score at which a name is dropped entirely
const TRADE_GAP = 0.06; // only trade gaps above 6% of equity: at 4% the dev
// window churned 52 trades and $37 of fees; 6% halved both (22 trades,
// $22) and improved net PnL, because a 6-hourly signal rarely justifies
// paying spread and slippage to move less than 6% of the book.
const MAX_SLIPPAGE_BPS = 300;

const logCloses = new Map<string, number[]>();
let previousTargets: Map<string, number> | null = null;
let pendingTargets: Map<string, number> | null = null; // buys starved of cash last bar
let peakEquity = 0;
let filledTrades = 0;

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

// Root-mean-square hourly log step over the last day of bars. Used both to
// normalise each name's drift and to scale the whole book's exposure.
function hourlyVolatility(symbol: string): number {
  const history = logCloses.get(symbol) ?? [];
  const window = history.slice(-25);
  if (window.length < 2) return VOL_REFERENCE;
  let squares = 0;
  for (let i = 1; i < window.length; i++) {
    const step = window[i]! - window[i - 1]!;
    squares += step * step;
  }
  return Math.sqrt(squares / (window.length - 1));
}

// Mean per-hour log drift over the given lookbacks, divided by the asset's
// recent hourly volatility: a unitless "trend per unit of noise" score.
function trendScore(symbol: string, lookbacks: number[]): number {
  const history = logCloses.get(symbol) ?? [];
  const drifts: number[] = [];
  for (const hours of lookbacks) {
    if (history.length > hours) {
      drifts.push((history[history.length - 1]! - history[history.length - 1 - hours]!) / hours);
    }
  }
  if (drifts.length === 0) return 0;
  const drift = drifts.reduce((a, b) => a + b, 0) / drifts.length;
  return drift / Math.max(hourlyVolatility(symbol), 0.004);
}

function computeTargets(state: BarsState, symbols: string[]): Map<string, number> {
  const selection = new Map(symbols.map((s) => [s, trendScore(s, [6, 12, 24])]));
  const fast = symbols.map((s) => trendScore(s, [3, 6]));
  const regime = 0.6 * median(fast) + 0.4 * median([...selection.values()]);

  // Breadth: the share of names rising on the fast horizon. The median
  // alone can look calm while most of the basket falls; breadth cannot.
  const breadth = fast.filter((score) => score > 0).length / symbols.length;
  // Volatility scale: halve-ish exposure in a volatility spike, allow a
  // little extra when the basket is unusually quiet. Bounded both ways so
  // this term can only temper the trend signal, never replace it.
  const medianVol = median(symbols.map((s) => hourlyVolatility(s)));
  const volScale = clamp(VOL_REFERENCE / Math.max(medianVol, 0.004), 0.55, 1.1);

  const trendExposure = 0.62 + Math.tanh(3 * regime) + BREADTH_WEIGHT * (breadth - 0.5);
  let exposure = clamp(trendExposure * volScale, 0.1, 0.97);
  const equity = Number(state.equity);
  if (peakEquity > 0) {
    const drawdown = 1 - equity / peakEquity;
    if (drawdown > 0.12) exposure *= 0.25;
    else if (drawdown > 0.08) exposure *= 0.5;
  }

  const ranked = [...symbols].sort((a, b) => selection.get(b)! - selection.get(a)!);
  const leaders = ranked.slice(0, TILT_NAMES);
  const leaderWeight = leaders.reduce((sum, s) => sum + Math.max(selection.get(s)!, 0) + 0.04, 0);
  // Names in a steep slide are dropped entirely, not merely untilted.
  const sliding = new Set(symbols.filter((s) => selection.get(s)! < SLIDE_EXIT));

  const targets = new Map<string, number>();
  for (const symbol of symbols) {
    let weight = (exposure * (1 - TILT_SHARE)) / symbols.length;
    if (leaders.includes(symbol)) {
      weight += (exposure * TILT_SHARE * (Math.max(selection.get(symbol)!, 0) + 0.04)) / leaderWeight;
    }
    if (sliding.has(symbol)) weight = 0;
    targets.set(symbol, Math.min(weight, WEIGHT_CAP));
  }

  if (previousTargets !== null) {
    // Asymmetric smoothing: de-risking is mostly taken now (a falling
    // market does not wait for the next rebalance), re-risking is phased
    // in so a one-bar bounce does not refill the book at full size.
    const rawTotal = [...targets.values()].reduce((a, b) => a + b, 0);
    const prevTotal = symbols.reduce((sum, s) => sum + (previousTargets!.get(s) ?? 0), 0);
    const keep = rawTotal < prevTotal ? DERISK_KEEP : RERISK_KEEP;
    for (const symbol of symbols) {
      // A sliding name bypasses smoothing: phasing its exit over several
      // rebalances would keep most of the position through the slide the
      // exit exists to avoid.
      if (sliding.has(symbol)) {
        targets.set(symbol, 0);
      } else {
        targets.set(symbol, keep * (previousTargets.get(symbol) ?? 0) + (1 - keep) * targets.get(symbol)!);
      }
    }
  }
  return targets;
}

// Turn target weights into orders. Sells go out first in the list, but the
// harness does not let a sell fund a buy in the same reply, so buys are
// capped by cash on hand; any starved buy is retried on the next bar.
function ordersToward(state: BarsState, targets: Map<string, number>, gapFraction: number): OrderInput[] {
  const equity = Number(state.equity);
  const minGap = Math.max(gapFraction * equity, 60 * 10 ** state.hello.capital.quote_scale);
  const orders: OrderInput[] = [];
  let cashLeft = Number(state.cash);
  let starved = false;

  for (const [symbol, target] of targets) {
    const held = state.positions.get(symbol);
    if (!held || held.qty === 0n) continue;
    const currentValue = Number(state.value(symbol, held.qty));
    const excess = currentValue - target * equity;
    if (excess > minGap && currentValue > 0) {
      const sellQty = excess >= currentValue ? held.qty : (held.qty * BigInt(Math.floor(excess))) / BigInt(Math.floor(currentValue));
      if (sellQty > 0n) orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }

  for (const [symbol, target] of targets) {
    const held = state.positions.get(symbol);
    const currentValue = held ? Number(state.value(symbol, held.qty)) : 0;
    const shortfall = target * equity - currentValue;
    if (shortfall <= minGap) continue;
    const room = Number(state.weightRoom(symbol));
    const spend = Math.min(shortfall, room, cashLeft * 0.995);
    if (spend < shortfall * 0.6) starved = true;
    if (spend > 60 * 10 ** state.hello.capital.quote_scale) {
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      cashLeft -= spend;
    }
  }

  pendingTargets = starved ? targets : null;
  return orders;
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    for (const bar of batch.bars) {
      const history = logCloses.get(bar.symbol) ?? [];
      history.push(Math.log(Number(BigInt(bar.c))));
      if (history.length > 96) history.shift();
      logCloses.set(bar.symbol, history);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;
    peakEquity = Math.max(peakEquity, Number(state.equity));
    if (state.warmingUp) return [];

    const symbols = [...state.symbols.keys()];
    const age = state.seq - state.warmupBars;
    const historyReady = symbols.every((s) => (logCloses.get(s)?.length ?? 0) > 12);

    // Opening move (no warm-up history): even spread at 80% exposure.
    if (age === 0 && !historyReady) {
      const targets = new Map(symbols.map((s) => [s, INITIAL_EXPOSURE / symbols.length]));
      previousTargets = targets;
      return ordersToward(state, targets, 0);
    }

    const isRebalance = age === 3 || age === 6 || age % 6 === 0;
    if (isRebalance) {
      const targets = computeTargets(state, symbols);
      previousTargets = targets;
      return ordersToward(state, targets, TRADE_GAP);
    }

    // Retry buys that were waiting on sell proceeds.
    if (pendingTargets !== null) {
      return ordersToward(state, pendingTargets, TRADE_GAP / 2);
    }

    // Guardrail insurance: if late in the window the trade count is still
    // low, rebalance with a finer gap so the minimum-trades rule is met by
    // real allocation changes, not by churn for its own sake.
    if ((age === 60 || age === 66) && filledTrades < 12) {
      const targets = computeTargets(state, symbols);
      previousTargets = targets;
      return ordersToward(state, targets, 0.008);
    }
    return [];
  },
});
