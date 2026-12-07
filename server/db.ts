import { DatabaseSync, backup } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AccountSnapshot,
  ApprovalBatch,
  AuditEntry,
  BacktestReport,
  ExecutionRecord,
  IndicatorSnapshot,
  MlPrediction,
  NotificationLogEntry,
  Position,
  StrategyStats,
  TradingEnvironment,
} from '../src/types/engine.ts';

function resolveConfinedDbPath(rawPath: string | undefined, baseDir: string): string {
  const safeBase = path.resolve(baseDir, 'data');
  fs.mkdirSync(safeBase, { recursive: true });
  const requested = (rawPath || '').trim();
  if (!requested) {
    return path.join(safeBase, 'fie.db');
  }
  const candidate = path.resolve(baseDir, requested);
  if (!candidate.startsWith(path.resolve(baseDir) + path.sep)) {
    return path.join(safeBase, 'fie.db');
  }
  fs.mkdirSync(path.dirname(candidate), { recursive: true });
  return candidate;
}

export class FieDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  private readonly baseDir: string;

  constructor(baseDir: string, dbPathOverride?: string) {
    this.baseDir = path.resolve(baseDir);
    this.dbPath =
      dbPathOverride === ':memory:'
        ? ':memory:'
        : resolveConfinedDbPath(dbPathOverride ?? process.env.FIE_DB_PATH, this.baseDir);
    this.db = new DatabaseSync(this.dbPath);
    this.migrate();
    this.seedDefaults();
  }

  private migrate() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS operator_auth (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        passcode_hash TEXT NOT NULL,
        operator_label TEXT NOT NULL DEFAULT 'Primary Operator',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS market_candles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        bar_time TEXT NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume REAL NOT NULL DEFAULT 0,
        recorded_at TEXT NOT NULL,
        UNIQUE(symbol, timeframe, bar_time)
      );

      CREATE TABLE IF NOT EXISTS technical_indicators (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        computed_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_versions (
        version TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        calibration_method TEXT NOT NULL,
        created_at TEXT NOT NULL,
        active INTEGER NOT NULL DEFAULT 1
      );

      CREATE TABLE IF NOT EXISTS ml_predictions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        model_version TEXT NOT NULL,
        regime TEXT NOT NULL,
        raw_score REAL NOT NULL,
        calibrated_probability REAL NOT NULL,
        drivers_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS opportunity_batches (
        id TEXT PRIMARY KEY,
        environment TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS trading_signals (
        id TEXT PRIMARY KEY,
        batch_id TEXT,
        environment TEXT NOT NULL,
        symbol TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        direction TEXT NOT NULL,
        strategy_id TEXT NOT NULL,
        status TEXT NOT NULL,
        confidence REAL NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS approval_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_id TEXT NOT NULL UNIQUE,
        environment TEXT NOT NULL,
        approved_by TEXT NOT NULL,
        channel TEXT NOT NULL,
        selected_ids_json TEXT NOT NULL,
        max_authorized_trades INTEGER NOT NULL,
        max_aggregate_risk_pct REAL NOT NULL,
        approved_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS execution_records (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        opportunity_id TEXT NOT NULL UNIQUE,
        environment TEXT NOT NULL,
        symbol TEXT NOT NULL,
        direction TEXT NOT NULL,
        status TEXT NOT NULL,
        broker_order_id TEXT,
        broker_deal_id TEXT,
        created_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS positions (
        id TEXT PRIMARY KEY,
        environment TEXT NOT NULL,
        symbol TEXT NOT NULL,
        direction TEXT NOT NULL,
        lots REAL NOT NULL,
        open_price REAL NOT NULL,
        close_price REAL,
        stop_loss REAL NOT NULL,
        take_profit REAL NOT NULL,
        realized_pnl REAL,
        status TEXT NOT NULL,
        strategy_id TEXT,
        opened_at TEXT NOT NULL,
        closed_at TEXT
      );

      CREATE TABLE IF NOT EXISTS account_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        environment TEXT NOT NULL,
        login TEXT NOT NULL,
        server TEXT NOT NULL,
        balance REAL NOT NULL,
        equity REAL NOT NULL,
        drawdown_pct REAL NOT NULL,
        captured_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS risk_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        environment TEXT NOT NULL,
        symbol TEXT NOT NULL,
        event_type TEXT NOT NULL,
        message TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notification_history (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        event_type TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS backtesting_results (
        id TEXT PRIMARY KEY,
        symbol TEXT NOT NULL,
        timeframe TEXT NOT NULL,
        strategy_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        created_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS strategy_configs (
        strategy_id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        auto_disabled_reason TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_trail (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        environment TEXT NOT NULL,
        category TEXT NOT NULL,
        symbol TEXT NOT NULL,
        message TEXT NOT NULL,
        outcome TEXT NOT NULL
      );
    `);
  }

  private seedDefaults() {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO model_versions (version, name, description, calibration_method, created_at, active)
         VALUES (?, ?, ?, ?, ?, 1)`
      )
      .run(
        'fie-regime-calib-v1.0',
        'Hybrid Regime & Signal Quality Classifier',
        'Weighted logistic feature scorer across EMA trend slope, ADX strength, RSI balance, MACD momentum, and MTF alignment.',
        'Platt Sigmoid Calibration',
        now
      );

    const strategies = [
      ['STRAT_TREND_PULLBACK', 'EMA 20/50 Trend Pullback'],
      ['STRAT_BREAKOUT_RETEST', 'Structure Breakout & Retest'],
      ['STRAT_MEAN_REVERSION_BB', 'Bollinger Volatility Reversion'],
    ];
    const insertStrat = this.db.prepare(
      `INSERT OR IGNORE INTO strategy_configs (strategy_id, name, enabled, auto_disabled_reason, updated_at)
       VALUES (?, ?, 1, NULL, ?)`
    );
    for (const [id, name] of strategies) {
      insertStrat.run(id, name, now);
    }
  }

  public getOperatorPasscodeHash(): { passcodeHash: string; operatorLabel: string } | null {
    const row = this.db
      .prepare(`SELECT passcode_hash, operator_label FROM operator_auth WHERE id = 1`)
      .get() as { passcode_hash: string; operator_label: string } | undefined;
    if (!row) return null;
    return { passcodeHash: row.passcode_hash, operatorLabel: row.operator_label };
  }

  public saveOperatorPasscodeHash(passcodeHash: string, operatorLabel = 'Primary Operator'): boolean {
    const existing = this.getOperatorPasscodeHash();
    if (existing) return false;
    this.db
      .prepare(
        `INSERT INTO operator_auth (id, passcode_hash, operator_label, created_at) VALUES (1, ?, ?, ?)`
      )
      .run(passcodeHash, operatorLabel, new Date().toISOString());
    return true;
  }

  public recordCandles(
    symbol: string,
    timeframe: string,
    candles: { time: string; open: number; high: number; low: number; close: number; volume?: number }[]
  ) {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO market_candles (symbol, timeframe, bar_time, open, high, low, close, volume, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const now = new Date().toISOString();
    const slice = candles.slice(-200);
    for (const c of slice) {
      stmt.run(symbol, timeframe, c.time, c.open, c.high, c.low, c.close, c.volume ?? 0, now);
    }
  }

  public recordIndicators(symbol: string, timeframe: string, snapshot: IndicatorSnapshot) {
    this.db
      .prepare(
        `INSERT INTO technical_indicators (symbol, timeframe, computed_at, payload_json)
         VALUES (?, ?, ?, ?)`
      )
      .run(symbol, timeframe, new Date().toISOString(), JSON.stringify(snapshot));
  }

  public recordMlPrediction(symbol: string, timeframe: string, pred: MlPrediction) {
    this.db
      .prepare(
        `INSERT INTO ml_predictions (symbol, timeframe, model_version, regime, raw_score, calibrated_probability, drivers_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        symbol,
        timeframe,
        pred.modelVersion,
        pred.regime,
        pred.rawScore,
        pred.calibratedProbability,
        JSON.stringify(pred.featureDrivers),
        new Date().toISOString()
      );
  }

  public saveBatch(batch: ApprovalBatch) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO opportunity_batches (id, environment, status, created_at, expires_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(
        batch.id,
        batch.environment,
        batch.status,
        batch.createdAt,
        batch.expiresAt,
        JSON.stringify(batch)
      );

    const oppStmt = this.db.prepare(
      `INSERT OR REPLACE INTO trading_signals (id, batch_id, environment, symbol, timeframe, direction, strategy_id, status, confidence, created_at, expires_at, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const opp of batch.opportunities) {
      oppStmt.run(
        opp.id,
        batch.id,
        batch.environment,
        opp.symbol,
        opp.timeframe,
        opp.direction,
        opp.strategyId,
        opp.status,
        opp.confidence,
        opp.createdAt,
        opp.expiresAt,
        JSON.stringify(opp)
      );
    }
  }

  public getBatches(environment?: TradingEnvironment, limit = 25): ApprovalBatch[] {
    const rows = (
      environment
        ? this.db
            .prepare(
              `SELECT payload_json FROM opportunity_batches WHERE environment = ? ORDER BY created_at DESC LIMIT ?`
            )
            .all(environment, limit)
        : this.db
            .prepare(`SELECT payload_json FROM opportunity_batches ORDER BY created_at DESC LIMIT ?`)
            .all(limit)
    ) as { payload_json: string }[];
    return rows.map((r) => JSON.parse(r.payload_json) as ApprovalBatch);
  }

  public saveApprovalRecord(
    batchId: string,
    environment: TradingEnvironment,
    approvedBy: string,
    channel: 'DASHBOARD' | 'TELEGRAM',
    selectedIds: string[],
    maxAuthorizedTrades: number,
    maxAggregateRiskPct: number,
    approvedAt: string,
    expiresAt: string
  ) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO approval_records
         (batch_id, environment, approved_by, channel, selected_ids_json, max_authorized_trades, max_aggregate_risk_pct, approved_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        batchId,
        environment,
        approvedBy,
        channel,
        JSON.stringify(selectedIds),
        maxAuthorizedTrades,
        maxAggregateRiskPct,
        approvedAt,
        expiresAt
      );
  }

  public hasExecutionForOpportunity(opportunityId: string): boolean {
    const row = this.db
      .prepare(`SELECT id FROM execution_records WHERE opportunity_id = ?`)
      .get(opportunityId) as { id: string } | undefined;
    return Boolean(row);
  }

  public saveExecutionRecord(rec: ExecutionRecord) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO execution_records
         (id, batch_id, opportunity_id, environment, symbol, direction, status, broker_order_id, broker_deal_id, created_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        rec.id,
        rec.batchId,
        rec.opportunityId,
        rec.environment,
        rec.symbol,
        rec.direction,
        rec.status,
        rec.brokerOrderId,
        rec.brokerDealId,
        rec.createdAt,
        JSON.stringify(rec)
      );
  }

  public getExecutions(limit = 50): ExecutionRecord[] {
    const rows = this.db
      .prepare(`SELECT payload_json FROM execution_records ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as { payload_json: string }[];
    return rows.map((r) => JSON.parse(r.payload_json) as ExecutionRecord);
  }

  public syncOpenPositions(environment: TradingEnvironment, livePositions: Position[]) {
    const openRows = this.db
      .prepare(`SELECT id, open_price, symbol, direction, lots FROM positions WHERE environment = ? AND status = 'OPEN'`)
      .all(environment) as {
      id: string;
      open_price: number;
      symbol: string;
      direction: string;
      lots: number;
    }[];

    const liveIds = new Set(livePositions.map((p) => p.id));
    const now = new Date().toISOString();

    const closeStmt = this.db.prepare(
      `UPDATE positions SET status = 'CLOSED', closed_at = ? WHERE id = ?`
    );
    for (const row of openRows) {
      if (!liveIds.has(row.id)) {
        closeStmt.run(now, row.id);
      }
    }

    const upsertStmt = this.db.prepare(
      `INSERT OR IGNORE INTO positions
       (id, environment, symbol, direction, lots, open_price, stop_loss, take_profit, status, strategy_id, opened_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?)`
    );
    for (const pos of livePositions) {
      upsertStmt.run(
        pos.id,
        environment,
        pos.symbol,
        pos.direction,
        pos.lots,
        pos.openPrice,
        pos.stopLoss,
        pos.takeProfit,
        pos.strategyId ?? null,
        pos.openedAt
      );
    }
  }

  public recordClosedPosition(
    id: string,
    environment: TradingEnvironment,
    symbol: string,
    direction: 'BUY' | 'SELL',
    lots: number,
    openPrice: number,
    closePrice: number,
    stopLoss: number,
    takeProfit: number,
    realizedPnl: number,
    strategyId?: string
  ) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO positions
         (id, environment, symbol, direction, lots, open_price, close_price, stop_loss, take_profit, realized_pnl, status, strategy_id, opened_at, closed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CLOSED', ?, ?, ?)`
      )
      .run(
        id,
        environment,
        symbol,
        direction,
        lots,
        openPrice,
        closePrice,
        stopLoss,
        takeProfit,
        realizedPnl,
        strategyId ?? null,
        now,
        now
      );
  }

  public recordAccountSnapshot(environment: TradingEnvironment, account: AccountSnapshot) {
    this.db
      .prepare(
        `INSERT INTO account_snapshots (environment, login, server, balance, equity, drawdown_pct, captured_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        environment,
        account.login,
        account.server,
        account.balance,
        account.equity,
        account.totalDrawdownPct,
        new Date().toISOString()
      );
  }

  public recordRiskEvent(environment: TradingEnvironment, symbol: string, eventType: string, message: string) {
    this.db
      .prepare(
        `INSERT INTO risk_events (environment, symbol, event_type, message, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(environment, symbol, eventType, message, new Date().toISOString());
  }

  public recordNotification(entry: NotificationLogEntry) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO notification_history (id, channel, event_type, title, message, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.id,
        entry.channel,
        entry.eventType,
        entry.title,
        entry.message,
        entry.status,
        entry.createdAt
      );
  }

  public getNotifications(limit = 50): NotificationLogEntry[] {
    return this.db
      .prepare(
        `SELECT id, channel, event_type AS eventType, title, message, status, created_at AS createdAt
         FROM notification_history ORDER BY created_at DESC LIMIT ?`
      )
      .all(limit) as unknown as NotificationLogEntry[];
  }

  public saveBacktest(report: BacktestReport) {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO backtesting_results (id, symbol, timeframe, strategy_id, mode, created_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        report.id,
        report.symbol,
        report.timeframe,
        report.strategyId,
        report.mode,
        report.createdAt,
        JSON.stringify(report)
      );
  }

  public getBacktests(limit = 20): BacktestReport[] {
    const rows = this.db
      .prepare(`SELECT payload_json FROM backtesting_results ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as { payload_json: string }[];
    return rows.map((r) => JSON.parse(r.payload_json) as BacktestReport);
  }

  public setStrategyEnabled(strategyId: string, enabled: boolean, reason: string | null) {
    this.db
      .prepare(
        `UPDATE strategy_configs SET enabled = ?, auto_disabled_reason = ?, updated_at = ? WHERE strategy_id = ?`
      )
      .run(enabled ? 1 : 0, reason, new Date().toISOString(), strategyId);
  }

  public getStrategyStats(): StrategyStats[] {
    const configs = this.db
      .prepare(`SELECT strategy_id, name, enabled, auto_disabled_reason FROM strategy_configs`)
      .all() as {
      strategy_id: string;
      name: string;
      enabled: number;
      auto_disabled_reason: string | null;
    }[];

    const closed = this.db
      .prepare(
        `SELECT strategy_id, realized_pnl FROM positions WHERE status = 'CLOSED' AND realized_pnl IS NOT NULL`
      )
      .all() as { strategy_id: string | null; realized_pnl: number }[];

    return configs.map((c) => {
      const trades = closed.filter((t) => t.strategy_id === c.strategy_id);
      const wins = trades.filter((t) => t.realized_pnl > 0);
      const losses = trades.filter((t) => t.realized_pnl <= 0);
      const grossWin = wins.reduce((s, t) => s + t.realized_pnl, 0);
      const grossLoss = Math.abs(losses.reduce((s, t) => s + t.realized_pnl, 0));
      const netPnl = Number(trades.reduce((s, t) => s + t.realized_pnl, 0).toFixed(2));
      const totalTrades = trades.length;
      const winRate = totalTrades > 0 ? Number(((wins.length / totalTrades) * 100).toFixed(1)) : 0;
      const profitFactor =
        grossLoss > 0 ? Number((grossWin / grossLoss).toFixed(2)) : grossWin > 0 ? 99 : 0;
      const expectancy = totalTrades > 0 ? Number((netPnl / totalTrades).toFixed(2)) : 0;

      return {
        strategyId: c.strategy_id,
        name: c.name,
        enabled: c.enabled === 1,
        totalTrades,
        winRate,
        profitFactor,
        expectancy,
        netPnl,
        maxDrawdownPct: 0,
        autoDisabledReason: c.auto_disabled_reason,
      };
    });
  }

  public addAudit(entry: AuditEntry) {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO audit_trail (id, timestamp, environment, category, symbol, message, outcome)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.id,
        entry.timestamp,
        entry.environment,
        entry.category,
        entry.symbol,
        entry.message,
        entry.outcome
      );
  }

  public getAuditLog(limit = 100): AuditEntry[] {
    return this.db
      .prepare(
        `SELECT id, timestamp, environment, category, symbol, message, outcome
         FROM audit_trail ORDER BY timestamp DESC LIMIT ?`
      )
      .all(limit) as unknown as AuditEntry[];
  }

  public async createBackup(): Promise<string> {
    if (this.dbPath === ':memory:') {
      throw new Error('Cannot backup an in-memory database');
    }
    const backupDir = path.join(path.dirname(this.dbPath), 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dest = path.join(backupDir, `fie-backup-${stamp}.db`);
    await backup(this.db, dest);
    return dest;
  }

  public close() {
    this.db.close();
  }
}
