import React, { useState } from 'react';
import type { BacktestReport, EngineConfig, StrategyStats, Timeframe } from '../types/engine.ts';

interface AnalyticsAndBacktestProps {
  strategies: StrategyStats[];
  backtests: BacktestReport[];
  config: EngineConfig;
  authenticated: boolean;
  connected: boolean;
  busyAction: string | null;
  onToggleStrategy: (strategyId: string, enabled: boolean) => Promise<void>;
  onRunBacktest: (params: {
    symbol: string;
    timeframe: Timeframe;
    strategyId: string;
    mode: 'HISTORICAL' | 'OUT_OF_SAMPLE' | 'WALK_FORWARD';
  }) => Promise<void>;
}

const TIMEFRAMES: Timeframe[] = ['M15', 'M30', 'H1', 'H4', 'D1'];

export const AnalyticsAndBacktest: React.FC<AnalyticsAndBacktestProps> = ({
  strategies,
  backtests,
  config,
  authenticated,
  connected,
  busyAction,
  onToggleStrategy,
  onRunBacktest,
}) => {
  const [symbol, setSymbol] = useState(config.symbols[0] || 'EURUSD');
  const [timeframe, setTimeframe] = useState<Timeframe>(config.defaultTimeframe);
  const [strategyId, setStrategyId] = useState(
    strategies[0]?.strategyId || 'STRAT_TREND_PULLBACK'
  );
  const [mode, setMode] = useState<'HISTORICAL' | 'OUT_OF_SAMPLE' | 'WALK_FORWARD'>(
    'WALK_FORWARD'
  );

  return (
    <div className="space-y-6">
      {/* Strategy Health & Auto-Disable Table */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Strategy Performance &amp; Health Monitor
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Tracks realized forward-test metrics per strategy and auto-disables underperforming modules.
            </p>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-sm">
            <thead>
              <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                <th className="py-2.5 px-4">Strategy</th>
                <th className="py-2.5 px-3 text-right">Closed Trades</th>
                <th className="py-2.5 px-3 text-right">Win Rate</th>
                <th className="py-2.5 px-3 text-right">Profit Factor</th>
                <th className="py-2.5 px-3 text-right">Expectancy</th>
                <th className="py-2.5 px-3 text-right">Net P&amp;L</th>
                <th className="py-2.5 px-4 text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {strategies.map((s) => (
                <tr key={s.strategyId} className="hover:bg-slate-50">
                  <td className="py-3 px-4">
                    <div className="font-medium text-slate-900">{s.name}</div>
                    <div className="font-mono text-slate-500">{s.strategyId}</div>
                    {s.autoDisabledReason && (
                      <div className="text-red-700 mt-0.5">{s.autoDisabledReason}</div>
                    )}
                  </td>
                  <td className="py-3 px-3 text-right font-mono tabular-nums">{s.totalTrades}</td>
                  <td className="py-3 px-3 text-right font-mono tabular-nums">{s.winRate}%</td>
                  <td className="py-3 px-3 text-right font-mono tabular-nums">{s.profitFactor}</td>
                  <td className="py-3 px-3 text-right font-mono tabular-nums">
                    ${s.expectancy.toFixed(2)}
                  </td>
                  <td
                    className={`py-3 px-3 text-right font-mono tabular-nums font-medium ${
                      s.netPnl >= 0 ? 'text-emerald-700' : 'text-red-700'
                    }`}
                  >
                    {s.netPnl >= 0 ? '+' : ''}${s.netPnl.toFixed(2)}
                  </td>
                  <td className="py-3 px-4 text-right">
                    <button
                      type="button"
                      disabled={!authenticated}
                      onClick={() => onToggleStrategy(s.strategyId, !s.enabled)}
                      className={`px-3 py-1 rounded-md border text-xs font-medium cursor-pointer disabled:opacity-40 ${
                        s.enabled
                          ? 'bg-emerald-50 border-emerald-200 text-emerald-800 hover:bg-emerald-100'
                          : 'bg-slate-100 border-slate-300 text-slate-700 hover:bg-slate-200'
                      }`}
                    >
                      {s.enabled ? 'Enabled' : 'Disabled'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Walk-Forward & Out-of-Sample Backtest Runner */}
      <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
        <div className="pb-3 border-b border-slate-200">
          <h2 className="text-base font-semibold text-slate-900">
            Walk-Forward &amp; Out-of-Sample Strategy Validation
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Executes strictly chronological bar-by-bar validation on real MT5 historical candles with modelled spread, slippage, and commission (no look-ahead bias).
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-5 gap-4 items-end">
          <label className="block">
            <span className="block text-xs font-medium text-slate-700 mb-1.5">Instrument</span>
            <select
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md"
            >
              {config.symbols.map((sym) => (
                <option key={sym} value={`${sym}${config.symbolSuffix}`}>
                  {sym}
                  {config.symbolSuffix}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="block text-xs font-medium text-slate-700 mb-1.5">Timeframe</span>
            <select
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value as Timeframe)}
              className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-md"
            >
              {TIMEFRAMES.map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="block text-xs font-medium text-slate-700 mb-1.5">Strategy</span>
            <select
              value={strategyId}
              onChange={(e) => setStrategyId(e.target.value)}
              className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-md"
            >
              {strategies.map((s) => (
                <option key={s.strategyId} value={s.strategyId}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>

          <label className="block">
            <span className="block text-xs font-medium text-slate-700 mb-1.5">Validation Mode</span>
            <select
              value={mode}
              onChange={(e) =>
                setMode(e.target.value as 'HISTORICAL' | 'OUT_OF_SAMPLE' | 'WALK_FORWARD')
              }
              className="w-full px-3 py-2 text-xs bg-white border border-slate-300 rounded-md"
            >
              <option value="WALK_FORWARD">Walk-Forward (3 Folds)</option>
              <option value="OUT_OF_SAMPLE">Out-of-Sample (30% Holdout)</option>
              <option value="HISTORICAL">Full Chronological</option>
            </select>
          </label>

          <button
            type="button"
            disabled={!connected || busyAction === 'backtest'}
            onClick={() => onRunBacktest({ symbol, timeframe, strategyId, mode })}
            className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-40 cursor-pointer whitespace-nowrap"
          >
            {busyAction === 'backtest' ? 'Validating...' : 'Run Validation'}
          </button>
        </div>

        {!connected && (
          <p className="text-xs text-amber-800">
            Connect MT5 first so validation runs strictly against real broker historical candles.
          </p>
        )}

        {backtests.length > 0 && (
          <div className="space-y-4 pt-2">
            {backtests.map((bt) => (
              <div key={bt.id} className="border border-slate-200 rounded-lg p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-mono font-semibold text-slate-900">
                    {bt.symbol} · {bt.timeframe} · {bt.strategyId} · {bt.mode} ({bt.candlesEvaluated} bars)
                  </div>
                  <div className="text-xs text-slate-500 font-mono">
                    Spread {bt.spreadCostModelledPips}p · Slippage {bt.slippageModelledPips}p · Comm ${bt.commissionPerLot}/lot
                  </div>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-7 gap-3 text-xs font-mono tabular-nums">
                  <div>
                    <div className="text-slate-500">Net Profit</div>
                    <div className={bt.netProfit >= 0 ? 'text-emerald-700 font-semibold' : 'text-red-700 font-semibold'}>
                      ${bt.netProfit.toFixed(2)}
                    </div>
                  </div>
                  <div>
                    <div className="text-slate-500">Win Rate</div>
                    <div className="text-slate-900 font-semibold">{bt.winRate}%</div>
                  </div>
                  <div>
                    <div className="text-slate-500">Profit Factor</div>
                    <div className="text-slate-900 font-semibold">{bt.profitFactor}</div>
                  </div>
                  <div>
                    <div className="text-slate-500">Expectancy</div>
                    <div className="text-slate-900 font-semibold">${bt.expectancy}</div>
                  </div>
                  <div>
                    <div className="text-slate-500">Max DD</div>
                    <div className="text-slate-900 font-semibold">{bt.maxDrawdownPct}%</div>
                  </div>
                  <div>
                    <div className="text-slate-500">Sharpe</div>
                    <div className="text-slate-900 font-semibold">{bt.sharpeRatio}</div>
                  </div>
                  <div>
                    <div className="text-slate-500">IS / OOS Trades</div>
                    <div className="text-slate-900 font-semibold">
                      {bt.inSampleTrades} / {bt.outOfSampleTrades}
                    </div>
                  </div>
                </div>

                {bt.folds.length > 0 && (
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2 pt-2 border-t border-slate-100 text-xs font-mono">
                    {bt.folds.map((f) => (
                      <div key={f.fold} className="bg-slate-50 p-2 rounded border border-slate-200">
                        Fold {f.fold}: IS {f.inSampleReturnPct}% · OOS {f.outOfSampleReturnPct}% ({f.trades} trades)
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
