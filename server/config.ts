import type { EngineConfig, EnvironmentRiskProfile, Timeframe } from '../src/types/engine.ts';

function parseBool(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined || val === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(val.trim().toLowerCase());
}

function parseNum(val: string | undefined, fallback: number): number {
  if (val === undefined || val === '') return fallback;
  const parsed = Number(val);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export const VALID_TIMEFRAMES: Timeframe[] = ['M5', 'M15', 'M30', 'H1', 'H4', 'D1'];

export function parseTimeframe(val: string | undefined, fallback: Timeframe = 'M15'): Timeframe {
  const upper = (val ?? fallback).trim().toUpperCase() as Timeframe;
  return VALID_TIMEFRAMES.includes(upper) ? upper : fallback;
}

export function getConfirmationTimeframe(primary: Timeframe): Timeframe {
  switch (primary) {
    case 'M5':
      return 'M15';
    case 'M15':
      return 'H1';
    case 'M30':
      return 'H4';
    case 'H1':
      return 'H4';
    case 'H4':
      return 'D1';
    case 'D1':
      return 'D1';
  }
}

export function createInitialConfig(): EngineConfig {
  const rawSymbols = (process.env.FIE_SYMBOLS || 'EURUSD,GBPUSD,USDJPY')
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean);

  const defaultTimeframe = parseTimeframe(process.env.FIE_DEFAULT_TIMEFRAME, 'M15');

  const demoProfile: EnvironmentRiskProfile = {
    riskPerTradePct: parseNum(process.env.FIE_RISK_PER_TRADE_PCT, 0.5),
    maxDailyLossPct: parseNum(process.env.FIE_MAX_DAILY_LOSS_PCT, 2.5),
    maxTotalDrawdownPct: parseNum(process.env.FIE_MAX_TOTAL_DRAWDOWN_PCT, 6.0),
    maxOpenPositions: Math.max(1, Math.round(parseNum(process.env.FIE_MAX_OPEN_POSITIONS, 4))),
    maxCorrelatedExposure: Math.max(
      1,
      Math.round(parseNum(process.env.FIE_MAX_CORRELATED_EXPOSURE, 2))
    ),
    maxAggregateExposurePct: 3.0,
    maxBatchRiskPct: parseNum(process.env.FIE_MAX_BATCH_RISK_PCT, 2.0),
    maxSpreadPips: parseNum(process.env.FIE_MAX_SPREAD_PIPS, 2.2),
    maxSlippagePips: parseNum(process.env.FIE_MAX_SLIPPAGE_PIPS, 1.5),
  };

  // LIVE mode always keeps stricter separate limits by default
  const liveProfile: EnvironmentRiskProfile = {
    riskPerTradePct: parseNum(process.env.FIE_LIVE_RISK_PER_TRADE_PCT, 0.35),
    maxDailyLossPct: parseNum(process.env.FIE_LIVE_MAX_DAILY_LOSS_PCT, 1.5),
    maxTotalDrawdownPct: parseNum(process.env.FIE_LIVE_MAX_TOTAL_DRAWDOWN_PCT, 4.0),
    maxOpenPositions: Math.max(1, Math.round(parseNum(process.env.FIE_LIVE_MAX_OPEN_POSITIONS, 3))),
    maxCorrelatedExposure: Math.max(
      1,
      Math.round(parseNum(process.env.FIE_MAX_CORRELATED_EXPOSURE, 2))
    ),
    maxAggregateExposurePct: 2.0,
    maxBatchRiskPct: parseNum(process.env.FIE_LIVE_MAX_BATCH_RISK_PCT, 1.25),
    maxSpreadPips: parseNum(process.env.FIE_MAX_SPREAD_PIPS, 1.8),
    maxSlippagePips: parseNum(process.env.FIE_MAX_SLIPPAGE_PIPS, 1.0),
  };

  return {
    environment: 'DEMO',
    liveActivated: false,
    killSwitchActive: false,
    autoScanEnabled: false,
    scanIntervalSeconds: Math.max(15, Math.round(parseNum(process.env.FIE_SCAN_INTERVAL_SECONDS, 60))),
    symbols: rawSymbols.length > 0 ? rawSymbols : ['EURUSD', 'GBPUSD', 'USDJPY'],
    enableIndicesAndCommodities: false,
    extraInstruments: [],
    symbolPrefix: process.env.FIE_SYMBOL_PREFIX || '',
    symbolSuffix: process.env.FIE_SYMBOL_SUFFIX || '',
    defaultTimeframe,
    confirmationTimeframe: getConfirmationTimeframe(defaultTimeframe),
    candleCount: Math.max(100, Math.min(3000, Math.round(parseNum(process.env.FIE_CANDLE_COUNT, 1500)))),
    mlConfidenceThreshold: Math.min(
      95,
      Math.max(50, Math.round(parseNum(process.env.FIE_ML_CONFIDENCE_THRESHOLD, 60)))
    ),
    minRiskReward: 1.5,
    batchExpiryMinutes: Math.max(5, Math.round(parseNum(process.env.FIE_BATCH_EXPIRY_MINUTES, 45))),
    sessionStartUtc: Math.min(23, Math.max(0, Math.round(parseNum(process.env.FIE_SESSION_START_UTC, 7)))),
    sessionEndUtc: Math.min(23, Math.max(0, Math.round(parseNum(process.env.FIE_SESSION_END_UTC, 20)))),
    staleDataSeconds: Math.max(5, Math.round(parseNum(process.env.FIE_STALE_DATA_SECONDS, 60))),
    demoOnly: parseBool(process.env.FIE_DEMO_ONLY, true),
    executionEnabled: parseBool(process.env.FIE_EXECUTION_ENABLED, true),
    requireOrderConfirmation: parseBool(process.env.FIE_REQUIRE_ORDER_CONFIRMATION, true),
    demoProfile,
    liveProfile,
    mt5Server: process.env.MT5_SERVER || '',
    mt5Login: process.env.MT5_LOGIN || '',
  };
}

export function getActiveProfile(config: EngineConfig): EnvironmentRiskProfile {
  return config.environment === 'LIVE' ? config.liveProfile : config.demoProfile;
}
