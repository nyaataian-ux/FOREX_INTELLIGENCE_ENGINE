import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import { OperatorAuth } from '../server/auth.ts';
import { runWalkForwardBacktest } from '../server/backtester.ts';
import { createInitialConfig } from '../server/config.ts';
import { ForexIntelligenceEngine } from '../server/engine.ts';
import {
  WindowsBridgeMt5Adapter,
  type BrokerExecutionResult,
  type Mt5Adapter,
  type RawCandle,
  type RawQuote,
} from '../server/mt5Client.ts';
import { evaluateOpportunityRisk } from '../server/riskManager.ts';
import type {
  AccountSnapshot,
  BrokerSymbolSpec,
  EngineConfig,
  MarketQuote,
  Position,
  Timeframe,
} from '../src/types/engine.ts';

function buildTrendingCandles(
  count: number,
  startPrice: number,
  stepPerBar: number,
  pipSize = 0.0001
): RawCandle[] {
  const candles: RawCandle[] = [];
  const startMs = Date.UTC(2026, 0, 5, 8, 0, 0);
  let price = startPrice;
  const dir = stepPerBar >= 0 ? 1 : -1;
  const mag = Math.abs(stepPerBar);
  for (let i = 0; i < count; i++) {
    // 20-bar impulse/pullback cycle ending in constructive momentum resumption (RSI ~64, MACD aligned)
    const phase = (i + 7) % 20;
    const move = phase < 10 ? dir * mag * 1.2 : -dir * mag * 1.0;
    const open = price;
    const close = Number((price + move).toFixed(5));
    const high = Number((Math.max(open, close) + pipSize * 2.5).toFixed(5));
    const low = Number((Math.min(open, close) - pipSize * 2.5).toFixed(5));
    candles.push({
      time: new Date(startMs + i * 15 * 60 * 1000).toISOString(),
      open,
      high,
      low,
      close,
      volume: 120 + (i % 40),
    });
    price = close;
  }
  return candles;
}

function buildFlatCandles(count: number, basePrice: number, pipSize = 0.0001): RawCandle[] {
  const candles: RawCandle[] = [];
  const startMs = Date.UTC(2026, 0, 5, 8, 0, 0);
  for (let i = 0; i < count; i++) {
    const jitter = (i % 2 === 0 ? 1 : -1) * pipSize * 0.5;
    const open = basePrice;
    const close = Number((basePrice + jitter).toFixed(5));
    candles.push({
      time: new Date(startMs + i * 15 * 60 * 1000).toISOString(),
      open,
      high: Number((basePrice + pipSize * 2).toFixed(5)),
      low: Number((basePrice - pipSize * 2).toFixed(5)),
      close,
      volume: 50,
    });
  }
  return candles;
}

class TestMt5Adapter implements Mt5Adapter {
  public readonly provider = 'windows_bridge' as const;
  public tradeMode: 'DEMO' | 'REAL' | 'CONTEST' = 'DEMO';
  public failConnection = false;
  public rejectOrders = false;
  public openPositions: Position[] = [];
  public candleLimitRequests: number[] = [];
  public quoteOverrides: Record<string, Partial<RawQuote>> = {};
  public candlesBySymbol: Record<string, RawCandle[]> = {};
  public submittedOrders: { symbol: string; direction: 'BUY' | 'SELL'; volume: number }[] = [];

  private orderSeq = 100;

  constructor(suffix = '') {
    const eurusd = `EURUSD${suffix}`;
    const gbpusd = `GBPUSD${suffix}`;
    const usdjpy = `USDJPY${suffix}`;
    this.candlesBySymbol = {
      [eurusd]: buildTrendingCandles(1500, 1.072, 0.00018, 0.0001),
      [gbpusd]: buildTrendingCandles(1500, 1.298, -0.00018, 0.0001),
      [usdjpy]: buildFlatCandles(1500, 152.1, 0.01),
    };
  }

  public async getAccount(): Promise<AccountSnapshot> {
    if (this.failConnection) throw new Error('MT5 bridge unreachable (503)');
    return {
      login: '50129941',
      server: 'Broker-MT5-Test',
      broker: 'TestBroker',
      currency: 'USD',
      leverage: 100,
      tradeMode: this.tradeMode,
      balance: 25000,
      equity: 25000,
      marginUsed: 0,
      freeMargin: 25000,
      dailyPnl: 0,
      dailyPnlPct: 0,
      totalDrawdownPct: 0,
      openPositionsCount: this.openPositions.length,
      utcHour: 10,
      sessionOpen: true,
    };
  }

  public async getPositions(): Promise<Position[]> {
    if (this.failConnection) throw new Error('MT5 bridge unreachable');
    return this.openPositions;
  }

  public async discoverSymbols(config: EngineConfig): Promise<BrokerSymbolSpec[]> {
    if (this.failConnection) throw new Error('MT5 bridge unreachable');
    return config.symbols.map((raw) => {
      const symbol = config.symbolSuffix && !raw.endsWith(config.symbolSuffix)
        ? `${raw}${config.symbolSuffix}`
        : raw;
      const isJpy = symbol.includes('JPY');
      return {
        symbol,
        baseCurrency: symbol.slice(0, 3),
        quoteCurrency: symbol.slice(3, 6),
        category: 'FOREX',
        digits: isJpy ? 3 : 5,
        tickSize: isJpy ? 0.001 : 0.00001,
        tickValue: isJpy ? 0.66 : 1.0,
        contractSize: 100000,
        volumeMin: 0.01,
        volumeMax: 50,
        volumeStep: 0.01,
        validated: true,
        enabled: true,
        validationNotes: 'Validated in test broker feed',
      };
    });
  }

  public async getQuote(symbol: string): Promise<RawQuote> {
    if (this.failConnection) throw new Error('MT5 bridge unreachable');
    const series = this.candlesBySymbol[symbol] ?? [];
    const lastClose = series.length > 0 ? series[series.length - 1].close : 1.1;
    const pip = symbol.includes('JPY') ? 0.01 : 0.0001;
    const base: RawQuote = {
      symbol,
      bid: lastClose,
      ask: Number((lastClose + pip * 0.9).toFixed(symbol.includes('JPY') ? 3 : 5)),
      timeMs: Date.now(),
    };
    return { ...base, ...(this.quoteOverrides[symbol] ?? {}) };
  }

  public async getCandles(symbol: string, _tf: Timeframe, limit: number): Promise<RawCandle[]> {
    if (this.failConnection) throw new Error('MT5 bridge unreachable');
    this.candleLimitRequests.push(limit);
    const series = this.candlesBySymbol[symbol] ?? [];
    return series.slice(-limit);
  }

  public async submitOrder(params: {
    symbol: string;
    direction: 'BUY' | 'SELL';
    volume: number;
    stopLoss: number;
    takeProfit: number;
    comment: string;
  }): Promise<BrokerExecutionResult> {
    if (this.failConnection) throw new Error('MT5 order transport failed');
    this.submittedOrders.push({
      symbol: params.symbol,
      direction: params.direction,
      volume: params.volume,
    });
    if (this.rejectOrders) {
      return {
        accepted: false,
        orderId: null,
        dealId: null,
        fillPrice: null,
        filledVolume: 0,
        retCode: 'TRADE_RETCODE_REJECT',
        message: 'Broker rejected order in test',
      };
    }
    const q = await this.getQuote(params.symbol);
    const fillPrice = params.direction === 'BUY' ? q.ask : q.bid;
    const id = String(++this.orderSeq);
    this.openPositions.push({
      id: `POS-${id}`,
      environment: 'DEMO',
      symbol: params.symbol,
      direction: params.direction,
      lots: params.volume,
      openPrice: fillPrice,
      currentPrice: fillPrice,
      stopLoss: params.stopLoss,
      takeProfit: params.takeProfit,
      unrealizedPnl: 12.5,
      pips: 1.5,
      openedAt: new Date().toISOString(),
      timeframe: 'M15',
      strategyId: 'STRAT_TREND_PULLBACK',
    });
    return {
      accepted: true,
      orderId: `ORD-${id}`,
      dealId: `DEAL-${id}`,
      fillPrice,
      filledVolume: params.volume,
      retCode: 'TRADE_RETCODE_DONE',
      message: 'Executed on MT5',
    };
  }

  public async modifyPosition(): Promise<boolean> {
    return true;
  }

  public async closePosition(positionId: string): Promise<BrokerExecutionResult> {
    const idx = this.openPositions.findIndex((p) => p.id === positionId);
    const pos = idx >= 0 ? this.openPositions[idx] : null;
    if (idx >= 0) this.openPositions.splice(idx, 1);
    return {
      accepted: true,
      orderId: `CLOSE-${positionId}`,
      dealId: `DEAL-CLOSE-${positionId}`,
      fillPrice: pos ? pos.currentPrice : 1.1,
      filledVolume: pos ? pos.lots : 0.1,
      retCode: 'TRADE_RETCODE_DONE',
      message: 'Closed',
    };
  }
}

function createTestEngine(adapter: TestMt5Adapter, suffix = '') {
  const engine = new ForexIntelligenceEngine({
    baseDir: os.tmpdir(),
    dbPath: ':memory:',
    adapter,
  });
  engine.config.symbolSuffix = suffix;
  engine.config.sessionStartUtc = 0;
  engine.config.sessionEndUtc = 0;
  // Ensure test calendar does not suppress trades cleanly
  engine.config.mlConfidenceThreshold = 58;
  return engine;
}

test('TESTS A, B, C: Market scanning, symbol discovery, opportunity ranking, and batch assembly', async () => {
  const adapter = new TestMt5Adapter('.');
  const engine = createTestEngine(adapter, '.');

  const scanRes = await engine.scanAndBuildBatch('M15');
  assert.equal(scanRes.connected, true);
  assert.equal(scanRes.error, null);
  assert.ok(scanRes.batch, 'Expected qualifying approval batch to be assembled');

  // Test A: Baseline 1500-candle fetch and suffix discovery
  assert.ok(adapter.candleLimitRequests.includes(1500), 'Expected 1500-candle baseline fetch');
  const state = engine.getStateResponse({ authenticated: true, setupRequired: false, operatorLabel: 'Tester' });
  assert.ok(state.discoveredSymbols.some((s) => s.symbol === 'EURUSD.' && s.validated));

  // Test B & C: Qualifying opportunities ranked, flat USDJPY discarded, correlation & BUY/SELL split populated
  const batch = scanRes.batch!;
  assert.equal(batch.environment, 'DEMO');
  assert.equal(batch.status, 'AWAITING_APPROVAL');
  assert.ok(batch.opportunityCount >= 1);
  assert.ok(batch.opportunities.every((o) => o.symbol !== 'USDJPY.'));
  for (let i = 1; i < batch.opportunities.length; i++) {
    assert.ok(batch.opportunities[i - 1].rankScore >= batch.opportunities[i].rankScore);
  }
  assert.ok(batch.estimatedAggregateRiskPct > 0);
  assert.ok(batch.estimatedAggregateRiskAmount > 0);
  assert.ok(batch.buyCount + batch.sellCount === batch.opportunityCount);
  assert.ok(batch.correlationAnalysis.length >= 1);

  engine.db.close();
});

test('TEST D: Multi-channel notifications (Dashboard, Desktop, Telegram) and deduplication', async () => {
  const adapter = new TestMt5Adapter();
  const engine = createTestEngine(adapter);

  const prevToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevChat = process.env.TELEGRAM_CHAT_ID;
  const prevFetch = globalThis.fetch;

  let telegramCalls = 0;
  process.env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
  process.env.TELEGRAM_CHAT_ID = '99887766';
  globalThis.fetch = (async () => {
    telegramCalls += 1;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;

  try {
    const first = await engine.notifications.dispatchAll({
      eventType: 'NEW_APPROVAL_BATCH',
      dedupeKey: 'batch-dedupe-test',
      title: 'New Batch Ready',
      message: 'EURUSD BUY 0.25 lots',
    });
    assert.equal(telegramCalls, 1);
    assert.ok(first.some((e) => e.channel === 'DASHBOARD' && e.status === 'SENT'));
    assert.ok(first.some((e) => e.channel === 'DESKTOP' && e.status === 'SENT'));
    assert.ok(first.some((e) => e.channel === 'TELEGRAM' && e.status === 'SENT'));
    assert.ok(first.some((e) => e.channel === 'EMAIL' && e.status === 'SKIPPED_UNCONFIGURED'));
    assert.equal(engine.notifications.drainDesktopAlerts().length, 1);

    const dup = await engine.notifications.dispatchAll({
      eventType: 'NEW_APPROVAL_BATCH',
      dedupeKey: 'batch-dedupe-test',
      title: 'New Batch Ready',
      message: 'Duplicate suppressed',
    });
    assert.equal(telegramCalls, 1, 'Duplicate alert must not re-send to Telegram');
    assert.equal(dup[0].status, 'DEDUPED');
    assert.ok(engine.db.getNotifications(20).length >= 5);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevToken;
    if (prevChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
    else process.env.TELEGRAM_CHAT_ID = prevChat;
    engine.db.close();
  }
});

test('TESTS E, G, H: Operator auth, selective batch approval, MT5 execution, and position closing', async () => {
  const adapter = new TestMt5Adapter();
  const engine = createTestEngine(adapter);
  const auth = new OperatorAuth(engine.db);

  // First-run passcode setup & verification
  assert.equal(auth.isSetupRequired(), true);
  const token = auth.claimFirstRunPasscode('quant-pass-123', 'DeskLead');
  assert.equal(auth.isSetupRequired(), false);
  assert.equal(auth.verifyAndIssueToken('wrong-pass'), null);
  assert.ok(auth.verifyToken(token)?.sub === 'DeskLead');

  const scanRes = await engine.scanAndBuildBatch('M15');
  const batch = scanRes.batch!;
  const firstOpp = batch.opportunities[0];

  // Test E & G: Selective approval of 1 opportunity and verified broker execution
  const execRes = await engine.approveAndExecuteBatch({
    batchId: batch.id,
    selectedOpportunityIds: [firstOpp.id],
    maxAuthorizedTrades: 1,
    approvedBy: 'DeskLead',
    channel: 'DASHBOARD',
  });
  assert.equal(execRes.executions.length, 1);
  assert.equal(execRes.executions[0].status, 'EXECUTED');
  assert.ok(execRes.executions[0].brokerDealId);
  assert.equal(adapter.submittedOrders.length, 1);
  assert.equal(engine.getStateResponse({ authenticated: true, setupRequired: false, operatorLabel: 'DeskLead' }).positions.length, 1);

  // Test H: Position closing updates closed positions & strategy stats in SQLite
  const posId = adapter.openPositions[0].id;
  await engine.closePosition(posId, 'DeskLead');
  assert.equal(adapter.openPositions.length, 0);
  const stats = engine.db.getStrategyStats().find((s) => s.strategyId === 'STRAT_TREND_PULLBACK');
  assert.ok(stats && stats.totalTrades === 1 && stats.netPnl > 0);

  // Rejection test on second batch
  const scan2 = await engine.scanAndBuildBatch('M15');
  assert.ok(scan2.batch);
  const rejected = engine.rejectBatch(scan2.batch!.id, 'DeskLead');
  assert.equal(rejected.status, 'REJECTED');

  engine.db.close();
});

test('TESTS F & G (Broker Rejection): Pre-execution drift/spread revalidation & broker failure handling', async () => {
  const adapter = new TestMt5Adapter();
  const engine = createTestEngine(adapter);

  const scan1 = await engine.scanAndBuildBatch('M15');
  const batch1 = scan1.batch!;
  const target = batch1.opportunities[0];

  // Simulate huge price drift before order submission
  adapter.quoteOverrides[target.symbol] = {
    bid: target.entryPrice + 0.015,
    ask: target.entryPrice + 0.0152,
    timeMs: Date.now(),
  };

  const resDrift = await engine.approveAndExecuteBatch({
    batchId: batch1.id,
    selectedOpportunityIds: [target.id],
    approvedBy: 'Operator',
    channel: 'DASHBOARD',
  });
  assert.equal(resDrift.executions[0].status, 'SKIPPED');
  assert.equal(adapter.submittedOrders.length, 0, 'Drifted opportunity must never be submitted to MT5');

  // Reset quote & verify broker rejection marks FAILED (never EXECUTED)
  delete adapter.quoteOverrides[target.symbol];
  adapter.rejectOrders = true;
  const scan2 = await engine.scanAndBuildBatch('M15');
  const batch2 = scan2.batch!;
  const resBrokerFail = await engine.approveAndExecuteBatch({
    batchId: batch2.id,
    selectedOpportunityIds: [batch2.opportunities[0].id],
    approvedBy: 'Operator',
    channel: 'DASHBOARD',
  });
  assert.equal(resBrokerFail.executions[0].status, 'FAILED');
  assert.ok(resBrokerFail.executions[0].reason.includes('TRADE_RETCODE_REJECT'));

  engine.db.close();
});

test('TESTS I, J, K, L, M: Risk gates, Kill Switch, expiry, LIVE lock, audit trail, outage & duplicate execution prevention', async () => {
  const adapter = new TestMt5Adapter();
  const engine = createTestEngine(adapter);

  // Test I: Risk protection rules
  const dummyQuote: MarketQuote = {
    symbol: 'EURUSD',
    bid: 1.09,
    ask: 1.0901,
    spreadPips: 1.0,
    atrPips: 20,
    trendBias: 'BUY',
    mtfAligned: true,
    confidence: 72,
    lastTickAgeSec: 1,
    stale: false,
    spreadOk: true,
  };
  const dummyAccount: AccountSnapshot = {
    login: '1',
    server: 'Demo',
    broker: 'B',
    currency: 'USD',
    leverage: 100,
    tradeMode: 'DEMO',
    balance: 10000,
    equity: 10000,
    marginUsed: 0,
    freeMargin: 10000,
    dailyPnl: -350,
    dailyPnlPct: -3.5,
    totalDrawdownPct: 1.0,
    openPositionsCount: 0,
    utcHour: 10,
    sessionOpen: true,
  };
  const riskCheck = evaluateOpportunityRisk({
    opportunity: {
      symbol: 'EURUSD',
      direction: 'BUY',
      entryPrice: 1.0901,
      stopLoss: 1.0881,
      takeProfit: 1.0941,
      riskReward: 2.0,
      suggestedLots: 0.25,
      estimatedRiskAmount: 50,
      estimatedRiskPct: 0.5,
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    },
    quote: dummyQuote,
    account: dummyAccount,
    positions: [],
    config: engine.config,
  });
  assert.equal(riskCheck.gateStatus, 'BLOCKED');
  assert.ok(riskCheck.gateReasons.some((r) => r.includes('Daily loss')));

  // Test J: Expired batch blocked
  const scanRes = await engine.scanAndBuildBatch('M15');
  const expBatch = scanRes.batch!;
  expBatch.expiresAt = new Date(Date.now() - 5000).toISOString();
  engine.db.saveBatch(expBatch);
  await assert.rejects(
    () =>
      engine.approveAndExecuteBatch({
        batchId: expBatch.id,
        approvedBy: 'Operator',
        channel: 'DASHBOARD',
      }),
    /expired/i
  );

  // Test I (Kill Switch): Suspends pending batches while preserving open positions
  adapter.openPositions = [
    {
      id: 'OPEN-1',
      environment: 'DEMO',
      symbol: 'EURUSD',
      direction: 'BUY',
      lots: 0.2,
      openPrice: 1.09,
      currentPrice: 1.091,
      stopLoss: 1.088,
      takeProfit: 1.095,
      unrealizedPnl: 20,
      pips: 10,
      openedAt: new Date().toISOString(),
      timeframe: 'M15',
    },
  ];
  const scanForKill = await engine.scanAndBuildBatch('M15');
  assert.ok(scanForKill.batch);
  engine.activateKillSwitch(true, 'Operator');
  assert.equal(engine.config.killSwitchActive, true);
  assert.equal(engine.db.getBatches('DEMO', 10)[0].status, 'SUSPENDED');
  const blockedScan = await engine.scanAndBuildBatch('M15');
  assert.equal(blockedScan.batch, null);
  assert.equal(engine.getStateResponse({ authenticated: true, setupRequired: false, operatorLabel: 'Operator' }).positions.length, 1);
  engine.activateKillSwitch(false, 'Operator');

  // Test K: LIVE mode lock requires explicit confirmation + REAL broker account
  await assert.rejects(
    () => engine.switchEnvironment({ target: 'LIVE', confirmLiveAccount: false, operator: 'Op' }),
    /confirmation/i
  );
  await assert.rejects(
    () => engine.switchEnvironment({ target: 'LIVE', confirmLiveAccount: true, operator: 'Op' }),
    /DEMO/i
  );
  adapter.tradeMode = 'REAL';
  await engine.switchEnvironment({ target: 'LIVE', confirmLiveAccount: true, operator: 'Op' });
  assert.equal(engine.config.environment, 'LIVE');

  // Cannot execute a DEMO batch while in LIVE mode
  const demoBatch = engine.db.getBatches('DEMO', 5)[0];
  await assert.rejects(
    () =>
      engine.approveAndExecuteBatch({
        batchId: demoBatch.id,
        approvedBy: 'Op',
        channel: 'DASHBOARD',
      }),
    /belongs to DEMO/i
  );

  // Switch back to DEMO for outage & duplicate checks
  await engine.switchEnvironment({ target: 'DEMO', operator: 'Op' });
  adapter.tradeMode = 'DEMO';

  // Test M: Outage handling + recovery
  adapter.failConnection = true;
  const down = await engine.syncTerminalState(true);
  assert.equal(down.connected, false);
  assert.ok(down.error);
  adapter.failConnection = false;
  const recovered = await engine.syncTerminalState(true);
  assert.equal(recovered.connected, true);

  // Test M: Duplicate opportunity execution prevented
  adapter.openPositions = [];
  const scanDup = await engine.scanAndBuildBatch('M15');
  const bDup = scanDup.batch!;
  const oppId = bDup.opportunities[0].id;
  await engine.approveAndExecuteBatch({
    batchId: bDup.id,
    selectedOpportunityIds: [oppId],
    approvedBy: 'Op',
    channel: 'DASHBOARD',
  });
  // Force status back to AWAITING_APPROVAL in memory/DB to simulate replay attempt
  bDup.status = 'AWAITING_APPROVAL';
  engine.db.saveBatch(bDup);
  adapter.openPositions = [];
  const replay = await engine.approveAndExecuteBatch({
    batchId: bDup.id,
    selectedOpportunityIds: [oppId],
    approvedBy: 'Op',
    channel: 'DASHBOARD',
  });
  assert.equal(replay.executions[0].status, 'SKIPPED');
  assert.ok(replay.executions[0].reason.includes('Duplicate execution prevented'));

  // Test L: Audit trail captures full operational history
  const audit = engine.db.getAuditLog(100);
  const categories = new Set(audit.map((a) => a.category));
  assert.ok(categories.has('BATCH'));
  assert.ok(categories.has('APPROVAL'));
  assert.ok(categories.has('EXECUTION'));
  assert.ok(categories.has('RISK_GATE'));
  assert.ok(categories.has('CONNECTION'));
  assert.ok(categories.has('SECURITY'));

  engine.db.close();
});

test('Backtester: Chronological walk-forward simulation models spread, slippage, commission, and folds', () => {
  const candles = buildTrendingCandles(600, 1.07, 0.00018, 0.0001);
  const report = runWalkForwardBacktest({
    id: 'BT-TEST-1',
    symbol: 'EURUSD',
    timeframe: 'M15',
    strategyId: 'STRAT_TREND_PULLBACK',
    mode: 'WALK_FORWARD',
    candles,
    spreadPips: 1.0,
    slippagePips: 0.3,
    commissionPerLot: 7.0,
    riskPct: 0.5,
    startingEquity: 10000,
  });

  assert.equal(report.candlesEvaluated, 600);
  assert.equal(report.folds.length, 3);
  assert.ok(report.sensitivity && report.sensitivity.length === 3);
  assert.equal(report.spreadCostModelledPips, 1.0);
  assert.equal(report.slippageModelledPips, 0.3);
  assert.equal(report.commissionPerLot, 7.0);
});

test('Local Windows MT5 Bridge Adapter: HTTP contract, Bearer auth, symbol suffix query, and trade execution', async () => {
  const seenAuth: string[] = [];
  let capturedSymbolQuery = '';
  const server = http.createServer((req, res) => {
    seenAuth.push(String(req.headers.authorization || ''));
    if (req.headers.authorization !== 'Bearer local-secret-xyz') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'Unauthorized' }));
      return;
    }

    const url = new URL(req.url || '/', 'http://127.0.0.1');
    res.writeHead(200, { 'Content-Type': 'application/json' });

    if (url.pathname === '/account') {
      res.end(
        JSON.stringify({
          login: '100200',
          server: 'LocalBroker-Demo',
          broker: 'LocalBroker',
          currency: 'USD',
          leverage: 100,
          tradeMode: 'DEMO',
          balance: 10000,
          equity: 10000,
          marginUsed: 0,
          freeMargin: 10000,
        })
      );
      return;
    }

    if (url.pathname === '/symbols') {
      capturedSymbolQuery = url.searchParams.toString();
      res.end(
        JSON.stringify([
          {
            symbol: 'EURUSD.',
            baseCurrency: 'EUR',
            quoteCurrency: 'USD',
            digits: 5,
            tickSize: 0.00001,
            tickValue: 1,
            contractSize: 100000,
            volumeMin: 0.01,
            volumeMax: 50,
            volumeStep: 0.01,
            validated: true,
            enabled: true,
            validationNotes: 'Validated in local MT5 terminal',
          },
        ])
      );
      return;
    }

    if (url.pathname === '/trade') {
      res.end(
        JSON.stringify({
          accepted: true,
          orderId: '9911',
          dealId: '8811',
          fillPrice: 1.09512,
          filledVolume: 0.1,
          retCode: '10009',
          message: 'Request executed',
        })
      );
      return;
    }

    res.end(JSON.stringify([]));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  try {
    const adapter = new WindowsBridgeMt5Adapter(
      `http://127.0.0.1:${addr.port}`,
      'local-secret-xyz'
    );
    const cfg = createInitialConfig();
    cfg.symbolSuffix = '.';

    const acct = await adapter.getAccount();
    assert.equal(acct.login, '100200');
    assert.equal(acct.tradeMode, 'DEMO');

    const specs = await adapter.discoverSymbols(cfg);
    assert.equal(specs[0].symbol, 'EURUSD.');
    assert.ok(capturedSymbolQuery.includes('suffix=.'));

    const fill = await adapter.submitOrder({
      symbol: 'EURUSD.',
      direction: 'BUY',
      volume: 0.1,
      stopLoss: 1.092,
      takeProfit: 1.101,
      comment: 'FIE local test',
    });
    assert.equal(fill.accepted, true);
    assert.equal(fill.dealId, '8811');
    assert.ok(seenAuth.every((h) => h === 'Bearer local-secret-xyz'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
