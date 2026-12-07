import type {
  AccountSnapshot,
  ApprovalBatch,
  BrokerSymbolSpec,
  EconomicEvent,
  EngineConfig,
  MarketQuote,
  Opportunity,
  Position,
  StrategyStats,
} from '../src/types/engine.ts';
import { getActiveProfile } from './config.ts';
import { pipSizeForSymbol, roundPriceForSymbol } from './mt5Client.ts';
import {
  analyzeBatchCorrelationAndRisk,
  calculatePositionSize,
  evaluateOpportunityRisk,
} from './riskManager.ts';

export async function fetchEconomicCalendar(
  watchedCurrencies: string[]
): Promise<EconomicEvent[]> {
  const feedUrl = process.env.FIE_NEWS_FEED_URL?.trim();
  if (!feedUrl) return [];

  try {
    const parsed = new URL(feedUrl);
    if (parsed.protocol !== 'https:') return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(feedUrl, { signal: controller.signal });
    clearTimeout(timer);
    if (!res.ok) return [];
    const raw = (await res.json()) as unknown;
    if (!Array.isArray(raw)) return [];

    const now = Date.now();
    const events: EconomicEvent[] = [];
    for (const item of raw.slice(0, 40)) {
      const rec = item as Record<string, unknown>;
      const currency = String(rec.currency ?? rec.country ?? '').toUpperCase().slice(0, 3);
      if (watchedCurrencies.length > 0 && currency && !watchedCurrencies.includes(currency)) {
        continue;
      }
      const timeUtc = String(rec.date ?? rec.timeUtc ?? '');
      const ts = Date.parse(timeUtc);
      if (!Number.isFinite(ts)) continue;
      const minutesAway = Math.round((ts - now) / 60000);
      if (minutesAway < -60 || minutesAway > 720) continue;

      const impactRaw = String(rec.impact ?? 'LOW').toUpperCase();
      const impact: 'HIGH' | 'MEDIUM' | 'LOW' =
        impactRaw.includes('HIGH') ? 'HIGH' : impactRaw.includes('MED') ? 'MEDIUM' : 'LOW';

      events.push({
        id: String(rec.id ?? `${currency}-${ts}`),
        timeUtc: new Date(ts).toISOString(),
        currency: currency || 'USD',
        impact,
        title: String(rec.title ?? 'Scheduled Economic Release'),
        minutesAway,
      });
    }
    return events;
  } catch {
    return [];
  }
}

function selectStrategyForQuote(
  quote: MarketQuote,
  strategies: StrategyStats[]
): { strategyId: string; direction: 'BUY' | 'SELL'; evidence: string[]; invalidations: string[] } | null {
  const ind = quote.indicators;
  if (!ind) return null;

  const isEnabled = (id: string) => strategies.find((s) => s.strategyId === id)?.enabled !== false;

  // 1. Structure Breakout & Retest
  if (ind.breakoutRetest === 'BULLISH_RETEST' && isEnabled('STRAT_BREAKOUT_RETEST')) {
    return {
      strategyId: 'STRAT_BREAKOUT_RETEST',
      direction: 'BUY',
      evidence: [
        `Bullish breakout & retest above resistance ${ind.resistanceLevel}`,
        `Market structure ${ind.marketStructure}, ADX ${ind.adx14}`,
      ],
      invalidations: [
        `Candle close back below ${ind.supportLevel}`,
        `Spread widening above configured cap`,
      ],
    };
  }
  if (ind.breakoutRetest === 'BEARISH_RETEST' && isEnabled('STRAT_BREAKOUT_RETEST')) {
    return {
      strategyId: 'STRAT_BREAKOUT_RETEST',
      direction: 'SELL',
      evidence: [
        `Bearish breakdown & retest below support ${ind.supportLevel}`,
        `Market structure ${ind.marketStructure}, ADX ${ind.adx14}`,
      ],
      invalidations: [
        `Candle close back above ${ind.resistanceLevel}`,
        `Spread widening above configured cap`,
      ],
    };
  }

  // 2. EMA 20/50 Trend Pullback
  if (quote.trendBias !== 'NEUTRAL' && quote.mtfAligned && isEnabled('STRAT_TREND_PULLBACK')) {
    const dir = quote.trendBias;
    if (
      (dir === 'BUY' && ind.rsi14 >= 42 && ind.rsi14 <= 68 && ind.macdHistogram >= 0) ||
      (dir === 'SELL' && ind.rsi14 >= 32 && ind.rsi14 <= 58 && ind.macdHistogram <= 0)
    ) {
      return {
        strategyId: 'STRAT_TREND_PULLBACK',
        direction: dir,
        evidence: [
          `EMA(20) ${ind.ema20} vs EMA(50) ${ind.ema50} with higher-timeframe alignment`,
          `RSI(14) ${ind.rsi14} and MACD histogram supporting ${dir}`,
        ],
        invalidations: [
          `EMA(20) crossing against ${dir} on primary timeframe`,
          `Higher-timeframe trend reversal`,
        ],
      };
    }
  }

  // 3. Bollinger Volatility Mean Reversion (only in RANGING regime)
  if (
    quote.ml?.regime === 'RANGING' &&
    isEnabled('STRAT_MEAN_REVERSION_BB')
  ) {
    if (quote.ask <= ind.bbLower && ind.rsi14 <= 34) {
      return {
        strategyId: 'STRAT_MEAN_REVERSION_BB',
        direction: 'BUY',
        evidence: [
          `Price testing lower Bollinger Band (${ind.bbLower}) in ranging regime`,
          `RSI(14) oversold at ${ind.rsi14} near support ${ind.supportLevel}`,
        ],
        invalidations: [`Range breakdown below ${ind.supportLevel}`],
      };
    }
    if (quote.bid >= ind.bbUpper && ind.rsi14 >= 66) {
      return {
        strategyId: 'STRAT_MEAN_REVERSION_BB',
        direction: 'SELL',
        evidence: [
          `Price testing upper Bollinger Band (${ind.bbUpper}) in ranging regime`,
          `RSI(14) overbought at ${ind.rsi14} near resistance ${ind.resistanceLevel}`,
        ],
        invalidations: [`Range breakout above ${ind.resistanceLevel}`],
      };
    }
  }

  return null;
}

export function generateApprovalBatch(params: {
  quotes: MarketQuote[];
  account: AccountSnapshot;
  positions: Position[];
  config: EngineConfig;
  specs: BrokerSymbolSpec[];
  strategies: StrategyStats[];
  calendarEvents: EconomicEvent[];
  batchId: string;
  idGenerator: (prefix: string) => string;
}): ApprovalBatch | null {
  const {
    quotes,
    account,
    positions,
    config,
    specs,
    strategies,
    calendarEvents,
    batchId,
    idGenerator,
  } = params;

  const profile = getActiveProfile(config);
  const nowMs = Date.now();
  const createdAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + config.batchExpiryMinutes * 60 * 1000).toISOString();

  const qualifying: Opportunity[] = [];

  for (const quote of quotes) {
    const spec = specs.find((s) => s.symbol === quote.symbol);
    if (spec && (!spec.validated || !spec.enabled)) {
      continue;
    }

    const setup = selectStrategyForQuote(quote, strategies);
    if (!setup) continue;

    const calibratedProb = quote.ml?.calibratedProbability ?? quote.confidence;
    if (calibratedProb < config.mlConfidenceThreshold) {
      continue;
    }

    // Check high-impact economic news blackout window (±30 min)
    const baseCcy = quote.symbol.slice(0, 3);
    const quoteCcy = quote.symbol.slice(3, 6);
    const activeHighNews = calendarEvents.find(
      (ev) =>
        ev.impact === 'HIGH' &&
        Math.abs(ev.minutesAway) <= 30 &&
        (ev.currency === baseCcy || ev.currency === quoteCcy)
    );
    if (activeHighNews) {
      continue;
    }

    const pSize = pipSizeForSymbol(quote.symbol);
    const slPips = Math.max(12, Math.round(quote.atrPips * 1.1));
    const tpPips = Math.round(slPips * 2.0);
    const entryPrice = setup.direction === 'BUY' ? quote.ask : quote.bid;
    const zoneHalf = pSize * Math.max(2, Math.round(quote.atrPips * 0.15));

    const stopLoss = roundPriceForSymbol(
      quote.symbol,
      setup.direction === 'BUY' ? entryPrice - slPips * pSize : entryPrice + slPips * pSize
    );
    const takeProfit = roundPriceForSymbol(
      quote.symbol,
      setup.direction === 'BUY' ? entryPrice + tpPips * pSize : entryPrice - tpPips * pSize
    );
    const riskReward = Number((tpPips / slPips).toFixed(2));

    const sizing = calculatePositionSize({
      equity: account.equity,
      riskPct: profile.riskPerTradePct,
      entryPrice,
      stopLoss,
      leverage: account.leverage,
      spec,
      symbol: quote.symbol,
    });

    const draftOpp: Opportunity = {
      id: idGenerator('OPP'),
      batchId,
      symbol: quote.symbol,
      timeframe: config.defaultTimeframe,
      confirmationTimeframe: config.confirmationTimeframe,
      direction: setup.direction,
      strategyId: setup.strategyId,
      entryPrice,
      entryZoneLow: roundPriceForSymbol(quote.symbol, entryPrice - zoneHalf),
      entryZoneHigh: roundPriceForSymbol(quote.symbol, entryPrice + zoneHalf),
      stopLoss,
      takeProfit,
      suggestedLots: sizing.lots,
      estimatedRiskAmount: sizing.riskAmount,
      estimatedRiskPct: sizing.riskPct,
      riskReward,
      confidence: quote.confidence,
      calibratedProbability: calibratedProb,
      regime: quote.ml?.regime ?? 'RANGING',
      spreadPips: quote.spreadPips,
      supportingEvidence: [
        ...setup.evidence,
        ...(quote.ml?.featureDrivers ?? []),
        `ATR(14) ${quote.atrPips}p · Spread ${quote.spreadPips}p`,
      ],
      invalidationConditions: setup.invalidations,
      status: 'AWAITING_APPROVAL',
      gateStatus: 'PASS',
      gateReasons: [],
      createdAt,
      expiresAt,
      rankScore: Number(
        (calibratedProb * 0.65 + riskReward * 12 + (quote.mtfAligned ? 10 : 0) - quote.spreadPips * 2).toFixed(
          1
        )
      ),
    };

    const riskEval = evaluateOpportunityRisk({
      opportunity: draftOpp,
      quote,
      account,
      positions,
      config,
      spec,
      nowMs,
    });

    draftOpp.gateStatus = riskEval.gateStatus;
    draftOpp.gateReasons = riskEval.gateReasons;
    if (riskEval.gateStatus === 'BLOCKED') {
      draftOpp.status = 'INVALIDATED';
    }

    qualifying.push(draftOpp);
  }

  // Discard setups that didn't qualify; never force trades
  if (qualifying.length === 0) {
    return null;
  }

  qualifying.sort((a, b) => b.rankScore - a.rankScore);

  const strategyBreakdown: Record<string, number> = {};
  for (const opp of qualifying) {
    strategyBreakdown[opp.strategyId] = (strategyBreakdown[opp.strategyId] ?? 0) + 1;
  }

  const batchAnalysis = analyzeBatchCorrelationAndRisk(qualifying, config);
  const regimes = Array.from(new Set(qualifying.map((o) => o.regime)));

  return {
    id: batchId,
    environment: config.environment,
    status: 'AWAITING_APPROVAL',
    createdAt,
    expiresAt,
    opportunityCount: qualifying.length,
    instruments: Array.from(new Set(qualifying.map((o) => o.symbol))),
    buyCount: qualifying.filter((o) => o.direction === 'BUY').length,
    sellCount: qualifying.filter((o) => o.direction === 'SELL').length,
    strategyBreakdown,
    marketConditions: `${regimes.join(', ')} · Avg Spread ${(
      qualifying.reduce((s, o) => s + o.spreadPips, 0) / qualifying.length
    ).toFixed(1)}p`,
    estimatedAggregateRiskPct: batchAnalysis.aggregateRiskPct,
    estimatedAggregateRiskAmount: batchAnalysis.aggregateRiskAmount,
    maxPotentialExposureLots: batchAnalysis.maxExposureLots,
    correlationAnalysis: batchAnalysis.correlationAnalysis,
    riskWarnings: batchAnalysis.riskWarnings,
    recommendedOrder: qualifying
      .filter((o) => o.gateStatus !== 'BLOCKED')
      .map((o) => o.id),
    opportunities: qualifying,
  };
}
