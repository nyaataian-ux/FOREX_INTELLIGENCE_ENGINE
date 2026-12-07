import type { IndicatorSnapshot } from '../src/types/engine.ts';
import type { RawCandle } from './mt5Client.ts';
import { pipSizeForSymbol, roundPriceForSymbol } from './mt5Client.ts';

function computeEmaSeries(values: number[], period: number): number[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function computeRsi(closes: number[], period = 14): number {
  if (closes.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses += Math.abs(diff);
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return Number((100 - 100 / (1 + rs)).toFixed(2));
}

function computeAdx(candles: RawCandle[], period = 14): { adx: number; plusDi: number; minusDi: number } {
  if (candles.length <= period * 2) {
    return { adx: 20, plusDi: 20, minusDi: 20 };
  }
  const trList: number[] = [];
  const plusDmList: number[] = [];
  const minusDmList: number[] = [];

  for (let i = 1; i < candles.length; i++) {
    const cur = candles[i];
    const prev = candles[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    const upMove = cur.high - prev.high;
    const downMove = prev.low - cur.low;
    const plusDm = upMove > downMove && upMove > 0 ? upMove : 0;
    const minusDm = downMove > upMove && downMove > 0 ? downMove : 0;
    trList.push(tr);
    plusDmList.push(plusDm);
    minusDmList.push(minusDm);
  }

  let smoothTr = trList.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothPlus = plusDmList.slice(0, period).reduce((a, b) => a + b, 0);
  let smoothMinus = minusDmList.slice(0, period).reduce((a, b) => a + b, 0);

  const dxValues: number[] = [];
  let lastPlusDi = 0;
  let lastMinusDi = 0;

  for (let i = period; i < trList.length; i++) {
    smoothTr = smoothTr - smoothTr / period + trList[i];
    smoothPlus = smoothPlus - smoothPlus / period + plusDmList[i];
    smoothMinus = smoothMinus - smoothMinus / period + minusDmList[i];

    const plusDi = smoothTr > 0 ? (smoothPlus / smoothTr) * 100 : 0;
    const minusDi = smoothTr > 0 ? (smoothMinus / smoothTr) * 100 : 0;
    lastPlusDi = plusDi;
    lastMinusDi = minusDi;
    const sum = plusDi + minusDi;
    const dx = sum > 0 ? (Math.abs(plusDi - minusDi) / sum) * 100 : 0;
    dxValues.push(dx);
  }

  const recentDx = dxValues.slice(-period);
  const adx = recentDx.length > 0 ? recentDx.reduce((a, b) => a + b, 0) / recentDx.length : 20;

  return {
    adx: Number(adx.toFixed(2)),
    plusDi: Number(lastPlusDi.toFixed(2)),
    minusDi: Number(lastMinusDi.toFixed(2)),
  };
}

export function analyzeCandles(
  symbol: string,
  candles: RawCandle[]
): {
  snapshot: IndicatorSnapshot;
  chartSeries: { time: string; price: number; ema20: number; ema50: number; ema200: number }[];
} {
  const pSize = pipSizeForSymbol(symbol);
  if (candles.length === 0) {
    return {
      snapshot: {
        ema20: 0,
        ema50: 0,
        ema200: 0,
        rsi14: 50,
        macdLine: 0,
        macdSignal: 0,
        macdHistogram: 0,
        atrPips: 15,
        adx14: 18,
        plusDi: 18,
        minusDi: 18,
        bbUpper: 0,
        bbMiddle: 0,
        bbLower: 0,
        supportLevel: 0,
        resistanceLevel: 0,
        marketStructure: 'CONSOLIDATION',
        breakoutRetest: 'NONE',
      },
      chartSeries: [],
    };
  }

  const closes = candles.map((c) => c.close);
  const ema20Series = computeEmaSeries(closes, 20);
  const ema50Series = computeEmaSeries(closes, 50);
  const ema200Series = computeEmaSeries(closes, 200);

  const ema12 = computeEmaSeries(closes, 12);
  const ema26 = computeEmaSeries(closes, 26);
  const macdSeries = ema12.map((v, i) => v - ema26[i]);
  const macdSignalSeries = computeEmaSeries(macdSeries, 9);

  const lastIdx = candles.length - 1;
  const macdLine = macdSeries[lastIdx];
  const macdSignal = macdSignalSeries[lastIdx];
  const macdHistogram = macdLine - macdSignal;

  // ATR(14)
  const trueRanges: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const prev = candles[i - 1];
    trueRanges.push(
      Math.max(c.high - c.low, Math.abs(c.high - prev.close), Math.abs(c.low - prev.close))
    );
  }
  const atrWindow = trueRanges.slice(-14);
  const atrRaw =
    atrWindow.length > 0 ? atrWindow.reduce((a, b) => a + b, 0) / atrWindow.length : pSize * 15;
  const atrPips = Math.max(2, Number((atrRaw / pSize).toFixed(1)));

  // Bollinger Bands (20, 2)
  const bbSlice = closes.slice(-20);
  const bbMiddle = bbSlice.reduce((a, b) => a + b, 0) / bbSlice.length;
  const variance =
    bbSlice.reduce((sum, v) => sum + Math.pow(v - bbMiddle, 2), 0) / bbSlice.length;
  const stdDev = Math.sqrt(variance);
  const bbUpper = bbMiddle + 2 * stdDev;
  const bbLower = bbMiddle - 2 * stdDev;

  // Support / Resistance from prior swing window (excluding last 3 bars for breakout check)
  const swingWindow = candles.slice(-50, -3);
  const supportRaw =
    swingWindow.length > 0
      ? Math.min(...swingWindow.map((c) => c.low))
      : Math.min(...candles.slice(-20).map((c) => c.low));
  const resistanceRaw =
    swingWindow.length > 0
      ? Math.max(...swingWindow.map((c) => c.high))
      : Math.max(...candles.slice(-20).map((c) => c.high));

  // Market structure using two halves of recent 30 bars
  const recent = candles.slice(-30);
  const midPoint = Math.floor(recent.length / 2);
  const firstHalf = recent.slice(0, midPoint);
  const secondHalf = recent.slice(midPoint);
  const h1 = firstHalf.length > 0 ? Math.max(...firstHalf.map((c) => c.high)) : candles[lastIdx].high;
  const l1 = firstHalf.length > 0 ? Math.min(...firstHalf.map((c) => c.low)) : candles[lastIdx].low;
  const h2 = secondHalf.length > 0 ? Math.max(...secondHalf.map((c) => c.high)) : candles[lastIdx].high;
  const l2 = secondHalf.length > 0 ? Math.min(...secondHalf.map((c) => c.low)) : candles[lastIdx].low;

  let marketStructure: 'HH_HL' | 'LH_LL' | 'CONSOLIDATION' = 'CONSOLIDATION';
  if (h2 > h1 && l2 > l1) marketStructure = 'HH_HL';
  else if (h2 < h1 && l2 < l1) marketStructure = 'LH_LL';

  // Breakout & Retest detection
  const lastCandle = candles[lastIdx];
  const prevCandle = candles[Math.max(0, lastIdx - 1)];
  let breakoutRetest: 'BULLISH_RETEST' | 'BEARISH_RETEST' | 'NONE' = 'NONE';
  const tolerance = atrRaw * 0.35;
  if (
    prevCandle.close > resistanceRaw &&
    lastCandle.low <= resistanceRaw + tolerance &&
    lastCandle.close > resistanceRaw
  ) {
    breakoutRetest = 'BULLISH_RETEST';
  } else if (
    prevCandle.close < supportRaw &&
    lastCandle.high >= supportRaw - tolerance &&
    lastCandle.close < supportRaw
  ) {
    breakoutRetest = 'BEARISH_RETEST';
  }

  const rsi14 = computeRsi(closes, 14);
  const { adx: adx14, plusDi, minusDi } = computeAdx(candles, 14);

  const chartTail = Math.min(80, candles.length);
  const startIdx = candles.length - chartTail;
  const chartSeries = candles.slice(startIdx).map((c, idx) => {
    const absIdx = startIdx + idx;
    return {
      time: c.time.length > 16 ? c.time.slice(11, 16) : c.time,
      price: roundPriceForSymbol(symbol, c.close),
      ema20: roundPriceForSymbol(symbol, ema20Series[absIdx]),
      ema50: roundPriceForSymbol(symbol, ema50Series[absIdx]),
      ema200: roundPriceForSymbol(symbol, ema200Series[absIdx]),
    };
  });

  return {
    snapshot: {
      ema20: roundPriceForSymbol(symbol, ema20Series[lastIdx]),
      ema50: roundPriceForSymbol(symbol, ema50Series[lastIdx]),
      ema200: roundPriceForSymbol(symbol, ema200Series[lastIdx]),
      rsi14,
      macdLine: Number(macdLine.toFixed(6)),
      macdSignal: Number(macdSignal.toFixed(6)),
      macdHistogram: Number(macdHistogram.toFixed(6)),
      atrPips,
      adx14,
      plusDi,
      minusDi,
      bbUpper: roundPriceForSymbol(symbol, bbUpper),
      bbMiddle: roundPriceForSymbol(symbol, bbMiddle),
      bbLower: roundPriceForSymbol(symbol, bbLower),
      supportLevel: roundPriceForSymbol(symbol, supportRaw),
      resistanceLevel: roundPriceForSymbol(symbol, resistanceRaw),
      marketStructure,
      breakoutRetest,
    },
    chartSeries,
  };
}
