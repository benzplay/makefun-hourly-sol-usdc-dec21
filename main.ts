// Hourly SOL/USDC paper bot: diversified start, then slow momentum rotation.
// Paper money only. Deterministic: no clock, no randomness, no network.
import { runBars } from './vendor/makefun-bars.ts';

const ROTATE_EVERY = 12;        // bars between rebalances; churn is the enemy at 10bps a side
const LAST_ROTATION = 60;       // a fresh position needs time to pay its round trip
const MAX_WEIGHT = 0.24;        // stay under the 25% cap with room for drift
const DRIFT_GATE = 0.14;        // skip a rotation that barely changes anything
const SLIPPAGE_BPS = 250;

// Prior tilt before any history exists: liquid majors first, memes last.
const PRIOR: Record<string, number> = {
  SOL: 0.22, WETH: 0.20, JITOSOL: 0.18, RAY: 0.12,
  WIF: 0.10, POPCAT: 0.09, FARTCOIN: 0.09,
};

const closes = new Map<string, number[]>();
let peakEquity = 0;
let startEquity = 0;

function record(state: any): void {
  for (const [symbol, bar] of state.latest) {
    const scale = state.symbols.get(symbol)?.price_scale ?? 6;
    const price = Number(BigInt(bar.c)) / 10 ** scale;
    if (!(price > 0)) continue;
    const series = closes.get(symbol) ?? [];
    // One entry per batch per symbol; a repeated close still counts as a bar.
    series.push(price);
    closes.set(symbol, series);
  }
}

function ret(series: number[], hours: number): number {
  if (series.length <= hours) return 0;
  const then = series[series.length - 1 - hours];
  return then > 0 ? series[series.length - 1] / then - 1 : 0;
}

function hourlyVol(series: number[]): number {
  const tail = series.slice(-25);
  if (tail.length < 3) return 0.02;
  const moves: number[] = [];
  for (let i = 1; i < tail.length; i++) {
    if (tail[i - 1] > 0) moves.push(Math.log(tail[i] / tail[i - 1]));
  }
  const mean = moves.reduce((a, b) => a + b, 0) / moves.length;
  const variance = moves.reduce((a, b) => a + (b - mean) ** 2, 0) / moves.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function score(symbol: string): number {
  const series = closes.get(symbol) ?? [];
  if (series.length < 7) return 0;
  const momentum = 0.45 * ret(series, 6) + 0.35 * ret(series, 12) + 0.20 * ret(series, 24);
  // Reward steady climbs, punish a symbol that only got here by lurching.
  return momentum / (hourlyVol(series) * 8) - Math.max(0, -ret(series, 3)) * 1.5;
}

function targetWeights(state: any): Map<string, number> {
  const symbols = [...state.symbols.keys()];
  const equity = Number(state.equity);
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  // Breadth: how much of the universe is actually rising over 12h.
  const rising = symbols.filter((s) => ret(closes.get(s) ?? [], 12) > 0).length;
  let exposure = 0.45 + 0.55 * (rising / Math.max(symbols.length, 1));
  // Dev window drew down about 6% before recovering; brake a little earlier
  // than feels necessary, because the final window is unseen.
  if (drawdown > 0.09) exposure *= 0.4;
  else if (drawdown > 0.05) exposure *= 0.65;
  exposure = Math.min(exposure, 0.97);

  const raw = new Map<string, number>();
  for (const symbol of symbols) {
    const prior = PRIOR[symbol] ?? 0.08;
    raw.set(symbol, prior * Math.exp(Math.max(-1.2, Math.min(1.2, score(symbol)))));
  }
  const total = [...raw.values()].reduce((a, b) => a + b, 0);
  const weights = new Map<string, number>();
  for (const [symbol, value] of raw) {
    weights.set(symbol, Math.min(MAX_WEIGHT, (value / total) * exposure));
  }
  return weights;
}

function currentWeights(state: any): Map<string, number> {
  const equity = Number(state.equity);
  const weights = new Map<string, number>();
  for (const symbol of state.symbols.keys()) {
    const pos = state.positions.get(symbol);
    const value = pos ? Number(state.value(symbol, pos.qty)) : 0;
    weights.set(symbol, equity > 0 ? value / equity : 0);
  }
  return weights;
}

await runBars({
  onBatch(state: any) {
    record(state);
    if (state.warmingUp) return [];
    if (startEquity === 0) startEquity = Number(state.equity);
    const seq = state.seq;
    const first = seq === state.warmupBars;
    const rotation = seq > state.warmupBars && seq % ROTATE_EVERY === 0 && seq <= LAST_ROTATION;
    if (!first && !rotation) return [];

    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    const target = first
      ? new Map(Object.entries(PRIOR).map(([s, w]) => [s, w * 0.95]))
      : targetWeights(state);
    const current = currentWeights(state);

    if (!first) {
      let drift = 0;
      for (const symbol of state.symbols.keys()) {
        drift += Math.abs((target.get(symbol) ?? 0) - (current.get(symbol) ?? 0));
      }
      if (drift < DRIFT_GATE) return [];
    }

    const orders: any[] = [];
    // Sells first: a sell's proceeds cannot fund a buy in the same reply,
    // so trims go out now and any top-up waits for the next rotation.
    for (const symbol of state.symbols.keys()) {
      const pos = state.positions.get(symbol);
      if (!pos || pos.qty <= 0n) continue;
      const excess = (current.get(symbol) ?? 0) - (target.get(symbol) ?? 0);
      if (excess <= 0.01) continue;
      const fraction = Math.min(1, excess / Math.max(current.get(symbol) ?? 1, 0.0001));
      const qty = (pos.qty * BigInt(Math.floor(fraction * 10000))) / 10000n;
      if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
    }
    let cash = Number(state.cash);
    for (const symbol of state.symbols.keys()) {
      const deficit = (target.get(symbol) ?? 0) - (current.get(symbol) ?? 0);
      if (deficit <= 0.01) continue;
      const spend = Math.min(deficit * equity, cash * 0.98);
      if (spend < 2_000_000) continue; // under $2 is dust against the $1 minimum
      orders.push({
        side: 'buy', symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cash -= spend;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
