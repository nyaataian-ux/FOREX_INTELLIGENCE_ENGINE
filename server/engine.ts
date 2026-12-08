import type {
  AccountSnapshot,
  ApprovalBatch,
  AuditEntry,
  BacktestReport,
  BrokerSymbolSpec,
  EconomicEvent,
  EngineConfig,
  EngineStateResponse,
  ExecutionRecord,
  LifecycleStatus,
  MarketQuote,
  Position,
  Timeframe,
} from '../src/types/engine.ts';
import { createInitialConfig, getActiveProfile, getConfirmationTimeframe, VALID_TIMEFRAMES } from './config.ts';
import { FieDatabase } from './db.ts';
import { analyzeCandles } from './indicators.ts';
import { ModularMlEngine } from './mlEngine.ts';
import {
  createAdapterFromEnv,
  detectConfiguredProvider,
  isSessionOpenUtc,
  Mt5HealthMonitor,
  normalizeBrokerSymbol,
  pipSizeForSymbol,
  roundPriceForSymbol,
  type Mt5Adapter,
  type RawCandle,
} from './mt5Client.ts';
import { fetchEconomicCalendar, generateApprovalBatch } from './decisionEngine.ts';
import { revalidateApprovedExecution } from './riskManager.ts';
import { NotificationDispatcher } from './notifications.ts';
import { runWalkForwardBacktest } from './backtester.ts';

export class ForexIntelligenceEngine {
  public readonly db: FieDatabase;
  public readonly ml: ModularMlEngine;
  public readonly health: Mt5HealthMonitor;
  public readonly notifications: NotificationDispatcher;
  public config: EngineConfig;

  private adapter: Mt5Adapter | null;
  private idCounter = 1000;
  private engineStatus: LifecycleStatus = 'SCANNING';
  private peakEquityByEnv: Record<'DEMO' | 'LIVE', number | null> = { DEMO: null, LIVE: null };
  private dailyAnchorByEnv: Record<'DEMO' | 'LIVE', { date: string; balance: number } | null> = {
    DEMO: null,
    LIVE: null,
  };

  private lastAccount: AccountSnapshot | null = null;
  private discoveredSymbols: BrokerSymbolSpec[] = [];
  private lastQuotes: MarketQuote[] = [];
  private lastPositions: Position[] = [];
  private lastCalendar: EconomicEvent[] = [];
  private lastPriceHistory: Record<
    string,
    { time: string; price: number; ema20: number; ema50: number; ema200: number }[]
  > = {};
  private lastCandleCache: Record<string, RawCandle[]> = {};

  constructor(opts: { baseDir: string; dbPath?: string; adapter?: Mt5Adapter | null }) {
    this.db = new FieDatabase(opts.baseDir, opts.dbPath);
    this.ml = new ModularMlEngine();
    this.health = new Mt5HealthMonitor();
    this.notifications = new NotificationDispatcher(this.db);
    this.config = createInitialConfig();
    this.adapter = opts.adapter !== undefined ? opts.adapter : createAdapterFromEnv();
  }

  public nextId(prefix: string): string {
    return `${prefix}-${Date.now().toString(36)}-${++this.idCounter}`;
  }

  public setAdapter(adapter: Mt5Adapter | null) {
    this.adapter = adapter;
    this.health.resetBackoff();
  }

  public getAdapter(): Mt5Adapter | null {
    return this.adapter;
  }

  public logAudit(entry: Omit<AuditEntry, 'id' | 'timestamp' | 'environment'>) {
    this.db.addAudit({
      id: this.nextId('AUD'),
      timestamp: new Date().toISOString(),
      environment: this.config.environment,
      ...entry,
    });
  }

  private enrichAccountMetrics(raw: AccountSnapshot, openPositionsCount: number): AccountSnapshot {
    const env = this.config.environment;
    const today = new Date().toISOString().slice(0, 10);
    const anchor = this.dailyAnchorByEnv[env];
    if (!anchor || anchor.date !== today) {
      this.dailyAnchorByEnv[env] = { date: today, balance: raw.balance };
    }
    const baseBal = this.dailyAnchorByEnv[env]!.balance;
    const prevPeak = this.peakEquityByEnv[env];
    if (prevPeak === null || raw.equity > prevPeak) {
      this.peakEquityByEnv[env] = raw.equity;
    }
    const peak = this.peakEquityByEnv[env] ?? raw.equity;

    const dailyPnl = Number((raw.equity - baseBal).toFixed(2));
    const dailyPnlPct = baseBal > 0 ? Number(((dailyPnl / baseBal) * 100).toFixed(2)) : 0;
    const totalDrawdownPct =
      peak > 0 ? Number((Math.max(0, (peak - raw.equity) / peak) * 100).toFixed(2)) : 0;
    const utcHour = new Date().getUTCHours();

    return {
      ...raw,
      dailyPnl,
      dailyPnlPct,
      totalDrawdownPct,
      openPositionsCount,
      utcHour,
      sessionOpen: isSessionOpenUtc(utcHour, this.config.sessionStartUtc, this.config.sessionEndUtc),
    };
  }

  private expireStaleBatches() {
    const nowMs = Date.now();
    const batches = this.db.getBatches(this.config.environment, 30);
    for (const b of batches) {
      if (
        (b.status === 'AWAITING_APPROVAL' || b.status === 'APPROVED') &&
        Date.parse(b.expiresAt) <= nowMs
      ) {
        b.status = 'EXPIRED';
        for (const opp of b.opportunities) {
          if (opp.status === 'AWAITING_APPROVAL' || opp.status === 'APPROVED') {
            opp.status = 'EXPIRED';
          }
        }
        this.db.saveBatch(b);
        this.logAudit({
          category: 'BATCH',
          symbol: 'BATCH',
          message: `Batch ${b.id} expired without full execution`,
          outcome: 'EXPIRED',
        });
        void this.notifications.dispatchAll({
          eventType: 'BATCH_EXPIRED',
          dedupeKey: `batch-expired-${b.id}`,
          title: `Batch ${b.id} Expired`,
          message: `Pending approval batch ${b.id} (${b.environment}) expired at ${b.expiresAt}.`,
        });
      }
    }
  }

  private evaluateStrategyAutoDisable() {
    const stats = this.db.getStrategyStats();
    for (const s of stats) {
      if (s.enabled && s.totalTrades >= 8 && (s.profitFactor < 0.75 || s.netPnl < -500)) {
        const reason = `Auto-disabled: PF ${s.profitFactor}, Net $${s.netPnl} across ${s.totalTrades} closed trades`;
        this.db.setStrategyEnabled(s.strategyId, false, reason);
        this.logAudit({
          category: 'RISK_GATE',
          symbol: s.strategyId,
          message: reason,
          outcome: 'BLOCKED',
        });
      }
    }
  }

  public async syncTerminalState(forceRefresh = false): Promise<{
    connected: boolean;
    error: string | null;
  }> {
    this.expireStaleBatches();

    if (!this.adapter) {
      this.lastAccount = null;
      this.lastQuotes = [];
      this.lastPositions = [];
      return {
        connected: false,
        error:
          'No MT5 connection configured. For local MT5, run mt5_bridge/mt5_bridge.py and set MT5_BRIDGE_URL (or configure METAAPI_TOKEN + METAAPI_ACCOUNT_ID).',
      };
    }

    if (!forceRefresh && !this.health.canAttempt()) {
      return {
        connected: false,
        error: this.health.lastError ?? 'Waiting for MT5 reconnection backoff window',
      };
    }

    try {
      const [rawAcct, rawPositions] = await Promise.all([
        this.adapter.getAccount(),
        this.adapter.getPositions(),
      ]);

      const positions = rawPositions.map((p) => ({
        ...p,
        environment: this.config.environment,
      }));
      const account = this.enrichAccountMetrics(rawAcct, positions.length);

      this.db.syncOpenPositions(this.config.environment, positions);
      this.db.recordAccountSnapshot(this.config.environment, account);

      if (this.discoveredSymbols.length === 0 || forceRefresh) {
        this.discoveredSymbols = await this.adapter.discoverSymbols(this.config);
      }

      // Check daily loss / drawdown suspension
      const profile = getActiveProfile(this.config);
      if (
        (account.dailyPnlPct <= -profile.maxDailyLossPct ||
          account.totalDrawdownPct >= profile.maxTotalDrawdownPct) &&
        !this.config.killSwitchActive
      ) {
        this.db.recordRiskEvent(
          this.config.environment,
          'ACCOUNT',
          'LIMIT_BREACH',
          `Drawdown/daily loss limit reached (Daily ${account.dailyPnlPct}%, DD ${account.totalDrawdownPct}%)`
        );
        void this.notifications.dispatchAll({
          eventType: 'RISK_LIMIT_BREACH',
          dedupeKey: `risk-breach-${this.config.environment}-${new Date().toISOString().slice(0, 13)}`,
          title: `Risk Limit Alert (${this.config.environment})`,
          message: `Daily P&L ${account.dailyPnlPct}% / Drawdown ${account.totalDrawdownPct}% breached configured guardrails.`,
        });
      }

      this.lastAccount = account;
      this.lastPositions = positions;
      this.health.recordSuccess();
      return { connected: true, error: null };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'MT5 connection failed';
      this.health.recordFailure(msg);
      this.lastAccount = null;
      this.logAudit({
        category: 'CONNECTION',
        symbol: 'MT5',
        message: `MT5 sync error: ${msg}`,
        outcome: 'ERROR',
      });
      void this.notifications.dispatchAll({
        eventType: 'MT5_CONNECTION_FAILURE',
        dedupeKey: `mt5-down-${Math.floor(Date.now() / 120000)}`,
        title: 'MT5 Connection Outage',
        message: msg,
      });
      return { connected: false, error: msg };
    }
  }

  public async scanAndBuildBatch(timeframeOverride?: Timeframe): Promise<{
    connected: boolean;
    batch: ApprovalBatch | null;
    error: string | null;
  }> {
    const tf = timeframeOverride && VALID_TIMEFRAMES.includes(timeframeOverride)
      ? timeframeOverride
      : this.config.defaultTimeframe;
    const confirmTf = getConfirmationTimeframe(tf);

    if (this.config.killSwitchActive) {
      this.engineStatus = 'SUSPENDED';
      return {
        connected: Boolean(this.lastAccount),
        batch: null,
        error: 'Emergency kill switch is active — scanning and execution are suspended',
      };
    }

    this.engineStatus = 'SCANNING';
    const sync = await this.syncTerminalState(true);
    if (!sync.connected || !this.adapter || !this.lastAccount) {
      return { connected: false, batch: null, error: sync.error };
    }

    const enabledSymbols =
      this.discoveredSymbols.filter((s) => s.validated && s.enabled).length > 0
        ? this.discoveredSymbols.filter((s) => s.validated && s.enabled).map((s) => s.symbol)
        : this.config.symbols.map((s) =>
            normalizeBrokerSymbol(s, this.config.symbolPrefix, this.config.symbolSuffix)
          );

    const currencies = Array.from(
      new Set(enabledSymbols.flatMap((s) => [s.slice(0, 3), s.slice(3, 6)]))
    );
    this.lastCalendar = await fetchEconomicCalendar(currencies);

    const profile = getActiveProfile(this.config);
    const quotes: MarketQuote[] = [];
    const priceHistory: typeof this.lastPriceHistory = {};

    for (const sym of enabledSymbols) {
      try {
        const [rawQuote, primaryCandles, higherCandles] = await Promise.all([
          this.adapter.getQuote(sym),
          this.adapter.getCandles(sym, tf, this.config.candleCount),
          tf === confirmTf
            ? Promise.resolve([] as RawCandle[])
            : this.adapter.getCandles(sym, confirmTf, 250),
        ]);

        if (primaryCandles.length > 0) {
          this.db.recordCandles(sym, tf, primaryCandles);
          this.lastCandleCache[sym] = primaryCandles;
        }

        const primaryAnalysis = analyzeCandles(sym, primaryCandles);
        const higherAnalysis =
          higherCandles.length > 0 ? analyzeCandles(sym, higherCandles).snapshot : undefined;

        this.db.recordIndicators(sym, tf, primaryAnalysis.snapshot);

        const pSize = pipSizeForSymbol(sym);
        const spreadPips = Number(((rawQuote.ask - rawQuote.bid) / pSize).toFixed(1));
        const lastTickAgeSec = Math.max(0, Math.round((Date.now() - rawQuote.timeMs) / 1000));

        const { ema20, ema50 } = primaryAnalysis.snapshot;
        let trendBias: 'BUY' | 'SELL' | 'NEUTRAL' = 'NEUTRAL';
        if (ema20 > ema50 + pSize * 0.5) trendBias = 'BUY';
        else if (ema20 < ema50 - pSize * 0.5) trendBias = 'SELL';

        const mtfAligned =
          !higherAnalysis ||
          trendBias === 'NEUTRAL' ||
          (trendBias === 'BUY' && higherAnalysis.ema20 > higherAnalysis.ema50) ||
          (trendBias === 'SELL' && higherAnalysis.ema20 < higherAnalysis.ema50);

        const mlPred = this.ml.evaluate({
          symbol: sym,
          lastClose: rawQuote.bid,
          spreadPips,
          primary: primaryAnalysis.snapshot,
          higherTf: higherAnalysis,
          directionHint: trendBias,
        });
        this.db.recordMlPrediction(sym, tf, mlPred);

        quotes.push({
          symbol: sym,
          bid: roundPriceForSymbol(sym, rawQuote.bid),
          ask: roundPriceForSymbol(sym, rawQuote.ask),
          spreadPips,
          atrPips: primaryAnalysis.snapshot.atrPips,
          trendBias,
          mtfAligned,
          confidence: mlPred.calibratedProbability,
          lastTickAgeSec,
          stale: lastTickAgeSec > this.config.staleDataSeconds,
          spreadOk: spreadPips <= profile.maxSpreadPips,
          indicators: primaryAnalysis.snapshot,
          ml: mlPred,
        });

        priceHistory[sym] = primaryAnalysis.chartSeries;
      } catch (err) {
        this.logAudit({
          category: 'CONNECTION',
          symbol: sym,
          message: `Skipped ${sym} during scan: ${err instanceof Error ? err.message : 'fetch error'}`,
          outcome: 'ERROR',
        });
      }
    }

    this.lastQuotes = quotes;
    this.lastPriceHistory = priceHistory;
    this.evaluateStrategyAutoDisable();

    const batch = generateApprovalBatch({
      quotes,
      account: this.lastAccount,
      positions: this.lastPositions,
      config: this.config,
      specs: this.discoveredSymbols,
      strategies: this.db.getStrategyStats(),
      calendarEvents: this.lastCalendar,
      batchId: this.nextId('BATCH'),
      idGenerator: (p) => this.nextId(p),
    });

    if (batch) {
      this.db.saveBatch(batch);
      this.engineStatus = 'AWAITING_APPROVAL';
      this.logAudit({
        category: 'BATCH',
        symbol: batch.instruments.join(','),
        message: `Assembled batch ${batch.id} (${batch.opportunityCount} opportunities, ${batch.estimatedAggregateRiskPct}% est. risk)`,
        outcome: 'ACCEPTED',
      });

      const summaryLines = batch.opportunities
        .map(
          (o) =>
            `${o.symbol} ${o.direction} (${o.strategyId}) · Lots ${o.suggestedLots} · R:R ${o.riskReward}:1 · Conf ${o.calibratedProbability}% · Gate ${o.gateStatus}`
        )
        .join('\n');

      await this.notifications.dispatchAll({
        eventType: 'NEW_APPROVAL_BATCH',
        dedupeKey: `batch-new-${batch.id}`,
        title: `[${batch.environment}] New Approval Batch ${batch.id} (${batch.opportunityCount} Setups)`,
        message: `${summaryLines}\n\nAggregate Risk: ${batch.estimatedAggregateRiskPct}% ($${batch.estimatedAggregateRiskAmount})\nExpires: ${batch.expiresAt}`,
      });
    } else {
      this.engineStatus = 'SCANNING';
      this.logAudit({
        category: 'SIGNAL',
        symbol: 'WATCHLIST',
        message: `Scanned ${quotes.length} pairs on ${tf} — no opportunities met quality/risk thresholds`,
        outcome: 'UPDATED',
      });
    }

    return { connected: true, batch, error: null };
  }

  public async approveAndExecuteBatch(params: {
    batchId: string;
    selectedOpportunityIds?: string[];
    maxAuthorizedTrades?: number;
    maxAggregateRiskPct?: number;
    approvedBy: string;
    channel: 'DASHBOARD' | 'TELEGRAM';
  }): Promise<{ batch: ApprovalBatch; executions: ExecutionRecord[] }> {
    const batches = this.db.getBatches(undefined, 50);
    const batch = batches.find((b) => b.id === params.batchId);
    if (!batch) {
      throw new Error(`Batch ${params.batchId} not found`);
    }

    if (batch.environment !== this.config.environment) {
      throw new Error(
        `Batch ${batch.id} belongs to ${batch.environment}, but active environment is ${this.config.environment}`
      );
    }

    if (this.config.killSwitchActive) {
      throw new Error('Emergency kill switch is active — batch approval blocked');
    }

    if (batch.status === 'EXPIRED' || Date.parse(batch.expiresAt) <= Date.now()) {
      batch.status = 'EXPIRED';
      this.db.saveBatch(batch);
      throw new Error(`Batch ${batch.id} has expired`);
    }

    if (batch.status === 'REJECTED' || batch.status === 'EXECUTED') {
      throw new Error(`Batch ${batch.id} is already ${batch.status}`);
    }

    const selectedIds =
      params.selectedOpportunityIds && params.selectedOpportunityIds.length > 0
        ? params.selectedOpportunityIds
        : batch.opportunities.filter((o) => o.gateStatus !== 'BLOCKED').map((o) => o.id);

    if (selectedIds.length === 0) {
      throw new Error('No eligible opportunities selected for approval');
    }

    const profile = getActiveProfile(this.config);
    const maxTrades = Math.min(
      selectedIds.length,
      Math.max(1, params.maxAuthorizedTrades ?? selectedIds.length)
    );
    const maxAggRisk = Math.min(
      profile.maxBatchRiskPct * 1.5,
      Math.max(0.1, params.maxAggregateRiskPct ?? profile.maxBatchRiskPct)
    );

    const approvedAt = new Date().toISOString();
    batch.status = 'APPROVED';
    batch.approvalRecord = {
      approvedBy: params.approvedBy,
      approvedAt,
      expiresAt: batch.expiresAt,
      selectedOpportunityIds: selectedIds,
      maxAuthorizedTrades: maxTrades,
      maxAggregateRiskPct: maxAggRisk,
      channel: params.channel,
    };

    for (const opp of batch.opportunities) {
      if (selectedIds.includes(opp.id) && opp.status !== 'INVALIDATED') {
        opp.status = 'APPROVED';
      }
    }
    this.db.saveBatch(batch);
    this.db.saveApprovalRecord(
      batch.id,
      batch.environment,
      params.approvedBy,
      params.channel,
      selectedIds,
      maxTrades,
      maxAggRisk,
      approvedAt,
      batch.expiresAt
    );

    this.logAudit({
      category: 'APPROVAL',
      symbol: batch.instruments.join(','),
      message: `Approved batch ${batch.id} (${selectedIds.length} trades, max risk ${maxAggRisk}%) via ${params.channel} by ${params.approvedBy}`,
      outcome: 'ACCEPTED',
    });

    // Execute approved trades after strict per-trade revalidation
    this.engineStatus = 'EXECUTING';
    batch.status = 'EXECUTING';
    this.db.saveBatch(batch);

    const sync = await this.syncTerminalState(true);
    if (!sync.connected || !this.adapter || !this.lastAccount) {
      throw new Error(sync.error || 'MT5 terminal unavailable for execution');
    }

    const executions: ExecutionRecord[] = [];
    let executedInBatch = 0;
    let executedRiskInBatch = 0;

    // Follow recommended execution order
    const orderedIds = [
      ...batch.recommendedOrder.filter((id) => selectedIds.includes(id)),
      ...selectedIds.filter((id) => !batch.recommendedOrder.includes(id)),
    ];

    for (const oppId of orderedIds) {
      const opp = batch.opportunities.find((o) => o.id === oppId);
      if (!opp) continue;

      // Refresh live quote right before submitting to MT5
      let liveQuote = this.lastQuotes.find((q) => q.symbol === opp.symbol);
      try {
        const fresh = await this.adapter.getQuote(opp.symbol);
        const pSize = pipSizeForSymbol(opp.symbol);
        const spreadPips = Number(((fresh.ask - fresh.bid) / pSize).toFixed(1));
        const ageSec = Math.max(0, Math.round((Date.now() - fresh.timeMs) / 1000));
        liveQuote = {
          symbol: opp.symbol,
          bid: fresh.bid,
          ask: fresh.ask,
          spreadPips,
          atrPips: liveQuote?.atrPips ?? 25,
          trendBias: liveQuote?.trendBias ?? opp.direction,
          mtfAligned: liveQuote?.mtfAligned ?? true,
          confidence: opp.calibratedProbability,
          lastTickAgeSec: ageSec,
          stale: ageSec > this.config.staleDataSeconds,
          spreadOk: spreadPips <= profile.maxSpreadPips,
        };
      } catch {
        // Keep last quote check below
      }

      if (!liveQuote) {
        opp.status = 'INVALIDATED';
        const skipRec: ExecutionRecord = {
          id: this.nextId('EXE'),
          batchId: batch.id,
          opportunityId: opp.id,
          environment: batch.environment,
          symbol: opp.symbol,
          direction: opp.direction,
          requestedLots: opp.suggestedLots,
          filledLots: 0,
          requestedPrice: opp.entryPrice,
          filledPrice: null,
          slippagePips: null,
          spreadPips: opp.spreadPips,
          brokerOrderId: null,
          brokerDealId: null,
          status: 'SKIPPED',
          reason: 'Live market quote unavailable during pre-execution revalidation',
          createdAt: new Date().toISOString(),
        };
        this.db.saveExecutionRecord(skipRec);
        executions.push(skipRec);
        continue;
      }

      // Refresh positions before each order to enforce cumulative exposure & duplicate rules
      this.lastPositions = (await this.adapter.getPositions()).map((p) => ({
        ...p,
        environment: this.config.environment,
      }));
      this.lastAccount = this.enrichAccountMetrics(
        await this.adapter.getAccount(),
        this.lastPositions.length
      );

      const spec = this.discoveredSymbols.find((s) => s.symbol === opp.symbol);
      const reval = revalidateApprovedExecution({
        batch,
        opportunity: opp,
        quote: liveQuote,
        account: this.lastAccount,
        positions: this.lastPositions,
        config: this.config,
        spec,
        alreadyExecutedCountInBatch: executedInBatch,
        executedRiskPctInBatch: executedRiskInBatch,
        hasExistingExecution: this.db.hasExecutionForOpportunity(opp.id),
      });

      if (!reval.valid) {
        opp.status = 'INVALIDATED';
        opp.gateStatus = 'BLOCKED';
        opp.gateReasons = [reval.reason];
        const skipRec: ExecutionRecord = {
          id: this.nextId('EXE'),
          batchId: batch.id,
          opportunityId: opp.id,
          environment: batch.environment,
          symbol: opp.symbol,
          direction: opp.direction,
          requestedLots: opp.suggestedLots,
          filledLots: 0,
          requestedPrice: opp.entryPrice,
          filledPrice: null,
          slippagePips: null,
          spreadPips: liveQuote.spreadPips,
          brokerOrderId: null,
          brokerDealId: null,
          status: 'SKIPPED',
          reason: reval.reason,
          createdAt: new Date().toISOString(),
        };
        this.db.saveExecutionRecord(skipRec);
        executions.push(skipRec);
        this.logAudit({
          category: 'RISK_GATE',
          symbol: opp.symbol,
          message: `Skipped approved ${opp.direction} ${opp.symbol}: ${reval.reason}`,
          outcome: 'BLOCKED',
        });
        continue;
      }

      try {
        const res = await this.adapter.submitOrder({
          symbol: opp.symbol,
          direction: opp.direction,
          volume: opp.suggestedLots,
          stopLoss: opp.stopLoss,
          takeProfit: opp.takeProfit,
          comment: `FIE ${batch.id}`,
        });

        const pSize = pipSizeForSymbol(opp.symbol);
        const fillPrice = res.fillPrice ?? (opp.direction === 'BUY' ? liveQuote.ask : liveQuote.bid);
        const slippagePips = Number((Math.abs(fillPrice - opp.entryPrice) / pSize).toFixed(1));

        if (!res.accepted) {
          opp.status = 'INVALIDATED';
          const failRec: ExecutionRecord = {
            id: this.nextId('EXE'),
            batchId: batch.id,
            opportunityId: opp.id,
            environment: batch.environment,
            symbol: opp.symbol,
            direction: opp.direction,
            requestedLots: opp.suggestedLots,
            filledLots: 0,
            requestedPrice: opp.entryPrice,
            filledPrice: null,
            slippagePips: null,
            spreadPips: liveQuote.spreadPips,
            brokerOrderId: res.orderId,
            brokerDealId: res.dealId,
            status: 'FAILED',
            reason: `Broker rejected (${res.retCode}): ${res.message}`,
            createdAt: new Date().toISOString(),
          };
          this.db.saveExecutionRecord(failRec);
          executions.push(failRec);
          this.logAudit({
            category: 'EXECUTION',
            symbol: opp.symbol,
            message: failRec.reason,
            outcome: 'ERROR',
          });
          continue;
        }

        opp.status = 'EXECUTED';
        executedInBatch += 1;
        executedRiskInBatch += opp.estimatedRiskPct;

        const okRec: ExecutionRecord = {
          id: this.nextId('EXE'),
          batchId: batch.id,
          opportunityId: opp.id,
          environment: batch.environment,
          symbol: opp.symbol,
          direction: opp.direction,
          requestedLots: opp.suggestedLots,
          filledLots: res.filledVolume,
          requestedPrice: opp.entryPrice,
          filledPrice: fillPrice,
          slippagePips,
          spreadPips: liveQuote.spreadPips,
          brokerOrderId: res.orderId,
          brokerDealId: res.dealId,
          status: 'EXECUTED',
          reason: `Verified MT5 fill (${res.retCode})`,
          createdAt: new Date().toISOString(),
        };
        this.db.saveExecutionRecord(okRec);
        executions.push(okRec);

        this.logAudit({
          category: 'EXECUTION',
          symbol: opp.symbol,
          message: `Executed ${opp.direction} ${res.filledVolume} lots @ ${fillPrice} (Deal ${res.dealId ?? 'N/A'}, Slippage ${slippagePips}p)`,
          outcome: 'ACCEPTED',
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'MT5 order call failed';
        const failRec: ExecutionRecord = {
          id: this.nextId('EXE'),
          batchId: batch.id,
          opportunityId: opp.id,
          environment: batch.environment,
          symbol: opp.symbol,
          direction: opp.direction,
          requestedLots: opp.suggestedLots,
          filledLots: 0,
          requestedPrice: opp.entryPrice,
          filledPrice: null,
          slippagePips: null,
          spreadPips: liveQuote.spreadPips,
          brokerOrderId: null,
          brokerDealId: null,
          status: 'FAILED',
          reason: msg,
          createdAt: new Date().toISOString(),
        };
        this.db.saveExecutionRecord(failRec);
        executions.push(failRec);
        this.logAudit({
          category: 'EXECUTION',
          symbol: opp.symbol,
          message: `Execution error for ${opp.symbol}: ${msg}`,
          outcome: 'ERROR',
        });
      }
    }

    batch.status = executedInBatch > 0 ? 'EXECUTED' : 'INVALIDATED';
    this.db.saveBatch(batch);
    this.engineStatus = 'SCANNING';

    await this.syncTerminalState(true);

    await this.notifications.dispatchAll({
      eventType: 'BATCH_EXECUTION_REPORT',
      dedupeKey: `batch-exec-${batch.id}`,
      title: `[${batch.environment}] Batch ${batch.id} Execution Report`,
      message: executions
        .map((e) => `${e.symbol} ${e.direction}: ${e.status} — ${e.reason}`)
        .join('\n'),
    });

    return { batch, executions };
  }

  public rejectBatch(batchId: string, operator: string): ApprovalBatch {
    const batch = this.db.getBatches(undefined, 50).find((b) => b.id === batchId);
    if (!batch) throw new Error(`Batch ${batchId} not found`);
    batch.status = 'REJECTED';
    for (const opp of batch.opportunities) {
      if (opp.status === 'AWAITING_APPROVAL' || opp.status === 'APPROVED') {
        opp.status = 'REJECTED';
      }
    }
    this.db.saveBatch(batch);
    this.logAudit({
      category: 'APPROVAL',
      symbol: batch.instruments.join(','),
      message: `Batch ${batch.id} rejected by ${operator}`,
      outcome: 'REJECTED',
    });
    void this.notifications.dispatchAll({
      eventType: 'BATCH_REJECTED',
      dedupeKey: `batch-reject-${batch.id}`,
      title: `Batch ${batch.id} Rejected`,
      message: `Operator ${operator} rejected batch ${batch.id}.`,
    });
    return batch;
  }

  public removeOpportunityFromBatch(batchId: string, opportunityId: string): ApprovalBatch {
    const batch = this.db.getBatches(undefined, 50).find((b) => b.id === batchId);
    if (!batch) throw new Error(`Batch ${batchId} not found`);
    batch.opportunities = batch.opportunities.filter((o) => o.id !== opportunityId);
    batch.opportunityCount = batch.opportunities.length;
    batch.instruments = Array.from(new Set(batch.opportunities.map((o) => o.symbol)));
    batch.buyCount = batch.opportunities.filter((o) => o.direction === 'BUY').length;
    batch.sellCount = batch.opportunities.filter((o) => o.direction === 'SELL').length;
    batch.recommendedOrder = batch.recommendedOrder.filter((id) => id !== opportunityId);
    if (batch.opportunities.length === 0) {
      batch.status = 'REJECTED';
    }
    this.db.saveBatch(batch);
    this.logAudit({
      category: 'BATCH',
      symbol: opportunityId,
      message: `Removed opportunity ${opportunityId} from batch ${batchId}`,
      outcome: 'UPDATED',
    });
    return batch;
  }

  public activateKillSwitch(active: boolean, operator: string) {
    this.config.killSwitchActive = active;
    if (active) {
      this.config.autoScanEnabled = false;
      this.engineStatus = 'SUSPENDED';
      const batches = this.db.getBatches(undefined, 50);
      for (const b of batches) {
        if (b.status === 'AWAITING_APPROVAL' || b.status === 'APPROVED') {
          b.status = 'SUSPENDED';
          for (const o of b.opportunities) {
            if (o.status === 'AWAITING_APPROVAL' || o.status === 'APPROVED') {
              o.status = 'SUSPENDED';
            }
          }
          this.db.saveBatch(b);
        }
      }
      this.logAudit({
        category: 'RISK_GATE',
        symbol: 'KILL_SWITCH',
        message: `Emergency kill switch activated by ${operator} — pending orders suspended; open positions remain protected`,
        outcome: 'BLOCKED',
      });
      void this.notifications.dispatchAll({
        eventType: 'EMERGENCY_SHUTDOWN',
        dedupeKey: `kill-switch-${Math.floor(Date.now() / 10000)}`,
        title: 'Emergency Kill Switch Activated',
        message: `Activated by ${operator}. All new orders and pending batches suspended. Existing positions remain visible with protective SL/TP.`,
      });
    } else {
      this.engineStatus = 'SCANNING';
      this.logAudit({
        category: 'RISK_GATE',
        symbol: 'KILL_SWITCH',
        message: `Emergency kill switch cleared by ${operator}`,
        outcome: 'UPDATED',
      });
    }
  }

  public async switchEnvironment(params: {
    target: 'DEMO' | 'LIVE';
    confirmLiveAccount?: boolean;
    operator: string;
  }) {
    if (params.target === 'DEMO') {
      this.config.environment = 'DEMO';
      this.config.liveActivated = false;
      this.logAudit({
        category: 'CONFIG',
        symbol: 'ENVIRONMENT',
        message: `Switched to DEMO environment by ${params.operator}`,
        outcome: 'UPDATED',
      });
      return;
    }

    if (!params.confirmLiveAccount) {
      throw new Error('Explicit live-account confirmation is required to activate LIVE mode');
    }

    if (!this.adapter) {
      throw new Error('Cannot activate LIVE mode while MT5 terminal is disconnected');
    }

    const acct = await this.adapter.getAccount();
    if (acct.tradeMode !== 'REAL') {
      throw new Error(
        `Connected MT5 account #${acct.login} is ${acct.tradeMode}; cannot activate LIVE mode without a REAL broker account`
      );
    }

    if (this.config.liveProfile.riskPerTradePct <= 0 || this.config.liveProfile.maxDailyLossPct <= 0) {
      throw new Error('Valid LIVE risk limits must be configured before LIVE activation');
    }

    this.config.environment = 'LIVE';
    this.config.liveActivated = true;
    this.config.demoOnly = false;
    this.logAudit({
      category: 'SECURITY',
      symbol: 'LIVE_MODE',
      message: `LIVE trading activated by ${params.operator} on account #${acct.login} (${acct.server})`,
      outcome: 'ACCEPTED',
    });
  }

  public async closePosition(positionId: string, operator: string) {
    if (!this.adapter) throw new Error('MT5 terminal not connected');
    const existing = this.lastPositions.find((p) => p.id === positionId);
    const res = await this.adapter.closePosition(positionId);
    if (!res.accepted) {
      throw new Error(`MT5 close failed (${res.retCode}): ${res.message}`);
    }
    if (existing) {
      this.db.recordClosedPosition(
        existing.id,
        this.config.environment,
        existing.symbol,
        existing.direction,
        existing.lots,
        existing.openPrice,
        res.fillPrice ?? existing.currentPrice,
        existing.stopLoss,
        existing.takeProfit,
        existing.unrealizedPnl,
        existing.strategyId
      );
    }
    this.logAudit({
      category: 'EXECUTION',
      symbol: existing?.symbol ?? 'MT5',
      message: `Closed position #${positionId} by ${operator}`,
      outcome: 'CLOSED',
    });
    await this.syncTerminalState(true);
  }

  public async modifyPositionProtection(params: {
    positionId: string;
    stopLoss: number;
    takeProfit: number;
    operator: string;
  }) {
    if (!this.adapter) throw new Error('MT5 terminal not connected');
    if (params.stopLoss <= 0 || params.takeProfit <= 0) {
      throw new Error('Protective stop-loss and take-profit must remain positive (SL cannot be removed)');
    }
    const ok = await this.adapter.modifyPosition({
      positionId: params.positionId,
      stopLoss: params.stopLoss,
      takeProfit: params.takeProfit,
    });
    if (!ok) {
      throw new Error('Broker rejected SL/TP modification');
    }
    this.logAudit({
      category: 'EXECUTION',
      symbol: 'MT5',
      message: `Modified position #${params.positionId} SL=${params.stopLoss}, TP=${params.takeProfit} by ${params.operator}`,
      outcome: 'UPDATED',
    });
    await this.syncTerminalState(true);
  }

  public async runBacktest(params: {
    symbol: string;
    timeframe: Timeframe;
    strategyId: string;
    mode: 'HISTORICAL' | 'OUT_OF_SAMPLE' | 'WALK_FORWARD';
    candlesOverride?: RawCandle[];
  }): Promise<BacktestReport> {
    const profile = getActiveProfile(this.config);
    let candles = params.candlesOverride ?? this.lastCandleCache[params.symbol];

    if ((!candles || candles.length < 100) && this.adapter) {
      candles = await this.adapter.getCandles(
        params.symbol,
        params.timeframe,
        this.config.candleCount
      );
      if (candles.length > 0) {
        this.lastCandleCache[params.symbol] = candles;
        this.db.recordCandles(params.symbol, params.timeframe, candles);
      }
    }

    if (!candles || candles.length < 100) {
      throw new Error(
        `Insufficient historical candles for ${params.symbol} (${candles?.length ?? 0} available, need >= 100 from connected MT5 terminal)`
      );
    }

    const report = runWalkForwardBacktest({
      id: this.nextId('BT'),
      symbol: params.symbol,
      timeframe: params.timeframe,
      strategyId: params.strategyId,
      mode: params.mode,
      candles,
      spreadPips: profile.maxSpreadPips * 0.7,
      slippagePips: 0.3,
      commissionPerLot: 7.0,
      riskPct: profile.riskPerTradePct,
      startingEquity: this.lastAccount?.equity ?? 10000,
    });

    this.db.saveBacktest(report);
    this.logAudit({
      category: 'SIGNAL',
      symbol: params.symbol,
      message: `Completed ${params.mode} backtest (${params.strategyId}, ${candles.length} bars, PF ${report.profitFactor})`,
      outcome: 'UPDATED',
    });

    return report;
  }

  public getStateResponse(auth: EngineStateResponse['auth']): EngineStateResponse {
    const provider = this.adapter?.provider ?? detectConfiguredProvider();
    return {
      connected: Boolean(this.adapter && this.lastAccount && !this.health.lastError),
      provider,
      connectionError: this.adapter
        ? this.health.lastError
        : 'No MT5 connection configured. For local MT5, run mt5_bridge/mt5_bridge.py and set MT5_BRIDGE_URL (or configure METAAPI_TOKEN + METAAPI_ACCOUNT_ID).',
      lastSyncAt: this.health.lastSuccessAt,
      engineStatus: this.engineStatus,
      auth,
      config: {
        ...this.config,
        symbols: [...this.config.symbols],
        extraInstruments: [...this.config.extraInstruments],
        demoProfile: { ...this.config.demoProfile },
        liveProfile: { ...this.config.liveProfile },
      },
      account: this.lastAccount,
      discoveredSymbols: this.discoveredSymbols,
      quotes: this.lastQuotes,
      batches: this.db.getBatches(this.config.environment, 25),
      executions: this.db.getExecutions(50),
      positions: this.lastPositions,
      strategies: this.db.getStrategyStats(),
      backtests: this.db.getBacktests(15),
      calendarEvents: this.lastCalendar,
      notifications: { ...this.notifications.settings },
      notificationHistory: this.db.getNotifications(50),
      desktopAlerts: this.notifications.drainDesktopAlerts(),
      auditLog: this.db.getAuditLog(100),
      priceHistory: this.lastPriceHistory,
    };
  }
}
