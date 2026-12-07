import React, { useState } from 'react';
import { Check, X, Lock, Eye, Trash2, AlertTriangle } from 'lucide-react';
import type {
  ApprovalBatch,
  AuthStatus,
  EngineConfig,
  MarketQuote,
  Opportunity,
} from '../types/engine.ts';
import { PriceChart } from './PriceChart.tsx';

interface BatchApprovalCentreProps {
  batches: ApprovalBatch[];
  quotes: MarketQuote[];
  priceHistory: Record<
    string,
    { time: string; price: number; ema20: number; ema50: number; ema200: number }[]
  >;
  config: EngineConfig;
  auth: AuthStatus;
  busyAction: string | null;
  onClaimPasscode: (passcode: string, label: string) => Promise<void>;
  onLogin: (passcode: string) => Promise<void>;
  onApproveBatch: (params: {
    batchId: string;
    selectedOpportunityIds: string[];
    maxAuthorizedTrades: number;
    maxAggregateRiskPct: number;
  }) => Promise<void>;
  onRejectBatch: (batchId: string) => Promise<void>;
  onRemoveOpportunity: (batchId: string, opportunityId: string) => Promise<void>;
  onScanNow: () => Promise<void>;
}

function priceDecimals(symbol: string): number {
  if (symbol.includes('JPY')) return 3;
  if (symbol.includes('XAU')) return 2;
  return 5;
}

export const BatchApprovalCentre: React.FC<BatchApprovalCentreProps> = ({
  batches,
  quotes,
  priceHistory,
  config,
  auth,
  busyAction,
  onClaimPasscode,
  onLogin,
  onApproveBatch,
  onRejectBatch,
  onRemoveOpportunity,
  onScanNow,
}) => {
  const [passcodeInput, setPasscodeInput] = useState('');
  const [operatorLabel, setOperatorLabel] = useState('Primary Operator');
  const [selectedMap, setSelectedMap] = useState<Record<string, string[]>>({});
  const [maxTradesMap, setMaxTradesMap] = useState<Record<string, number>>({});
  const [maxRiskMap, setMaxRiskMap] = useState<Record<string, number>>({});
  const [inspectedOpp, setInspectedOpp] = useState<Opportunity | null>(null);

  const profile = config.environment === 'LIVE' ? config.liveProfile : config.demoProfile;

  const getSelectedIds = (batch: ApprovalBatch): string[] => {
    if (selectedMap[batch.id]) return selectedMap[batch.id];
    return batch.opportunities.filter((o) => o.gateStatus !== 'BLOCKED').map((o) => o.id);
  };

  const toggleOppSelection = (batch: ApprovalBatch, oppId: string) => {
    const current = getSelectedIds(batch);
    const next = current.includes(oppId)
      ? current.filter((id) => id !== oppId)
      : [...current, oppId];
    setSelectedMap((prev) => ({ ...prev, [batch.id]: next }));
  };

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!passcodeInput.trim()) return;
    if (auth.setupRequired) {
      await onClaimPasscode(passcodeInput, operatorLabel);
    } else {
      await onLogin(passcodeInput);
    }
    setPasscodeInput('');
  };

  const pendingBatches = batches.filter(
    (b) => b.status === 'AWAITING_APPROVAL' || b.status === 'APPROVED' || b.status === 'EXECUTING'
  );
  const pastBatches = batches.filter(
    (b) => !pendingBatches.some((p) => p.id === b.id)
  );

  const inspectedQuote = inspectedOpp
    ? quotes.find((q) => q.symbol === inspectedOpp.symbol)
    : undefined;

  return (
    <div className="space-y-6">
      {/* Operator Authentication Bar */}
      {!auth.authenticated && (
        <form
          onSubmit={handleAuthSubmit}
          className="bg-white border border-slate-200 rounded-lg p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4"
        >
          <div className="flex items-start gap-3">
            <Lock className="w-5 h-5 text-slate-700 mt-0.5 shrink-0" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                {auth.setupRequired
                  ? 'First-Run Operator Passcode Setup'
                  : 'Operator Authentication Required for Batch Approval'}
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                {auth.setupRequired
                  ? 'Claim your operator passcode (min 6 chars) to unlock batch approvals, LIVE controls, and kill switch.'
                  : 'Unlock your operator session to approve or reject trade batches. Session token stays in memory only.'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {auth.setupRequired && (
              <input
                type="text"
                value={operatorLabel}
                onChange={(e) => setOperatorLabel(e.target.value)}
                placeholder="Operator Name"
                className="px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md w-36"
              />
            )}
            <input
              type="password"
              value={passcodeInput}
              onChange={(e) => setPasscodeInput(e.target.value)}
              placeholder={auth.setupRequired ? 'Set passcode (6+ chars)' : 'Enter passcode'}
              className="px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md w-44"
            />
            <button
              type="submit"
              disabled={busyAction === 'auth' || passcodeInput.trim().length < 4}
              className="px-4 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-40 cursor-pointer whitespace-nowrap"
            >
              {auth.setupRequired ? 'Claim Passcode' : 'Unlock Approvals'}
            </button>
          </div>
        </form>
      )}

      {/* Chart & Evidence Inspection Drawer */}
      {inspectedOpp && (
        <div className="bg-white border border-slate-300 rounded-lg p-6 space-y-5">
          <div className="flex items-center justify-between gap-4 pb-3 border-b border-slate-200">
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Opportunity Evidence · {inspectedOpp.symbol} {inspectedOpp.direction} ({inspectedOpp.strategyId})
              </h3>
              <p className="text-xs text-slate-500 mt-0.5 font-mono">
                {inspectedOpp.timeframe} (Confirmed {inspectedOpp.confirmationTimeframe}) · Regime{' '}
                {inspectedOpp.regime} · Calibrated Quality {inspectedOpp.calibratedProbability}%
              </p>
            </div>
            <button
              type="button"
              onClick={() => setInspectedOpp(null)}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer"
            >
              Close Inspector
            </button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7">
              <PriceChart
                symbol={inspectedOpp.symbol}
                data={priceHistory[inspectedOpp.symbol] ?? []}
                decimals={priceDecimals(inspectedOpp.symbol)}
              />
            </div>
            <div className="lg:col-span-5 space-y-4 text-xs">
              {inspectedQuote?.indicators && (
                <div className="grid grid-cols-2 gap-2 p-3 bg-slate-50 border border-slate-200 rounded-md font-mono tabular-nums">
                  <div>RSI(14): {inspectedQuote.indicators.rsi14}</div>
                  <div>ADX(14): {inspectedQuote.indicators.adx14}</div>
                  <div>ATR(14): {inspectedQuote.indicators.atrPips}p</div>
                  <div>Structure: {inspectedQuote.indicators.marketStructure}</div>
                  <div>Support: {inspectedQuote.indicators.supportLevel}</div>
                  <div>Resistance: {inspectedQuote.indicators.resistanceLevel}</div>
                </div>
              )}

              <div>
                <div className="font-semibold text-slate-900 mb-1">Supporting Evidence</div>
                <ul className="list-disc pl-4 space-y-1 text-slate-600">
                  {inspectedOpp.supportingEvidence.map((ev, i) => (
                    <li key={i}>{ev}</li>
                  ))}
                </ul>
              </div>

              <div>
                <div className="font-semibold text-slate-900 mb-1">Invalidation Conditions</div>
                <ul className="list-disc pl-4 space-y-1 text-slate-600">
                  {inspectedOpp.invalidationConditions.map((inv, i) => (
                    <li key={i}>{inv}</li>
                  ))}
                </ul>
              </div>

              {inspectedQuote?.ml && (
                <p className="text-slate-500 italic">{inspectedQuote.ml.disclaimer}</p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Pending Batches */}
      {pendingBatches.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-lg p-8 text-center space-y-3">
          <h2 className="text-base font-semibold text-slate-900">
            No Pending Approval Batches ({config.environment})
          </h2>
          <p className="text-sm text-slate-600 max-w-xl mx-auto">
            FIE scans configured MT5 instruments, filters by multi-timeframe alignment, spread, and calibrated ML threshold ({config.mlConfidenceThreshold}%), and assembles qualifying setups into batches for your review.
          </p>
          <button
            type="button"
            onClick={onScanNow}
            disabled={busyAction === 'scan' || config.killSwitchActive}
            className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
          >
            {busyAction === 'scan' ? 'Scanning MT5...' : 'Scan Watchlist & Assemble Batch'}
          </button>
        </div>
      ) : (
        pendingBatches.map((batch) => {
          const selectedIds = getSelectedIds(batch);
          const selectedOpps = batch.opportunities.filter((o) => selectedIds.includes(o.id));
          const selectedRiskPct = Number(
            selectedOpps.reduce((s, o) => s + o.estimatedRiskPct, 0).toFixed(2)
          );
          const maxTrades = maxTradesMap[batch.id] ?? Math.max(1, selectedIds.length);
          const maxRisk = maxRiskMap[batch.id] ?? profile.maxBatchRiskPct;

          return (
            <div key={batch.id} className="bg-white border border-slate-200 rounded-lg overflow-hidden">
              {/* Batch Header Summary */}
              <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
                <div>
                  <div className="flex flex-wrap items-center gap-3">
                    <h2 className="text-base font-semibold font-mono text-slate-900">{batch.id}</h2>
                    <span className="text-xs font-semibold text-amber-700">{batch.status}</span>
                    <span className="text-xs text-slate-500 font-mono">
                      {batch.environment} · {batch.opportunityCount} setups ({batch.buyCount} BUY /{' '}
                      {batch.sellCount} SELL)
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 mt-1">
                    {batch.marketConditions} · Expires {batch.expiresAt.replace('T', ' ').slice(0, 19)} UTC
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-4 text-xs font-mono tabular-nums">
                  <div>
                    <span className="text-slate-500">Est. Batch Risk: </span>
                    <span className="font-semibold text-slate-900">
                      {batch.estimatedAggregateRiskPct}% (${batch.estimatedAggregateRiskAmount.toFixed(0)})
                    </span>
                  </div>
                  <div>
                    <span className="text-slate-500">Max Lots: </span>
                    <span className="font-semibold text-slate-900">
                      {batch.maxPotentialExposureLots.toFixed(2)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Risk Warnings & Correlation */}
              {(batch.riskWarnings.length > 0 || batch.correlationAnalysis.length > 0) && (
                <div className="px-6 py-3 bg-slate-50 border-b border-slate-200 text-xs space-y-1">
                  <div className="text-slate-600">
                    <span className="font-medium text-slate-800">Correlation: </span>
                    {batch.correlationAnalysis.join(' · ')}
                  </div>
                  {batch.riskWarnings.map((w, i) => (
                    <div key={i} className="flex items-center gap-1.5 text-amber-800 font-medium">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}

              {/* Opportunities Table */}
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-slate-200 text-xs font-medium text-slate-500">
                      <th className="py-2.5 px-4 w-10">Select</th>
                      <th className="py-2.5 px-3">Pair / Strategy</th>
                      <th className="py-2.5 px-3 text-right">Entry Zone</th>
                      <th className="py-2.5 px-3 text-right">SL / TP</th>
                      <th className="py-2.5 px-3 text-right">Lots / Risk</th>
                      <th className="py-2.5 px-3 text-right">Quality / R:R</th>
                      <th className="py-2.5 px-3">Gate Status</th>
                      <th className="py-2.5 px-4 text-right">Inspect</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-sm">
                    {batch.opportunities.map((opp) => {
                      const dec = priceDecimals(opp.symbol);
                      const checked = selectedIds.includes(opp.id);
                      const blocked = opp.gateStatus === 'BLOCKED';
                      return (
                        <tr key={opp.id} className="hover:bg-slate-50">
                          <td className="py-3 px-4">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={blocked}
                              onChange={() => toggleOppSelection(batch, opp.id)}
                              aria-label={`Select ${opp.symbol}`}
                              className="h-4 w-4 rounded border-slate-300"
                            />
                          </td>
                          <td className="py-3 px-3">
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-semibold text-slate-900">
                                {opp.symbol}
                              </span>
                              <span
                                className={`text-xs font-semibold ${
                                  opp.direction === 'BUY' ? 'text-emerald-700' : 'text-red-700'
                                }`}
                              >
                                {opp.direction}
                              </span>
                            </div>
                            <div className="text-xs text-slate-500 font-mono">
                              {opp.strategyId} · {opp.regime}
                            </div>
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums text-xs">
                            <div className="text-slate-900">{opp.entryPrice.toFixed(dec)}</div>
                            <div className="text-slate-400">
                              {opp.entryZoneLow.toFixed(dec)}–{opp.entryZoneHigh.toFixed(dec)}
                            </div>
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums text-xs text-slate-600">
                            <div>SL {opp.stopLoss.toFixed(dec)}</div>
                            <div>TP {opp.takeProfit.toFixed(dec)}</div>
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums text-xs">
                            <div className="text-slate-900">{opp.suggestedLots.toFixed(2)}</div>
                            <div className="text-slate-500">
                              {opp.estimatedRiskPct}% (${opp.estimatedRiskAmount.toFixed(0)})
                            </div>
                          </td>
                          <td className="py-3 px-3 text-right font-mono tabular-nums text-xs">
                            <div className="text-slate-900">{opp.calibratedProbability}%</div>
                            <div className="text-slate-500">{opp.riskReward}:1 R:R</div>
                          </td>
                          <td className="py-3 px-3 text-xs max-w-xs">
                            <div
                              className={`font-medium ${
                                blocked ? 'text-red-700' : 'text-emerald-700'
                              }`}
                            >
                              {opp.gateStatus}
                            </div>
                            <div className="text-slate-500 truncate max-w-[210px]">
                              {opp.gateReasons[0]}
                            </div>
                          </td>
                          <td className="py-3 px-4 text-right">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => setInspectedOpp(opp)}
                                className="p-1.5 text-slate-600 hover:text-slate-900 border border-slate-200 rounded cursor-pointer"
                                title="Inspect chart evidence"
                                aria-label={`Inspect ${opp.symbol} chart`}
                              >
                                <Eye className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={!auth.authenticated || busyAction === batch.id}
                                onClick={() => onRemoveOpportunity(batch.id, opp.id)}
                                className="p-1.5 text-slate-500 hover:text-red-700 border border-slate-200 rounded disabled:opacity-40 cursor-pointer"
                                title="Remove from batch"
                                aria-label={`Remove ${opp.symbol} from batch`}
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Batch Execution Limits & Approval Actions */}
              <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-wrap items-center gap-4 text-xs">
                  <label className="flex items-center gap-2 text-slate-700">
                    <span>Max Authorized Trades</span>
                    <input
                      type="number"
                      min="1"
                      max={Math.max(1, batch.opportunityCount)}
                      value={maxTrades}
                      onChange={(e) =>
                        setMaxTradesMap((p) => ({ ...p, [batch.id]: Number(e.target.value) || 1 }))
                      }
                      className="w-16 px-2 py-1 font-mono bg-white border border-slate-300 rounded"
                    />
                  </label>

                  <label className="flex items-center gap-2 text-slate-700">
                    <span>Max Batch Risk (%)</span>
                    <input
                      type="number"
                      step="0.1"
                      min="0.1"
                      max="10"
                      value={maxRisk}
                      onChange={(e) =>
                        setMaxRiskMap((p) => ({
                          ...p,
                          [batch.id]: Number(e.target.value) || profile.maxBatchRiskPct,
                        }))
                      }
                      className="w-20 px-2 py-1 font-mono bg-white border border-slate-300 rounded"
                    />
                  </label>

                  <span className="text-slate-500 font-mono">
                    Selected: {selectedIds.length} ({selectedRiskPct}% est. risk)
                  </span>
                </div>

                <div className="flex items-center gap-2.5">
                  <button
                    type="button"
                    disabled={!auth.authenticated || busyAction === batch.id}
                    onClick={() => onRejectBatch(batch.id)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                    Reject Batch
                  </button>

                  <button
                    type="button"
                    disabled={
                      !auth.authenticated ||
                      selectedIds.length === 0 ||
                      config.killSwitchActive ||
                      busyAction === batch.id
                    }
                    onClick={() =>
                      onApproveBatch({
                        batchId: batch.id,
                        selectedOpportunityIds: selectedIds,
                        maxAuthorizedTrades: maxTrades,
                        maxAggregateRiskPct: maxRisk,
                      })
                    }
                    className={`inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white rounded-md disabled:opacity-40 cursor-pointer ${
                      config.environment === 'LIVE'
                        ? 'bg-red-700 hover:bg-red-800'
                        : 'bg-slate-900 hover:bg-slate-800'
                    }`}
                  >
                    <Check className="w-3.5 h-3.5" />
                    {busyAction === batch.id
                      ? 'Revalidating & Executing...'
                      : `Approve & Execute Selected (${selectedIds.length})`}
                  </button>
                </div>
              </div>
            </div>
          );
        })
      )}

      {/* Historical Batches */}
      {pastBatches.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200">
            <h3 className="text-sm font-semibold text-slate-900">Recent Batch History</h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="py-2.5 px-4">Batch ID</th>
                  <th className="py-2.5 px-3">Env</th>
                  <th className="py-2.5 px-3">Instruments</th>
                  <th className="py-2.5 px-3 text-right">Setups</th>
                  <th className="py-2.5 px-3 text-right">Est. Risk</th>
                  <th className="py-2.5 px-4 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {pastBatches.slice(0, 10).map((b) => (
                  <tr key={b.id} className="hover:bg-slate-50">
                    <td className="py-2.5 px-4 font-mono font-medium text-slate-900">{b.id}</td>
                    <td className="py-2.5 px-3 font-mono">{b.environment}</td>
                    <td className="py-2.5 px-3 font-mono text-slate-600">
                      {b.instruments.join(', ')}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {b.opportunityCount}
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {b.estimatedAggregateRiskPct}%
                    </td>
                    <td
                      className={`py-2.5 px-4 text-right font-medium ${
                        b.status === 'EXECUTED'
                          ? 'text-emerald-700'
                          : b.status === 'REJECTED' || b.status === 'EXPIRED'
                          ? 'text-red-700'
                          : 'text-slate-600'
                      }`}
                    >
                      {b.status}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
