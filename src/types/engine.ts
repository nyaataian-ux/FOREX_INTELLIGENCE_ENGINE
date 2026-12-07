export type Timeframe = 'M5' | 'M15' | 'M30' | 'H1' | 'H4' | 'D1';

export type TradingEnvironment = 'DEMO' | 'LIVE';

export type SignalDirection = 'BUY' | 'SELL' | 'NEUTRAL';

export type MarketRegime =
  | 'TRENDING_UP'
  | 'TRENDING_DOWN'
  | 'RANGING'
  | 'HIGH_VOLATILITY';

export type LifecycleStatus =
  | 'SCANNING'
  | 'OPPORTUNITY_DETECTED'
  | 'AWAITING_APPROVAL'
  | 'APPROVED'
  | 'EXECUTING'
  | 'EXECUTED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'INVALIDATED'
  | 'SUSPENDED';

export type GateStatus = 'PASS' | 'BLOCKED' | 'PENDING_APPROVAL';

export type Mt5Provider = 'metaapi' | 'windows_bridge' | 'unconfigured';

export interface EnvironmentRiskProfile {
  riskPerTradePct: number;
  maxDailyLossPct: number;
  maxTotalDrawdownPct: number;
  maxOpenPositions: number;
  maxCorrelatedExposure: number;
  maxAggregateExposurePct: number;
  maxBatchRiskPct: number;
  maxSpreadPips: number;
  maxSlippagePips: number;
}

export interface EngineConfig {
  environment: TradingEnvironment;
  liveActivated: boolean;
  killSwitchActive: boolean;
  autoScanEnabled: boolean;
  scanIntervalSeconds: number;
  symbols: string[];
  enableIndicesAndCommodities: boolean;
  extraInstruments: string[];
  symbolPrefix: string;
  symbolSuffix: string;
  defaultTimeframe: Timeframe;
  confirmationTimeframe: Timeframe;
  candleCount: number;
  mlConfidenceThreshold: number;
  minRiskReward: number;
  batchExpiryMinutes: number;
  sessionStartUtc: number;
  sessionEndUtc: number;
  staleDataSeconds: number;
  demoOnly: boolean;
  executionEnabled: boolean;
  requireOrderConfirmation: boolean;
  demoProfile: EnvironmentRiskProfile;
  liveProfile: EnvironmentRiskProfile;
  mt5Server: string;
  mt5Login: string;
}

export interface BrokerSymbolSpec {
  symbol: string;
  baseCurrency: string;
  quoteCurrency: string;
  category: 'FOREX' | 'INDEX' | 'COMMODITY' | 'OTHER';
  digits: number;
  tickSize: number;
  tickValue: number;
  contractSize: number;
  volumeMin: number;
  volumeMax: number;
  volumeStep: number;
  validated: boolean;
  enabled: boolean;
  validationNotes: string;
}

export interface AccountSnapshot {
  login: string;
  server: string;
  broker: string;
  currency: string;
  leverage: number;
  tradeMode: 'DEMO' | 'REAL' | 'CONTEST';
  balance: number;
  equity: number;
  marginUsed: number;
  freeMargin: number;
  dailyPnl: number;
  dailyPnlPct: number;
  totalDrawdownPct: number;
  openPositionsCount: number;
  utcHour: number;
  sessionOpen: boolean;
}

export interface IndicatorSnapshot {
  ema20: number;
  ema50: number;
  ema200: number;
  rsi14: number;
  macdLine: number;
  macdSignal: number;
  macdHistogram: number;
  atrPips: number;
  adx14: number;
  plusDi: number;
  minusDi: number;
  bbUpper: number;
  bbMiddle: number;
  bbLower: number;
  supportLevel: number;
  resistanceLevel: number;
  marketStructure: 'HH_HL' | 'LH_LL' | 'CONSOLIDATION';
  breakoutRetest: 'BULLISH_RETEST' | 'BEARISH_RETEST' | 'NONE';
}

export interface MlPrediction {
  modelVersion: string;
  regime: MarketRegime;
  rawScore: number;
  calibratedProbability: number;
  qualityTier: 'HIGH' | 'MEDIUM' | 'LOW';
  featureDrivers: string[];
  disclaimer: string;
}

export interface MarketQuote {
  symbol: string;
  bid: number;
  ask: number;
  spreadPips: number;
  atrPips: number;
  trendBias: SignalDirection;
  mtfAligned: boolean;
  confidence: number;
  lastTickAgeSec: number;
  stale: boolean;
  spreadOk: boolean;
  indicators?: IndicatorSnapshot;
  ml?: MlPrediction;
}

export interface EconomicEvent {
  id: string;
  timeUtc: string;
  currency: string;
  impact: 'HIGH' | 'MEDIUM' | 'LOW';
  title: string;
  minutesAway: number;
}

export interface Opportunity {
  id: string;
  batchId: string | null;
  symbol: string;
  timeframe: Timeframe;
  confirmationTimeframe: Timeframe;
  direction: 'BUY' | 'SELL';
  strategyId: string;
  entryPrice: number;
  entryZoneLow: number;
  entryZoneHigh: number;
  stopLoss: number;
  takeProfit: number;
  suggestedLots: number;
  estimatedRiskAmount: number;
  estimatedRiskPct: number;
  riskReward: number;
  confidence: number;
  calibratedProbability: number;
  regime: MarketRegime;
  spreadPips: number;
  supportingEvidence: string[];
  invalidationConditions: string[];
  status: LifecycleStatus;
  gateStatus: GateStatus;
  gateReasons: string[];
  createdAt: string;
  expiresAt: string;
  rankScore: number;
}

export interface ApprovalBatch {
  id: string;
  environment: TradingEnvironment;
  status: LifecycleStatus;
  createdAt: string;
  expiresAt: string;
  opportunityCount: number;
  instruments: string[];
  buyCount: number;
  sellCount: number;
  strategyBreakdown: Record<string, number>;
  marketConditions: string;
  estimatedAggregateRiskPct: number;
  estimatedAggregateRiskAmount: number;
  maxPotentialExposureLots: number;
  correlationAnalysis: string[];
  riskWarnings: string[];
  recommendedOrder: string[];
  opportunities: Opportunity[];
  approvalRecord?: {
    approvedBy: string;
    approvedAt: string;
    expiresAt: string;
    selectedOpportunityIds: string[];
    maxAuthorizedTrades: number;
    maxAggregateRiskPct: number;
    channel: 'DASHBOARD' | 'TELEGRAM';
  };
}

export interface ExecutionRecord {
  id: string;
  batchId: string;
  opportunityId: string;
  environment: TradingEnvironment;
  symbol: string;
  direction: 'BUY' | 'SELL';
  requestedLots: number;
  filledLots: number;
  requestedPrice: number;
  filledPrice: number | null;
  slippagePips: number | null;
  spreadPips: number;
  brokerOrderId: string | null;
  brokerDealId: string | null;
  status: 'EXECUTED' | 'FAILED' | 'SKIPPED' | 'REJECTED';
  reason: string;
  createdAt: string;
}

export interface Position {
  id: string;
  environment: TradingEnvironment;
  symbol: string;
  direction: 'BUY' | 'SELL';
  lots: number;
  openPrice: number;
  currentPrice: number;
  stopLoss: number;
  takeProfit: number;
  unrealizedPnl: number;
  pips: number;
  openedAt: string;
  timeframe: string;
  strategyId?: string;
}

export interface StrategyStats {
  strategyId: string;
  name: string;
  enabled: boolean;
  totalTrades: number;
  winRate: number;
  profitFactor: number;
  expectancy: number;
  netPnl: number;
  maxDrawdownPct: number;
  autoDisabledReason: string | null;
}

export interface BacktestReport {
  id: string;
  symbol: string;
  timeframe: Timeframe;
  strategyId: string;
  mode: 'HISTORICAL' | 'OUT_OF_SAMPLE' | 'WALK_FORWARD';
  candlesEvaluated: number;
  inSampleTrades: number;
  outOfSampleTrades: number;
  netProfit: number;
  winRate: number;
  profitFactor: number;
  avgWin: number;
  avgLoss: number;
  expectancy: number;
  maxDrawdownPct: number;
  sharpeRatio: number;
  spreadCostModelledPips: number;
  slippageModelledPips: number;
  commissionPerLot: number;
  createdAt: string;
  folds: {
    fold: number;
    inSampleReturnPct: number;
    outOfSampleReturnPct: number;
    trades: number;
    winRate: number;
  }[];
  sensitivity?: {
    paramLabel: string;
    netProfit: number;
    profitFactor: number;
    maxDrawdownPct: number;
  }[];
}

export interface NotificationSettings {
  telegramEnabled: boolean;
  telegramConfigured: boolean;
  emailEnabled: boolean;
  emailConfigured: boolean;
  desktopEnabled: boolean;
  dedupeWindowSeconds: number;
}

export interface NotificationLogEntry {
  id: string;
  channel: 'DASHBOARD' | 'TELEGRAM' | 'EMAIL' | 'DESKTOP';
  eventType: string;
  title: string;
  message: string;
  status: 'SENT' | 'SKIPPED_UNCONFIGURED' | 'DEDUPED' | 'FAILED';
  createdAt: string;
}

export interface AuditEntry {
  id: string;
  timestamp: string;
  environment: TradingEnvironment;
  category:
    | 'SIGNAL'
    | 'BATCH'
    | 'APPROVAL'
    | 'EXECUTION'
    | 'RISK_GATE'
    | 'CONFIG'
    | 'CONNECTION'
    | 'SECURITY';
  symbol: string;
  message: string;
  outcome: 'ACCEPTED' | 'BLOCKED' | 'CLOSED' | 'UPDATED' | 'ERROR' | 'REJECTED' | 'EXPIRED';
}

export interface AuthStatus {
  authenticated: boolean;
  setupRequired: boolean;
  operatorLabel: string | null;
}

export interface EngineStateResponse {
  connected: boolean;
  provider: Mt5Provider;
  connectionError: string | null;
  lastSyncAt: string | null;
  engineStatus: LifecycleStatus;
  auth: AuthStatus;
  config: EngineConfig;
  account: AccountSnapshot | null;
  discoveredSymbols: BrokerSymbolSpec[];
  quotes: MarketQuote[];
  batches: ApprovalBatch[];
  executions: ExecutionRecord[];
  positions: Position[];
  strategies: StrategyStats[];
  backtests: BacktestReport[];
  calendarEvents: EconomicEvent[];
  notifications: NotificationSettings;
  notificationHistory: NotificationLogEntry[];
  desktopAlerts: NotificationLogEntry[];
  auditLog: AuditEntry[];
  priceHistory: Record<
    string,
    { time: string; price: number; ema20: number; ema50: number; ema200: number }[]
  >;
}
