import type { BacktestReport, Timeframe } from '../src/types/engine.ts';
import type { RawCandle } from './mt5Client.ts';
import { pipSizeForSymbol } from './mt5Client.ts';
import { analyzeCandles } from './indicators.ts';

interface SimulatedTrade {
  pnl: number;
  returnPct: number;
}

function runChronologicalPass(params: {
  symbol: string;
  candles: RawCandle[];
  strategyId: string;
  slAtrMultiple: number;
  tpAtrMultiple: number;
  spreadPips: number;
  slippagePips: number;
  commissionPerLot: number;
  riskPct: number;
  startingEquity: number;
}): {
  trades: SimulatedTrade[];
  netProfit: number;
  maxDrawdownPct: number;
  winRate: number;
  profitFactor: number;
  avgWin: number;
  avgLoss: number;
  expectancy: number;
  sharpeRatio: number;
} {
  const {
    symbol,
    candles,
    strategyId,
    slAtrMultiple,
    tpAtrMultiple,
    spreadPips,
    slippagePips,
    commissionPerLot,
    riskPct,
    startingEquity,
  } = params;

  const pSize = pipSizeForSymbol(symbol);
  let equity = startingEquity;
  let peakEquity = startingEquity;
  let maxDd = 0;

  let openTrade: {
    direction: 'BUY' | 'SELL';
    entry: number;
    sl: number;
    tp: number;
    lots: number;
    riskAmt: number;
  } | null = null;

  const trades: SimulatedTrade[] = [];
  const warmup = Math.min(60, Math.floor(candles.length * 0.25));

  for (let i = warmup; i < candles.length; i++) {
    const bar = candles[i];

    // 1. Evaluate open trade exit chronologically on current bar (conservative SL-first ordering)
    if (openTrade) {
      let exitPrice: number | null = null;
      if (openTrade.direction === 'BUY') {
        if (bar.low <= openTrade.sl) exitPrice = openTrade.sl - slippagePips * pSize;
        else if (bar.high >= openTrade.tp) exitPrice = openTrade.tp - slippagePips * pSize;
      } else {
        if (bar.high >= openTrade.sl) exitPrice = openTrade.sl + slippagePips * pSize;
        else if (bar.low <= openTrade.tp) exitPrice = openTrade.tp + slippagePips * pSize;
      }

      if (exitPrice !== null) {
        const diffPips =
          openTrade.direction === 'BUY'
            ? (exitPrice - openTrade.entry) / pSize
            : (openTrade.entry - exitPrice) / pSize;
        const pipValPerLot = symbol.includes('JPY') ? 6.6 : 10.0;
        const grossPnl = diffPips * openTrade.lots * pipValPerLot;
        const cost = (spreadPips * openTrade.lots * pipValPerLot) + commissionPerLot * openTrade.lots;
        const net = Number((grossPnl - cost).toFixed(2));
        const retPct = equity > 0 ? (net / equity) * 100 : 0;

        equity += net;
        if (equity > peakEquity) peakEquity = equity;
        const dd = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0;
        if (dd > maxDd) maxDd = dd;

        trades.push({ pnl: net, returnPct: retPct });
        openTrade = null;
      }
      continue;
    }

    // 2. Analyze strictly past+current window [0..i] (zero look-ahead bias)
    const slice = candles.slice(Math.max(0, i - 220), i + 1);
    const { snapshot } = analyzeCandles(symbol, slice);

    let signalDir: 'BUY' | 'SELL' | null = null;
    if (strategyId === 'STRAT_BREAKOUT_RETEST') {
      if (snapshot.breakoutRetest === 'BULLISH_RETEST') signalDir = 'BUY';
      else if (snapshot.breakoutRetest === 'BEARISH_RETEST') signalDir = 'SELL';
    } else if (strategyId === 'STRAT_MEAN_REVERSION_BB') {
      if (bar.close <= snapshot.bbLower && snapshot.rsi14 <= 35) signalDir = 'BUY';
      else if (bar.close >= snapshot.bbUpper && snapshot.rsi14 >= 65) signalDir = 'SELL';
    } else {
      // STRAT_TREND_PULLBACK
      if (snapshot.ema20 > snapshot.ema50 && snapshot.adx14 >= 20 && snapshot.rsi14 >= 45 && snapshot.rsi14 <= 66) {
        signalDir = 'BUY';
      } else if (
        snapshot.ema20 < snapshot.ema50 &&
        snapshot.adx14 >= 20 &&
        snapshot.rsi14 >= 34 &&
        snapshot.rsi14 <= 55
      ) {
        signalDir = 'SELL';
      }
    }

    if (!signalDir || i + 1 >= candles.length) continue;

    // Enter at next bar open to strictly avoid look-ahead bias
    const nextOpen = candles[i + 1].open;
    const slPips = Math.max(12, Math.round(snapshot.atrPips * slAtrMultiple));
    const tpPips = Math.round(snapshot.atrPips * tpAtrMultiple);
    const entry =
      signalDir === 'BUY' ? nextOpen + slippagePips * pSize : nextOpen - slippagePips * pSize;
    const sl =
      signalDir === 'BUY' ? entry - slPips * pSize : entry + slPips * pSize;
    const tp =
      signalDir === 'BUY' ? entry + tpPips * pSize : entry - tpPips * pSize;

    const riskAmt = (equity * riskPct) / 100;
    const pipValPerLot = symbol.includes('JPY') ? 6.6 : 10.0;
    const lots = Math.max(0.01, Number((riskAmt / (slPips * pipValPerLot)).toFixed(2)));

    openTrade = { direction: signalDir, entry, sl, tp, lots, riskAmt };
  }

  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
  const netProfit = Number((equity - startingEquity).toFixed(2));
  const winRate = trades.length > 0 ? Number(((wins.length / trades.length) * 100).toFixed(1)) : 0;
  const profitFactor =
    grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 99 : 0;
  const avgWin = wins.length > 0 ? Number((grossWin / wins.length).toFixed(2)) : 0;
  const avgLoss = losses.length > 0 ? Number((grossLoss / losses.length).toFixed(2)) : 0;
  const expectancy = trades.length > 0 ? Number((netProfit / trades.length).toFixed(2)) : 0;

  const meanRet =
    trades.length > 0 ? trades.reduce((s, t) => s + t.returnPct, 0) / trades.length : 0;
  const variance =
    trades.length > 1
      ? trades.reduce((s, t) => s + Math.pow(t.returnPct - meanRet, 2), 0) / (trades.length - 1)
      : 0;
  const stdDev = Math.sqrt(variance);
  const sharpeRatio =
    stdDev > 0 ? Number(((meanRet / stdDev) * Math.sqrt(Math.max(1, trades.length))).toFixed(2)) : 0;

  return {
    trades,
    netProfit,
    maxDrawdownPct: Number(maxDd.toFixed(2)),
    winRate,
    profitFactor,
    avgWin,
    avgLoss,
    expectancy,
    sharpeRatio,
  };
}

export function runWalkForwardBacktest(params: {
  id: string;
  symbol: string;
  timeframe: Timeframe;
  strategyId: string;
  mode: 'HISTORICAL' | 'OUT_OF_SAMPLE' | 'WALK_FORWARD';
  candles: RawCandle[];
  spreadPips: number;
  slippagePips: number;
  commissionPerLot?: number;
  riskPct?: number;
  startingEquity?: number;
}): BacktestReport {
  const {
    id,
    symbol,
    timeframe,
    strategyId,
    mode,
    candles,
    spreadPips,
    slippagePips,
    commissionPerLot = 7.0,
    riskPct = 0.5,
    startingEquity = 10000,
  } = params;

  const splitIdx = Math.floor(candles.length * 0.7);
  const inSampleCandles = candles.slice(0, splitIdx);
  const outSampleCandles = candles.slice(splitIdx);

  const fullResult = runChronologicalPass({
    symbol,
    candles: mode === 'OUT_OF_SAMPLE' ? outSampleCandles : candles,
    strategyId,
    slAtrMultiple: 1.1,
    tpAtrMultiple: 2.2,
    spreadPips,
    slippagePips,
    commissionPerLot,
    riskPct,
    startingEquity,
  });

  const inSampleCount =
    mode === 'HISTORICAL'
      ? fullResult.trades.length
      : runChronologicalPass({
          symbol,
          candles: inSampleCandles,
          strategyId,
          slAtrMultiple: 1.1,
          tpAtrMultiple: 2.2,
          spreadPips,
          slippagePips,
          commissionPerLot,
          riskPct,
          startingEquity,
        }).trades.length;

  const outSampleCount =
    mode === 'OUT_OF_SAMPLE'
      ? fullResult.trades.length
      : runChronologicalPass({
          symbol,
          candles: outSampleCandles,
          strategyId,
          slAtrMultiple: 1.1,
          tpAtrMultiple: 2.2,
          spreadPips,
          slippagePips,
          commissionPerLot,
          riskPct,
          startingEquity,
        }).trades.length;

  // Walk-forward 3 rolling folds
  const folds: BacktestReport['folds'] = [];
  if (candles.length >= 180) {
    const foldSize = Math.floor(candles.length / 3);
    for (let f = 0; f < 3; f++) {
      const seg = candles.slice(f * foldSize, (f + 1) * foldSize);
      const mid = Math.floor(seg.length * 0.7);
      const isRes = runChronologicalPass({
        symbol,
        candles: seg.slice(0, mid),
        strategyId,
        slAtrMultiple: 1.1,
        tpAtrMultiple: 2.2,
        spreadPips,
        slippagePips,
        commissionPerLot,
        riskPct,
        startingEquity,
      });
      const oosRes = runChronologicalPass({
        symbol,
        candles: seg.slice(mid),
        strategyId,
        slAtrMultiple: 1.1,
        tpAtrMultiple: 2.2,
        spreadPips,
        slippagePips,
        commissionPerLot,
        riskPct,
        startingEquity,
      });
      folds.push({
        fold: f + 1,
        inSampleReturnPct: Number(((isRes.netProfit / startingEquity) * 100).toFixed(2)),
        outOfSampleReturnPct: Number(((oosRes.netProfit / startingEquity) * 100).toFixed(2)),
        trades: oosRes.trades.length,
        winRate: oosRes.winRate,
      });
    }
  }

  // Parameter sensitivity check across SL/TP ratios
  const sensitivity = [
    { label: 'SL 1.0x / TP 1.8x ATR', sl: 1.0, tp: 1.8 },
    { label: 'SL 1.1x / TP 2.2x ATR', sl: 1.1, tp: 2.2 },
    { label: 'SL 1.4x / TP 2.8x ATR', sl: 1.4, tp: 2.8 },
  ].map((cfg) => {
    const r = runChronologicalPass({
      symbol,
      candles,
      strategyId,
      slAtrMultiple: cfg.sl,
      tpAtrMultiple: cfg.tp,
      spreadPips,
      slippagePips,
      commissionPerLot,
      riskPct,
      startingEquity,
    });
    return {
      paramLabel: cfg.label,
      netProfit: r.netProfit,
      profitFactor: r.profitFactor,
      maxDrawdownPct: r.maxDrawdownPct,
    };
  });

  return {
    id,
    symbol,
    timeframe,
    strategyId,
    mode,
    candlesEvaluated: candles.length,
    inSampleTrades: inSampleCount,
    outOfSampleTrades: outSampleCount,
    netProfit: fullResult.netProfit,
    winRate: fullResult.winRate,
    profitFactor: fullResult.profitFactor,
    avgWin: fullResult.avgWin,
    avgLoss: fullResult.avgLoss,
    expectancy: fullResult.expectancy,
    maxDrawdownPct: fullResult.maxDrawdownPct,
    sharpeRatio: fullResult.sharpeRatio,
    spreadCostModelledPips: spreadPips,
    slippageModelledPips: slippagePips,
    commissionPerLot,
    createdAt: new Date().toISOString(),
    folds,
    sensitivity,
  };
}
