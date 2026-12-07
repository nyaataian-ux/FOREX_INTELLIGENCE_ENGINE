import type { IndicatorSnapshot, MarketRegime, MlPrediction } from '../src/types/engine.ts';

export interface MlInputFeatures {
  symbol: string;
  lastClose: number;
  spreadPips: number;
  primary: IndicatorSnapshot;
  higherTf?: IndicatorSnapshot;
  directionHint: 'BUY' | 'SELL' | 'NEUTRAL';
}

export interface MlModelPredictor {
  version: string;
  predict(features: MlInputFeatures): MlPrediction;
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

export class HybridRegimeCalibrationModel implements MlModelPredictor {
  public readonly version = 'fie-regime-calib-v1.0';

  public classifyRegime(ind: IndicatorSnapshot): MarketRegime {
    const bbWidthRatio =
      ind.bbMiddle > 0 ? (ind.bbUpper - ind.bbLower) / ind.bbMiddle : 0;
    if (bbWidthRatio > 0.018 || ind.atrPips > 95) {
      return 'HIGH_VOLATILITY';
    }
    if (ind.adx14 >= 22) {
      if (ind.ema20 > ind.ema50 && ind.plusDi > ind.minusDi) return 'TRENDING_UP';
      if (ind.ema20 < ind.ema50 && ind.minusDi > ind.plusDi) return 'TRENDING_DOWN';
    }
    return 'RANGING';
  }

  public predict(features: MlInputFeatures): MlPrediction {
    const { primary, higherTf, directionHint, spreadPips } = features;
    const regime = this.classifyRegime(primary);
    const drivers: string[] = [];
    let logit = -0.35;

    // 1. Trend & EMA Alignment
    if (directionHint === 'BUY' && primary.ema20 > primary.ema50) {
      logit += 0.55;
      drivers.push('EMA20 > EMA50 bullish slope');
      if (primary.ema50 > primary.ema200) {
        logit += 0.35;
        drivers.push('Macro EMA50 > EMA200 alignment');
      }
    } else if (directionHint === 'SELL' && primary.ema20 < primary.ema50) {
      logit += 0.55;
      drivers.push('EMA20 < EMA50 bearish slope');
      if (primary.ema50 < primary.ema200) {
        logit += 0.35;
        drivers.push('Macro EMA50 < EMA200 alignment');
      }
    } else if (directionHint === 'NEUTRAL') {
      logit -= 0.4;
      drivers.push('No directional EMA alignment');
    }

    // 2. ADX Trend Strength
    if (primary.adx14 >= 25) {
      logit += 0.4;
      drivers.push(`ADX ${primary.adx14} confirms active trend`);
    } else if (primary.adx14 < 16) {
      logit -= 0.35;
      drivers.push(`Low ADX ${primary.adx14} indicates weak trend`);
    }

    // 3. MACD Momentum Confirmation
    if (
      (directionHint === 'BUY' && primary.macdHistogram > 0) ||
      (directionHint === 'SELL' && primary.macdHistogram < 0)
    ) {
      logit += 0.3;
      drivers.push('MACD histogram aligned with setup direction');
    }

    // 4. RSI Balance (avoid chasing extreme exhaustion)
    if (directionHint === 'BUY' && primary.rsi14 >= 45 && primary.rsi14 <= 66) {
      logit += 0.25;
      drivers.push(`RSI ${primary.rsi14} in constructive bullish band`);
    } else if (directionHint === 'SELL' && primary.rsi14 >= 34 && primary.rsi14 <= 55) {
      logit += 0.25;
      drivers.push(`RSI ${primary.rsi14} in constructive bearish band`);
    } else if (primary.rsi14 > 74 || primary.rsi14 < 26) {
      logit -= 0.45;
      drivers.push(`RSI ${primary.rsi14} extended (exhaustion risk)`);
    }

    // 5. Higher Timeframe Alignment
    if (higherTf && directionHint !== 'NEUTRAL') {
      const htfBull = higherTf.ema20 > higherTf.ema50;
      const htfBear = higherTf.ema20 < higherTf.ema50;
      if ((directionHint === 'BUY' && htfBull) || (directionHint === 'SELL' && htfBear)) {
        logit += 0.5;
        drivers.push('Higher-timeframe EMA trend aligned');
      } else {
        logit -= 0.55;
        drivers.push('Higher-timeframe trend opposes signal');
      }
    }

    // 6. Breakout & Retest Structural Confirmation
    if (
      (directionHint === 'BUY' && primary.breakoutRetest === 'BULLISH_RETEST') ||
      (directionHint === 'SELL' && primary.breakoutRetest === 'BEARISH_RETEST')
    ) {
      logit += 0.45;
      drivers.push(`Confirmed ${primary.breakoutRetest.toLowerCase().replace('_', ' ')}`);
    }

    // 7. Spread friction penalty
    if (spreadPips > primary.atrPips * 0.12) {
      logit -= 0.3;
      drivers.push(`Spread-to-ATR cost elevated (${spreadPips}p vs ${primary.atrPips}p ATR)`);
    }

    const rawScore = Number((sigmoid(logit) * 100).toFixed(1));
    // Conservative Platt-style shrinkage calibration toward base rate (0.52) so raw scores are never overstated
    const shrunkLogit = 0.72 * logit + 0.05;
    const calibratedProbability = Number((sigmoid(shrunkLogit) * 100).toFixed(1));

    const qualityTier: 'HIGH' | 'MEDIUM' | 'LOW' =
      calibratedProbability >= 66 ? 'HIGH' : calibratedProbability >= 58 ? 'MEDIUM' : 'LOW';

    return {
      modelVersion: this.version,
      regime,
      rawScore,
      calibratedProbability,
      qualityTier,
      featureDrivers: drivers,
      disclaimer:
        'Calibrated signal-quality estimate only — not a verified win probability or profit guarantee.',
    };
  }
}

export class ModularMlEngine {
  private model: MlModelPredictor;

  constructor(model?: MlModelPredictor) {
    this.model = model ?? new HybridRegimeCalibrationModel();
  }

  public setModel(model: MlModelPredictor) {
    this.model = model;
  }

  public evaluate(features: MlInputFeatures): MlPrediction {
    return this.model.predict(features);
  }
}
