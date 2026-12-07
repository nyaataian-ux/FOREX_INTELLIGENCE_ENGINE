import type {
  AccountSnapshot,
  ApprovalBatch,
  BrokerSymbolSpec,
  EngineConfig,
  GateStatus,
  MarketQuote,
  Opportunity,
  Position,
} from '../src/types/engine.ts';
import { getActiveProfile } from './config.ts';
import { pipSizeForSymbol } from './mt5Client.ts';

export interface PositionSizingResult {
  lots: number;
  riskAmount: number;
  riskPct: number;
  marginRequired: number;
}

export function calculatePositionSize(params: {
  equity: number;
  riskPct: number;
  entryPrice: number;
  stopLoss: number;
  leverage: number;
  spec?: BrokerSymbolSpec;
  symbol: string;
}): PositionSizingResult {
  const { equity, riskPct, entryPrice, stopLoss, leverage, spec, symbol } = params;
  const slDistance = Math.abs(entryPrice - stopLoss);
  const riskAmount = Number(((equity * riskPct) / 100).toFixed(2));

  const pSize = pipSizeForSymbol(symbol);
  const tickSize = spec?.tickSize && spec.tickSize > 0 ? spec.tickSize : pSize / 10;
  const contractSize = spec?.contractSize && spec.contractSize > 0 ? spec.contractSize : 100000;
  const tickValue =
    spec?.tickValue && spec.tickValue > 0
      ? spec.tickValue
      : symbol.includes('JPY')
      ? 0.66
      : 1.0;

  const ticksAtRisk = slDistance > 0 ? slDistance / tickSize : 100;
  const lossPerLot = Math.max(1, ticksAtRisk * tickValue);
  const rawLots = riskAmount / lossPerLot;

  const minVol = spec?.volumeMin ?? 0.01;
  const maxVol = spec?.volumeMax ?? 50;
  const step = spec?.volumeStep && spec.volumeStep > 0 ? spec.volumeStep : 0.01;

  const stepped = Math.floor(rawLots / step) * step;
  const clamped = Math.max(minVol, Math.min(maxVol, Number(stepped.toFixed(2))));
  const effectiveRiskAmount = Number((clamped * lossPerLot).toFixed(2));
  const effectiveRiskPct =
    equity > 0 ? Number(((effectiveRiskAmount / equity) * 100).toFixed(2)) : riskPct;

  const notional = clamped * contractSize * (entryPrice > 0 && !symbol.startsWith('USD') ? entryPrice : 1);
  const marginRequired = Number((notional / Math.max(1, leverage)).toFixed(2));

  return {
    lots: clamped,
    riskAmount: effectiveRiskAmount,
    riskPct: effectiveRiskPct,
    marginRequired,
  };
}

export function countCurrencyExposure(symbol: string, positions: Position[]): number {
  const clean = symbol.replace(/[^A-Z]/gi, '').slice(0, 6).toUpperCase();
  const base = clean.slice(0, 3);
  const quote = clean.slice(3, 6);
  let count = 0;
  for (const pos of positions) {
    const posClean = pos.symbol.replace(/[^A-Z]/gi, '').slice(0, 6).toUpperCase();
    if (posClean.includes(base) || posClean.includes(quote)) {
      count += 1;
    }
  }
  return count;
}

export function evaluateOpportunityRisk(params: {
  opportunity: Pick<
    Opportunity,
    | 'symbol'
    | 'direction'
    | 'entryPrice'
    | 'stopLoss'
    | 'takeProfit'
    | 'riskReward'
    | 'suggestedLots'
    | 'estimatedRiskAmount'
    | 'estimatedRiskPct'
    | 'expiresAt'
  >;
  quote: MarketQuote;
  account: AccountSnapshot;
  positions: Position[];
  config: EngineConfig;
  spec?: BrokerSymbolSpec;
  nowMs?: number;
}): { gateStatus: GateStatus; gateReasons: string[] } {
  const { opportunity, quote, account, positions, config, spec, nowMs = Date.now() } = params;
  const profile = getActiveProfile(config);
  const reasons: string[] = [];

  if (config.killSwitchActive) {
    reasons.push('Emergency kill switch is active — all new executions suspended');
  }

  if (config.environment === 'LIVE') {
    if (!config.liveActivated) {
      reasons.push('LIVE trading mode is not explicitly activated');
    }
    if (account.tradeMode !== 'REAL') {
      reasons.push(`LIVE environment requires a REAL broker account (connected: ${account.tradeMode})`);
    }
  } else if (config.demoOnly && account.tradeMode !== 'DEMO') {
    reasons.push(`FIE_DEMO_ONLY=true blocks trading on ${account.tradeMode} account`);
  }

  // Stop-loss & Take-profit sanity validation
  if (opportunity.stopLoss <= 0 || opportunity.takeProfit <= 0) {
    reasons.push('Stop-loss and take-profit must both be strictly defined');
  } else if (
    opportunity.direction === 'BUY' &&
    (opportunity.stopLoss >= opportunity.entryPrice || opportunity.takeProfit <= opportunity.entryPrice)
  ) {
    reasons.push('BUY order must have SL below entry and TP above entry');
  } else if (
    opportunity.direction === 'SELL' &&
    (opportunity.stopLoss <= opportunity.entryPrice || opportunity.takeProfit >= opportunity.entryPrice)
  ) {
    reasons.push('SELL order must have SL above entry and TP below entry');
  }

  if (opportunity.riskReward < config.minRiskReward) {
    reasons.push(`Risk-to-reward ${opportunity.riskReward}:1 below minimum ${config.minRiskReward}:1`);
  }

  if (Date.parse(opportunity.expiresAt) <= nowMs) {
    reasons.push('Opportunity signal has expired');
  }

  if (quote.stale || quote.lastTickAgeSec > config.staleDataSeconds) {
    reasons.push(`Market quote is stale (${quote.lastTickAgeSec}s > ${config.staleDataSeconds}s)`);
  }

  if (quote.spreadPips > profile.maxSpreadPips) {
    reasons.push(`Live spread ${quote.spreadPips}p exceeds limit ${profile.maxSpreadPips}p`);
  }

  if (!account.sessionOpen) {
    reasons.push(
      `UTC hour ${String(account.utcHour).padStart(2, '0')}:00 outside ${String(
        config.sessionStartUtc
      ).padStart(2, '0')}:00–${String(config.sessionEndUtc).padStart(2, '0')}:00 UTC`
    );
  }

  if (positions.length >= profile.maxOpenPositions) {
    reasons.push(`Max open positions reached (${positions.length}/${profile.maxOpenPositions})`);
  }

  const hasDuplicate = positions.some(
    (p) => p.symbol === opportunity.symbol && p.direction === opportunity.direction
  );
  if (hasDuplicate) {
    reasons.push(`Duplicate exposure blocked: ${opportunity.direction} ${opportunity.symbol} already open`);
  }

  const correlated = countCurrencyExposure(opportunity.symbol, positions);
  if (correlated >= profile.maxCorrelatedExposure) {
    reasons.push(
      `Correlated exposure limit reached (${correlated}/${profile.maxCorrelatedExposure}) for ${opportunity.symbol}`
    );
  }

  if (account.dailyPnlPct <= -profile.maxDailyLossPct) {
    reasons.push(`Daily loss ${account.dailyPnlPct}% reached limit (-${profile.maxDailyLossPct}%)`);
  }

  if (account.totalDrawdownPct >= profile.maxTotalDrawdownPct) {
    reasons.push(
      `Total drawdown ${account.totalDrawdownPct}% reached limit (${profile.maxTotalDrawdownPct}%)`
    );
  }

  const estMargin =
    (opportunity.suggestedLots * (spec?.contractSize ?? 100000)) / Math.max(1, account.leverage);
  if (account.freeMargin < estMargin * 1.1) {
    reasons.push(
      `Insufficient free margin ($${account.freeMargin.toFixed(0)} < $${(estMargin * 1.1).toFixed(0)} required)`
    );
  }

  if (reasons.length > 0) {
    return { gateStatus: 'BLOCKED', gateReasons: reasons };
  }

  return {
    gateStatus: 'PASS',
    gateReasons: ['All risk, margin, spread, and session checks passed'],
  };
}

export function revalidateApprovedExecution(params: {
  batch: ApprovalBatch;
  opportunity: Opportunity;
  quote: MarketQuote;
  account: AccountSnapshot;
  positions: Position[];
  config: EngineConfig;
  spec?: BrokerSymbolSpec;
  alreadyExecutedCountInBatch: number;
  executedRiskPctInBatch: number;
  hasExistingExecution: boolean;
  nowMs?: number;
}): { valid: boolean; reason: string } {
  const {
    batch,
    opportunity,
    quote,
    account,
    positions,
    config,
    spec,
    alreadyExecutedCountInBatch,
    executedRiskPctInBatch,
    hasExistingExecution,
    nowMs = Date.now(),
  } = params;

  if (hasExistingExecution) {
    return { valid: false, reason: 'Duplicate execution prevented (opportunity already processed)' };
  }

  if (!batch.approvalRecord) {
    return { valid: false, reason: 'Batch has no valid operator approval record' };
  }

  if (batch.environment !== config.environment) {
    return {
      valid: false,
      reason: `Batch environment (${batch.environment}) does not match active environment (${config.environment})`,
    };
  }

  if (Date.parse(batch.approvalRecord.expiresAt) <= nowMs || Date.parse(batch.expiresAt) <= nowMs) {
    return { valid: false, reason: 'Batch approval has expired' };
  }

  if (!batch.approvalRecord.selectedOpportunityIds.includes(opportunity.id)) {
    return { valid: false, reason: 'Opportunity was not selected in the batch approval' };
  }

  if (alreadyExecutedCountInBatch >= batch.approvalRecord.maxAuthorizedTrades) {
    return { valid: false, reason: 'Batch max authorized trades limit reached' };
  }

  if (
    executedRiskPctInBatch + opportunity.estimatedRiskPct >
    batch.approvalRecord.maxAggregateRiskPct + 0.001
  ) {
    return { valid: false, reason: 'Batch max aggregate risk limit reached' };
  }

  // Check entry price slippage vs signal entry zone
  const livePrice = opportunity.direction === 'BUY' ? quote.ask : quote.bid;
  const profile = getActiveProfile(config);
  const pSize = pipSizeForSymbol(opportunity.symbol);
  const slippagePips = Math.abs(livePrice - opportunity.entryPrice) / pSize;
  const maxSlippage = Math.max(profile.maxSlippagePips, quote.atrPips * 0.25);
  if (slippagePips > maxSlippage) {
    return {
      valid: false,
      reason: `Entry invalidated: price drifted ${slippagePips.toFixed(1)}p from signal entry`,
    };
  }

  const riskCheck = evaluateOpportunityRisk({
    opportunity,
    quote,
    account,
    positions,
    config,
    spec,
    nowMs,
  });
  if (riskCheck.gateStatus === 'BLOCKED') {
    return { valid: false, reason: riskCheck.gateReasons.join('; ') };
  }

  return { valid: true, reason: 'Pre-execution revalidation passed' };
}

export function analyzeBatchCorrelationAndRisk(
  opportunities: Opportunity[],
  config: EngineConfig
): {
  aggregateRiskPct: number;
  aggregateRiskAmount: number;
  maxExposureLots: number;
  correlationAnalysis: string[];
  riskWarnings: string[];
} {
  const profile = getActiveProfile(config);
  const aggregateRiskPct = Number(
    opportunities.reduce((s, o) => s + o.estimatedRiskPct, 0).toFixed(2)
  );
  const aggregateRiskAmount = Number(
    opportunities.reduce((s, o) => s + o.estimatedRiskAmount, 0).toFixed(2)
  );
  const maxExposureLots = Number(
    opportunities.reduce((s, o) => s + o.suggestedLots, 0).toFixed(2)
  );

  const currencyCounts = new Map<string, number>();
  for (const opp of opportunities) {
    const clean = opp.symbol.replace(/[^A-Z]/gi, '').slice(0, 6).toUpperCase();
    const base = clean.slice(0, 3);
    const quote = clean.slice(3, 6);
    if (base) currencyCounts.set(base, (currencyCounts.get(base) ?? 0) + 1);
    if (quote) currencyCounts.set(quote, (currencyCounts.get(quote) ?? 0) + 1);
  }

  const correlationAnalysis: string[] = [];
  const riskWarnings: string[] = [];

  for (const [ccy, count] of currencyCounts.entries()) {
    if (count > 1) {
      correlationAnalysis.push(`${ccy} appears in ${count} batch setups`);
    }
    if (count > profile.maxCorrelatedExposure) {
      riskWarnings.push(
        `Overlapping ${ccy} exposure (${count} > max ${profile.maxCorrelatedExposure}) — consider approving a subset`
      );
    }
  }

  if (aggregateRiskPct > profile.maxBatchRiskPct) {
    riskWarnings.push(
      `Aggregate batch risk ${aggregateRiskPct}% exceeds configured batch limit (${profile.maxBatchRiskPct}%)`
    );
  }

  if (correlationAnalysis.length === 0) {
    correlationAnalysis.push('No overlapping currency concentration across batch instruments');
  }

  return {
    aggregateRiskPct,
    aggregateRiskAmount,
    maxExposureLots,
    correlationAnalysis,
    riskWarnings,
  };
}
