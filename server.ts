import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OperatorAuth } from './server/auth.ts';
import { getConfirmationTimeframe, VALID_TIMEFRAMES } from './server/config.ts';
import { ForexIntelligenceEngine } from './server/engine.ts';
import type { Timeframe } from './src/types/engine.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getArgValue(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  return undefined;
}

const PORT = Number(getArgValue('--port') || process.env.PORT || 3000);
const HOST = getArgValue('--host') || process.env.HOST || '0.0.0.0';

const engine = new ForexIntelligenceEngine({ baseDir: __dirname });
const auth = new OperatorAuth(engine.db);

const app = express();
app.use(express.json({ limit: '2mb' }));

function requireOperator(
  req: express.Request,
  res: express.Response,
  next: express.NextFunction
) {
  const claims = auth.extractBearer(req);
  if (!claims) {
    return res.status(401).json({
      error: auth.isSetupRequired()
        ? 'First-run operator passcode setup required before authorizing actions'
        : 'Operator authentication required',
    });
  }
  res.locals.operator = claims.sub;
  next();
}

app.get('/api/health', (_req, res) => {
  res.json({
    status: 'ok',
    provider: engine.getAdapter()?.provider ?? 'unconfigured',
    configured: Boolean(engine.getAdapter()),
    environment: engine.config.environment,
    killSwitchActive: engine.config.killSwitchActive,
    timestamp: new Date().toISOString(),
  });
});

// Authentication & First-Run Setup
app.post('/api/auth/setup', (req, res) => {
  try {
    const passcode = String(req.body?.passcode ?? '');
    const label = String(req.body?.operatorLabel ?? 'Primary Operator');
    const token = auth.claimFirstRunPasscode(passcode, label);
    engine.logAudit({
      category: 'SECURITY',
      symbol: 'AUTH',
      message: `Operator passcode claimed for ${label}`,
      outcome: 'ACCEPTED',
    });
    res.json({ token, operatorLabel: label });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Setup failed' });
  }
});

app.post('/api/auth/login', (req, res) => {
  const passcode = String(req.body?.passcode ?? '');
  const token = auth.verifyAndIssueToken(passcode);
  if (!token) {
    engine.logAudit({
      category: 'SECURITY',
      symbol: 'AUTH',
      message: 'Failed operator login attempt',
      outcome: 'REJECTED',
    });
    return res.status(401).json({ error: 'Invalid operator passcode' });
  }
  const claims = auth.verifyToken(token);
  res.json({ token, operatorLabel: claims?.sub ?? 'Operator' });
});

// Engine State & Live Terminal Sync
app.get('/api/engine/state', async (req, res) => {
  await engine.syncTerminalState(req.query.refresh === 'true');
  res.json(engine.getStateResponse(auth.getAuthStatus(req)));
});

// Market Scan & Batch Generation
app.post('/api/engine/scan', async (req, res) => {
  const tf = VALID_TIMEFRAMES.includes(req.body?.timeframe)
    ? (req.body.timeframe as Timeframe)
    : engine.config.defaultTimeframe;

  const result = await engine.scanAndBuildBatch(tf);
  const state = engine.getStateResponse(auth.getAuthStatus(req));

  if (!result.connected && result.error) {
    return res.status(503).json({ error: result.error, state });
  }
  if (result.error) {
    return res.status(409).json({ error: result.error, state });
  }
  res.json(state);
});

// Batch Approval Workflow (Authenticated)
app.post('/api/batches/:id/approve', requireOperator, async (req, res) => {
  try {
    const result = await engine.approveAndExecuteBatch({
      batchId: String(req.params.id),
      selectedOpportunityIds: Array.isArray(req.body?.selectedOpportunityIds)
        ? req.body.selectedOpportunityIds.map(String)
        : undefined,
      maxAuthorizedTrades:
        typeof req.body?.maxAuthorizedTrades === 'number'
          ? req.body.maxAuthorizedTrades
          : undefined,
      maxAggregateRiskPct:
        typeof req.body?.maxAggregateRiskPct === 'number'
          ? req.body.maxAggregateRiskPct
          : undefined,
      approvedBy: String(res.locals.operator),
      channel: 'DASHBOARD',
    });
    res.json({
      result,
      state: engine.getStateResponse(auth.getAuthStatus(req)),
    });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Batch approval failed',
      state: engine.getStateResponse(auth.getAuthStatus(req)),
    });
  }
});

app.post('/api/batches/:id/reject', requireOperator, (req, res) => {
  try {
    engine.rejectBatch(String(req.params.id), String(res.locals.operator));
    res.json(engine.getStateResponse(auth.getAuthStatus(req)));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Reject failed' });
  }
});

app.post('/api/batches/:id/remove-opportunity', requireOperator, (req, res) => {
  try {
    const oppId = String(req.body?.opportunityId ?? '');
    engine.removeOpportunityFromBatch(String(req.params.id), oppId);
    res.json(engine.getStateResponse(auth.getAuthStatus(req)));
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Remove failed' });
  }
});

// Authenticated Telegram Webhook for Remote Batch Approval
app.post('/api/telegram/webhook', async (req, res) => {
  const expectedSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim() ?? '';
  const providedSecret = String(req.headers['x-telegram-bot-api-secret-token'] ?? '');
  const expectedBuf = Buffer.from(expectedSecret, 'utf8');
  const providedBuf = Buffer.from(providedSecret, 'utf8');
  if (
    !expectedSecret ||
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    engine.logAudit({
      category: 'SECURITY',
      symbol: 'TELEGRAM',
      message: 'Rejected unauthenticated Telegram webhook request',
      outcome: 'REJECTED',
    });
    return res.status(401).json({ error: 'Invalid Telegram webhook secret' });
  }

  const action = String(req.body?.action ?? '');
  const batchId = String(req.body?.batchId ?? '');
  const chatId = String(req.body?.chatId ?? '');
  if (process.env.TELEGRAM_CHAT_ID?.trim() && chatId !== process.env.TELEGRAM_CHAT_ID.trim()) {
    return res.status(403).json({ error: 'Unauthorized Telegram chat ID' });
  }

  try {
    if (action === 'APPROVE' && batchId) {
      const result = await engine.approveAndExecuteBatch({
        batchId,
        approvedBy: `Telegram:${chatId}`,
        channel: 'TELEGRAM',
      });
      return res.json({ ok: true, result });
    }
    if (action === 'REJECT' && batchId) {
      const batch = engine.rejectBatch(batchId, `Telegram:${chatId}`);
      return res.json({ ok: true, batch });
    }
    return res.status(400).json({ error: 'Unsupported Telegram action' });
  } catch (err) {
    return res.status(400).json({ error: err instanceof Error ? err.message : 'Action failed' });
  }
});

// Position Management (Authenticated)
app.post('/api/engine/positions/:id/close', requireOperator, async (req, res) => {
  try {
    await engine.closePosition(String(req.params.id), String(res.locals.operator));
    res.json(engine.getStateResponse(auth.getAuthStatus(req)));
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Close position failed',
      state: engine.getStateResponse(auth.getAuthStatus(req)),
    });
  }
});

app.post('/api/engine/positions/:id/modify', requireOperator, async (req, res) => {
  try {
    await engine.modifyPositionProtection({
      positionId: String(req.params.id),
      stopLoss: Number(req.body?.stopLoss ?? 0),
      takeProfit: Number(req.body?.takeProfit ?? 0),
      operator: String(res.locals.operator),
    });
    res.json(engine.getStateResponse(auth.getAuthStatus(req)));
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Modify position failed',
      state: engine.getStateResponse(auth.getAuthStatus(req)),
    });
  }
});

// Kill Switch & Environment Controls (Authenticated)
app.post('/api/engine/kill-switch', requireOperator, (req, res) => {
  const active = Boolean(req.body?.active);
  engine.activateKillSwitch(active, String(res.locals.operator));
  res.json(engine.getStateResponse(auth.getAuthStatus(req)));
});

app.post('/api/engine/environment', requireOperator, async (req, res) => {
  try {
    const target = req.body?.target === 'LIVE' ? 'LIVE' : 'DEMO';
    await engine.switchEnvironment({
      target,
      confirmLiveAccount: Boolean(req.body?.confirmLiveAccount),
      operator: String(res.locals.operator),
    });
    res.json(engine.getStateResponse(auth.getAuthStatus(req)));
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Environment switch blocked',
      state: engine.getStateResponse(auth.getAuthStatus(req)),
    });
  }
});

// Configuration & Risk Profiles (Authenticated)
app.patch('/api/engine/config', requireOperator, async (req, res) => {
  const body = req.body ?? {};
  const c = engine.config;

  if (Array.isArray(body.symbols) && body.symbols.length > 0) {
    c.symbols = body.symbols
      .map((s: unknown) => String(s).trim().toUpperCase())
      .filter(Boolean)
      .slice(0, 12);
  }
  if (Array.isArray(body.extraInstruments)) {
    c.extraInstruments = body.extraInstruments
      .map((s: unknown) => String(s).trim().toUpperCase())
      .filter(Boolean)
      .slice(0, 10);
  }
  if (typeof body.enableIndicesAndCommodities === 'boolean') {
    c.enableIndicesAndCommodities = body.enableIndicesAndCommodities;
  }
  if (typeof body.symbolPrefix === 'string') c.symbolPrefix = body.symbolPrefix.trim();
  if (typeof body.symbolSuffix === 'string') c.symbolSuffix = body.symbolSuffix.trim();
  if (VALID_TIMEFRAMES.includes(body.defaultTimeframe)) {
    c.defaultTimeframe = body.defaultTimeframe;
    c.confirmationTimeframe = getConfirmationTimeframe(body.defaultTimeframe);
  }
  if (typeof body.candleCount === 'number' && body.candleCount >= 100 && body.candleCount <= 3000) {
    c.candleCount = Math.round(body.candleCount);
  }
  if (
    typeof body.mlConfidenceThreshold === 'number' &&
    body.mlConfidenceThreshold >= 50 &&
    body.mlConfidenceThreshold <= 95
  ) {
    c.mlConfidenceThreshold = Math.round(body.mlConfidenceThreshold);
  }
  if (typeof body.minRiskReward === 'number' && body.minRiskReward >= 1.0 && body.minRiskReward <= 5.0) {
    c.minRiskReward = Number(body.minRiskReward.toFixed(2));
  }
  if (typeof body.batchExpiryMinutes === 'number' && body.batchExpiryMinutes >= 5 && body.batchExpiryMinutes <= 240) {
    c.batchExpiryMinutes = Math.round(body.batchExpiryMinutes);
  }
  if (typeof body.sessionStartUtc === 'number' && body.sessionStartUtc >= 0 && body.sessionStartUtc <= 23) {
    c.sessionStartUtc = Math.round(body.sessionStartUtc);
  }
  if (typeof body.sessionEndUtc === 'number' && body.sessionEndUtc >= 0 && body.sessionEndUtc <= 23) {
    c.sessionEndUtc = Math.round(body.sessionEndUtc);
  }
  if (typeof body.autoScanEnabled === 'boolean' && !c.killSwitchActive) {
    c.autoScanEnabled = body.autoScanEnabled;
  }
  if (typeof body.scanIntervalSeconds === 'number' && body.scanIntervalSeconds >= 15 && body.scanIntervalSeconds <= 900) {
    c.scanIntervalSeconds = Math.round(body.scanIntervalSeconds);
  }

  // Update active profile limits safely (never auto-switch DEMO -> LIVE here)
  const targetProfile = c.environment === 'LIVE' ? c.liveProfile : c.demoProfile;
  const p = body.profilePatch ?? body;
  if (typeof p.riskPerTradePct === 'number' && p.riskPerTradePct > 0 && p.riskPerTradePct <= 5) {
    targetProfile.riskPerTradePct = Number(p.riskPerTradePct.toFixed(2));
  }
  if (typeof p.maxDailyLossPct === 'number' && p.maxDailyLossPct > 0 && p.maxDailyLossPct <= 20) {
    targetProfile.maxDailyLossPct = Number(p.maxDailyLossPct.toFixed(2));
  }
  if (typeof p.maxTotalDrawdownPct === 'number' && p.maxTotalDrawdownPct > 0 && p.maxTotalDrawdownPct <= 35) {
    targetProfile.maxTotalDrawdownPct = Number(p.maxTotalDrawdownPct.toFixed(2));
  }
  if (typeof p.maxOpenPositions === 'number' && p.maxOpenPositions >= 1 && p.maxOpenPositions <= 20) {
    targetProfile.maxOpenPositions = Math.round(p.maxOpenPositions);
  }
  if (typeof p.maxCorrelatedExposure === 'number' && p.maxCorrelatedExposure >= 1 && p.maxCorrelatedExposure <= 10) {
    targetProfile.maxCorrelatedExposure = Math.round(p.maxCorrelatedExposure);
  }
  if (typeof p.maxBatchRiskPct === 'number' && p.maxBatchRiskPct > 0 && p.maxBatchRiskPct <= 10) {
    targetProfile.maxBatchRiskPct = Number(p.maxBatchRiskPct.toFixed(2));
  }
  if (typeof p.maxSpreadPips === 'number' && p.maxSpreadPips >= 0.2 && p.maxSpreadPips <= 10) {
    targetProfile.maxSpreadPips = Number(p.maxSpreadPips.toFixed(1));
  }

  engine.logAudit({
    category: 'CONFIG',
    symbol: c.environment,
    message: `Updated ${c.environment} policy by ${String(res.locals.operator)}`,
    outcome: 'UPDATED',
  });

  await engine.syncTerminalState(true);
  res.json(engine.getStateResponse(auth.getAuthStatus(req)));
});

// Strategy Toggle & Backtesting
app.post('/api/strategies/:id/toggle', requireOperator, (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  const strategyId = String(req.params.id);
  engine.db.setStrategyEnabled(
    strategyId,
    enabled,
    enabled ? null : `Manually disabled by ${String(res.locals.operator)}`
  );
  engine.logAudit({
    category: 'CONFIG',
    symbol: strategyId,
    message: `Strategy ${strategyId} ${enabled ? 'enabled' : 'disabled'}`,
    outcome: 'UPDATED',
  });
  res.json(engine.getStateResponse(auth.getAuthStatus(req)));
});

app.post('/api/backtest/run', async (req, res) => {
  try {
    const symbol = String(req.body?.symbol || engine.config.symbols[0] || 'EURUSD')
      .trim()
      .toUpperCase();
    const timeframe = VALID_TIMEFRAMES.includes(req.body?.timeframe)
      ? (req.body.timeframe as Timeframe)
      : engine.config.defaultTimeframe;
    const strategyId = String(req.body?.strategyId || 'STRAT_TREND_PULLBACK');
    const mode = ['HISTORICAL', 'OUT_OF_SAMPLE', 'WALK_FORWARD'].includes(req.body?.mode)
      ? req.body.mode
      : 'WALK_FORWARD';

    const report = await engine.runBacktest({ symbol, timeframe, strategyId, mode });
    res.json({ report, state: engine.getStateResponse(auth.getAuthStatus(req)) });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'Backtest failed',
      state: engine.getStateResponse(auth.getAuthStatus(req)),
    });
  }
});

// Notifications & Database Backup
app.patch('/api/notifications/settings', requireOperator, (req, res) => {
  engine.notifications.updateSettings(req.body ?? {});
  engine.logAudit({
    category: 'CONFIG',
    symbol: 'NOTIFICATIONS',
    message: `Updated notification channels by ${String(res.locals.operator)}`,
    outcome: 'UPDATED',
  });
  res.json(engine.getStateResponse(auth.getAuthStatus(req)));
});

app.post('/api/notifications/test', requireOperator, async (req, res) => {
  const entries = await engine.notifications.dispatchAll({
    eventType: 'SYSTEM_TEST',
    dedupeKey: `test-${Date.now()}`,
    title: `FIE Diagnostic Alert (${engine.config.environment})`,
    message: `Test alert triggered by ${String(res.locals.operator)} at ${new Date().toISOString()}.`,
  });
  res.json({ entries, state: engine.getStateResponse(auth.getAuthStatus(req)) });
});

app.post('/api/database/backup', requireOperator, async (req, res) => {
  try {
    const backupPath = await engine.db.createBackup();
    engine.logAudit({
      category: 'CONFIG',
      symbol: 'SQLITE',
      message: `Created database backup: ${path.basename(backupPath)}`,
      outcome: 'ACCEPTED',
    });
    res.json({
      backupFile: path.basename(backupPath),
      state: engine.getStateResponse(auth.getAuthStatus(req)),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Backup failed' });
  }
});

// Autonomous Continuous Scanner Loop (runs only when autoScanEnabled & MT5 connected)
let lastAutoScanMs = 0;
const scanLoop = setInterval(() => {
  if (!engine.config.autoScanEnabled || engine.config.killSwitchActive) return;
  const intervalMs = engine.config.scanIntervalSeconds * 1000;
  if (Date.now() - lastAutoScanMs < intervalMs) return;
  lastAutoScanMs = Date.now();
  void engine.scanAndBuildBatch().catch(() => {});
}, 5000);
scanLoop.unref();

async function startServer() {
  const distPath = path.resolve(__dirname, 'dist');
  const hasDist = fs.existsSync(path.join(distPath, 'index.html'));
  const useProdStatic = process.env.NODE_ENV === 'production' && hasDist;

  let viteInstance: { close: () => Promise<void>; middlewares: express.RequestHandler } | null = null;

  if (!useProdStatic) {
    const { createServer: createViteServer } = await import('vite');
    const vitePromise = createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    }).then((v) => {
      viteInstance = v;
      return v;
    });

    app.use(async (req, res, next) => {
      try {
        const vite = await vitePromise;
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });
  } else {
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const server = app.listen(PORT, HOST, () => {
    console.log(`Forex Intelligence Engine listening on http://${HOST}:${PORT}`);
  });

  const shutdown = () => {
    clearInterval(scanLoop);
    server.close(async () => {
      if (viteInstance) {
        await viteInstance.close().catch(() => {});
      }
      engine.db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
