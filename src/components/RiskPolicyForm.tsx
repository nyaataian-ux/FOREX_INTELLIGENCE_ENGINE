import React, { useState, useEffect } from 'react';
import type { EngineConfig, Timeframe } from '../types/engine.ts';

interface RiskPolicyFormProps {
  config: EngineConfig;
  authenticated: boolean;
  onSave: (patch: Record<string, unknown>) => Promise<void>;
  onSwitchEnv: (target: 'DEMO' | 'LIVE', confirmLiveAccount: boolean) => Promise<void>;
  saving: boolean;
}

const TIMEFRAMES: Timeframe[] = ['M5', 'M15', 'M30', 'H1', 'H4', 'D1'];

export const RiskPolicyForm: React.FC<RiskPolicyFormProps> = ({
  config,
  authenticated,
  onSave,
  onSwitchEnv,
  saving,
}) => {
  const activeProfile = config.environment === 'LIVE' ? config.liveProfile : config.demoProfile;

  const [symbolsText, setSymbolsText] = useState(config.symbols.join(', '));
  const [extraText, setExtraText] = useState(config.extraInstruments.join(', '));
  const [enableIndices, setEnableIndices] = useState(config.enableIndicesAndCommodities);
  const [symbolPrefix, setSymbolPrefix] = useState(config.symbolPrefix);
  const [symbolSuffix, setSymbolSuffix] = useState(config.symbolSuffix);
  const [defaultTimeframe, setDefaultTimeframe] = useState<Timeframe>(config.defaultTimeframe);
  const [candleCount, setCandleCount] = useState(String(config.candleCount));
  const [mlThreshold, setMlThreshold] = useState(String(config.mlConfidenceThreshold));
  const [minRiskReward, setMinRiskReward] = useState(String(config.minRiskReward));
  const [batchExpiryMinutes, setBatchExpiryMinutes] = useState(String(config.batchExpiryMinutes));
  const [sessionStartUtc, setSessionStartUtc] = useState(String(config.sessionStartUtc));
  const [sessionEndUtc, setSessionEndUtc] = useState(String(config.sessionEndUtc));
  const [autoScanEnabled, setAutoScanEnabled] = useState(config.autoScanEnabled);
  const [scanIntervalSeconds, setScanIntervalSeconds] = useState(String(config.scanIntervalSeconds));

  const [riskPerTradePct, setRiskPerTradePct] = useState(String(activeProfile.riskPerTradePct));
  const [maxDailyLossPct, setMaxDailyLossPct] = useState(String(activeProfile.maxDailyLossPct));
  const [maxTotalDrawdownPct, setMaxTotalDrawdownPct] = useState(String(activeProfile.maxTotalDrawdownPct));
  const [maxOpenPositions, setMaxOpenPositions] = useState(String(activeProfile.maxOpenPositions));
  const [maxCorrelatedExposure, setMaxCorrelatedExposure] = useState(
    String(activeProfile.maxCorrelatedExposure)
  );
  const [maxBatchRiskPct, setMaxBatchRiskPct] = useState(String(activeProfile.maxBatchRiskPct));
  const [maxSpreadPips, setMaxSpreadPips] = useState(String(activeProfile.maxSpreadPips));

  const [confirmLiveAccount, setConfirmLiveAccount] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    const p = config.environment === 'LIVE' ? config.liveProfile : config.demoProfile;
    setSymbolsText(config.symbols.join(', '));
    setExtraText(config.extraInstruments.join(', '));
    setEnableIndices(config.enableIndicesAndCommodities);
    setSymbolPrefix(config.symbolPrefix);
    setSymbolSuffix(config.symbolSuffix);
    setDefaultTimeframe(config.defaultTimeframe);
    setCandleCount(String(config.candleCount));
    setMlThreshold(String(config.mlConfidenceThreshold));
    setMinRiskReward(String(config.minRiskReward));
    setBatchExpiryMinutes(String(config.batchExpiryMinutes));
    setSessionStartUtc(String(config.sessionStartUtc));
    setSessionEndUtc(String(config.sessionEndUtc));
    setAutoScanEnabled(config.autoScanEnabled);
    setScanIntervalSeconds(String(config.scanIntervalSeconds));
    setRiskPerTradePct(String(p.riskPerTradePct));
    setMaxDailyLossPct(String(p.maxDailyLossPct));
    setMaxTotalDrawdownPct(String(p.maxTotalDrawdownPct));
    setMaxOpenPositions(String(p.maxOpenPositions));
    setMaxCorrelatedExposure(String(p.maxCorrelatedExposure));
    setMaxBatchRiskPct(String(p.maxBatchRiskPct));
    setMaxSpreadPips(String(p.maxSpreadPips));
  }, [config]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsedSymbols = symbolsText
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);
    const parsedExtras = extraText
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    await onSave({
      symbols: parsedSymbols.length > 0 ? parsedSymbols : config.symbols,
      extraInstruments: parsedExtras,
      enableIndicesAndCommodities: enableIndices,
      symbolPrefix,
      symbolSuffix,
      defaultTimeframe,
      candleCount: Number(candleCount) || 1500,
      mlConfidenceThreshold: Number(mlThreshold) || 60,
      minRiskReward: Number(minRiskReward) || 1.5,
      batchExpiryMinutes: Number(batchExpiryMinutes) || 45,
      sessionStartUtc: Number(sessionStartUtc),
      sessionEndUtc: Number(sessionEndUtc),
      autoScanEnabled,
      scanIntervalSeconds: Number(scanIntervalSeconds) || 60,
      profilePatch: {
        riskPerTradePct: Number(riskPerTradePct) || activeProfile.riskPerTradePct,
        maxDailyLossPct: Number(maxDailyLossPct) || activeProfile.maxDailyLossPct,
        maxTotalDrawdownPct: Number(maxTotalDrawdownPct) || activeProfile.maxTotalDrawdownPct,
        maxOpenPositions: Number(maxOpenPositions) || activeProfile.maxOpenPositions,
        maxCorrelatedExposure: Number(maxCorrelatedExposure) || activeProfile.maxCorrelatedExposure,
        maxBatchRiskPct: Number(maxBatchRiskPct) || activeProfile.maxBatchRiskPct,
        maxSpreadPips: Number(maxSpreadPips) || activeProfile.maxSpreadPips,
      },
    });
    setSavedNotice(true);
    setTimeout(() => setSavedNotice(false), 3000);
  };

  return (
    <div className="space-y-6">
      {/* Environment Separation Control */}
      <div className="bg-white border border-slate-200 rounded-lg p-6">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Trading Environment Controls (DEMO / LIVE Isolation)
            </h2>
            <p className="text-sm text-slate-500 mt-0.5">
              DEMO is default. LIVE trading remains locked unless explicitly activated on a verified REAL MT5 account.
            </p>
          </div>
          <span
            className={`text-xs font-semibold px-3 py-1.5 rounded-md border ${
              config.environment === 'LIVE'
                ? 'bg-red-50 border-red-300 text-red-800'
                : 'bg-sky-50 border-sky-300 text-sky-900'
            }`}
          >
            Active Environment: {config.environment}
          </span>
        </div>

        <div className="pt-5 flex flex-wrap items-center justify-between gap-4">
          <label className="flex items-center gap-2.5 text-sm text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={confirmLiveAccount}
              onChange={(e) => setConfirmLiveAccount(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-red-600 focus:ring-red-600"
            />
            <span>
              I confirm the connected MT5 account is my intended REAL account and LIVE risk limits are set.
            </span>
          </label>

          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={!authenticated || config.environment === 'DEMO' || saving}
              onClick={() => onSwitchEnv('DEMO', false)}
              className="px-4 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
            >
              Switch to DEMO
            </button>
            <button
              type="button"
              disabled={!authenticated || !confirmLiveAccount || config.environment === 'LIVE' || saving}
              onClick={() => onSwitchEnv('LIVE', confirmLiveAccount)}
              className="px-4 py-2 text-xs font-medium text-white bg-red-700 rounded-md hover:bg-red-800 disabled:opacity-40 cursor-pointer"
            >
              Activate LIVE Mode
            </button>
          </div>
        </div>
      </div>

      {/* Risk Limits & Market Config Form */}
      <form onSubmit={handleSubmit} className="space-y-6">
        <div className="bg-white border border-slate-200 rounded-lg p-6">
          <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                {config.environment} Risk Guardrails
              </h2>
              <p className="text-sm text-slate-500 mt-0.5">
                Independent pre-trade limits enforced before batch execution. Approval never overrides these caps.
              </p>
            </div>
            <div className="text-xs text-slate-500 font-mono">
              MT5 credentials read from server env
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-5 pt-5">
            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Risk Per Trade (%)
              </span>
              <input
                type="number"
                step="0.05"
                min="0.1"
                max="5"
                value={riskPerTradePct}
                onChange={(e) => setRiskPerTradePct(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md"
              />
            </label>

            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Max Batch Risk (%)
              </span>
              <input
                type="number"
                step="0.1"
                min="0.2"
                max="10"
                value={maxBatchRiskPct}
                onChange={(e) => setMaxBatchRiskPct(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md"
              />
            </label>

            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Max Daily Loss (%)
              </span>
              <input
                type="number"
                step="0.1"
                min="0.5"
                max="20"
                value={maxDailyLossPct}
                onChange={(e) => setMaxDailyLossPct(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md"
              />
            </label>

            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Max Total Drawdown (%)
              </span>
              <input
                type="number"
                step="0.5"
                min="1"
                max="35"
                value={maxTotalDrawdownPct}
                onChange={(e) => setMaxTotalDrawdownPct(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md"
              />
            </label>

            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Max Open Positions
              </span>
              <input
                type="number"
                min="1"
                max="20"
                value={maxOpenPositions}
                onChange={(e) => setMaxOpenPositions(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md"
              />
            </label>

            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Max Correlated Exposure
              </span>
              <input
                type="number"
                min="1"
                max="10"
                value={maxCorrelatedExposure}
                onChange={(e) => setMaxCorrelatedExposure(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md"
              />
            </label>

            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Max Spread (Pips)
              </span>
              <input
                type="number"
                step="0.1"
                min="0.2"
                max="10"
                value={maxSpreadPips}
                onChange={(e) => setMaxSpreadPips(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md"
              />
            </label>

            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Min R:R Ratio
              </span>
              <input
                type="number"
                step="0.1"
                min="1.0"
                max="5.0"
                value={minRiskReward}
                onChange={(e) => setMinRiskReward(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md"
              />
            </label>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-lg p-6">
          <div className="pb-4 border-b border-slate-200">
            <h2 className="text-base font-semibold text-slate-900">
              Scanning, Broker Symbols &amp; ML Thresholds
            </h2>
            <p className="text-sm text-slate-500 mt-0.5">
              Watchlist normalization, candle history depth (1,500 baseline), and session hours.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-5 pt-5">
            <label className="block md:col-span-2">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Watchlist Forex Pairs
              </span>
              <input
                type="text"
                value={symbolsText}
                onChange={(e) => setSymbolsText(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md"
              />
            </label>

            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Symbol Prefix
              </span>
              <input
                type="text"
                value={symbolPrefix}
                onChange={(e) => setSymbolPrefix(e.target.value)}
                placeholder="e.g. m."
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md"
              />
            </label>

            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Symbol Suffix (FIE_SYMBOL_SUFFIX)
              </span>
              <input
                type="text"
                value={symbolSuffix}
                onChange={(e) => setSymbolSuffix(e.target.value)}
                placeholder="e.g. . or .pro"
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md"
              />
            </label>

            <label className="block md:col-span-2">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Extra Configured Instruments (Indices / Commodities)
              </span>
              <input
                type="text"
                value={extraText}
                onChange={(e) => setExtraText(e.target.value)}
                placeholder="e.g. XAUUSD, US30"
                className="w-full px-3 py-2 text-sm font-mono bg-white border border-slate-300 rounded-md"
              />
            </label>

            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Primary Timeframe
              </span>
              <select
                value={defaultTimeframe}
                onChange={(e) => setDefaultTimeframe(e.target.value as Timeframe)}
                className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-md"
              >
                {TIMEFRAMES.map((tf) => (
                  <option key={tf} value={tf}>
                    {tf}
                  </option>
                ))}
              </select>
            </label>

            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Historical Candles
              </span>
              <input
                type="number"
                min="100"
                max="3000"
                value={candleCount}
                onChange={(e) => setCandleCount(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md"
              />
            </label>

            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                ML Confidence Threshold (%)
              </span>
              <input
                type="number"
                min="50"
                max="95"
                value={mlThreshold}
                onChange={(e) => setMlThreshold(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md"
              />
            </label>

            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Batch Expiry (Minutes)
              </span>
              <input
                type="number"
                min="5"
                max="240"
                value={batchExpiryMinutes}
                onChange={(e) => setBatchExpiryMinutes(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md"
              />
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="block text-xs font-medium text-slate-700 mb-1.5">Start UTC</span>
                <input
                  type="number"
                  min="0"
                  max="23"
                  value={sessionStartUtc}
                  onChange={(e) => setSessionStartUtc(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md"
                />
              </label>
              <label className="block">
                <span className="block text-xs font-medium text-slate-700 mb-1.5">End UTC</span>
                <input
                  type="number"
                  min="0"
                  max="23"
                  value={sessionEndUtc}
                  onChange={(e) => setSessionEndUtc(e.target.value)}
                  className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md"
                />
              </label>
            </div>

            <label className="block">
              <span className="block text-xs font-medium text-slate-700 mb-1.5">
                Auto-Scan Interval (s)
              </span>
              <input
                type="number"
                min="15"
                max="900"
                value={scanIntervalSeconds}
                onChange={(e) => setScanIntervalSeconds(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums bg-white border border-slate-300 rounded-md"
              />
            </label>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-5 mt-5 border-t border-slate-200">
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={enableIndices}
                onChange={(e) => setEnableIndices(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-slate-300"
              />
              <span>
                <span className="block text-sm font-medium text-slate-900">
                  Enable Broker Indices &amp; Commodities
                </span>
                <span className="block text-xs text-slate-500">
                  Allows validated indices/commodities from Extra Instruments to enter batches.
                </span>
              </span>
            </label>

            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={autoScanEnabled}
                onChange={(e) => setAutoScanEnabled(e.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-slate-300"
              />
              <span>
                <span className="block text-sm font-medium text-slate-900">
                  Continuous Autonomous Scanning
                </span>
                <span className="block text-xs text-slate-500">
                  Periodically scans MT5 and assembles new approval batches (never trades without approval).
                </span>
              </span>
            </label>
          </div>

          <div className="flex items-center justify-between gap-4 pt-5 mt-5 border-t border-slate-200">
            <span className="text-xs text-slate-500">
              {!authenticated
                ? 'Authenticate operator session in the Batch Approval Centre to save changes.'
                : savedNotice
                ? 'Policy saved and active.'
                : `Confirmation TF: ${config.confirmationTimeframe} · Stale limit: ${config.staleDataSeconds}s`}
            </span>
            <button
              type="submit"
              disabled={!authenticated || saving}
              className="px-4 py-2 text-sm font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-40 cursor-pointer whitespace-nowrap shrink-0"
            >
              {saving ? 'Saving...' : 'Save Policy'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
