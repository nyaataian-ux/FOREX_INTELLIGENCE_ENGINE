import React, { useEffect, useState, useCallback, useRef } from 'react';
import {
  CheckSquare,
  BarChart3,
  BookOpen,
  SlidersHorizontal,
  Bell,
  LineChart,
  RefreshCw,
  X,
  AlertTriangle,
  Menu,
  Link2Off,
  ShieldAlert,
} from 'lucide-react';
import type {
  EngineStateResponse,
  NotificationSettings,
  Timeframe,
} from './types/engine.ts';
import { PriceChart } from './components/PriceChart.tsx';
import { RiskPolicyForm } from './components/RiskPolicyForm.tsx';
import { BatchApprovalCentre } from './components/BatchApprovalCentre.tsx';
import { AnalyticsAndBacktest } from './components/AnalyticsAndBacktest.tsx';
import { NotificationsAndDiagnostics } from './components/NotificationsAndDiagnostics.tsx';

type NavTab =
  | 'batches'
  | 'scanner'
  | 'positions'
  | 'analytics'
  | 'policy'
  | 'diagnostics';

const TIMEFRAMES: Timeframe[] = ['M5', 'M15', 'M30', 'H1', 'H4', 'D1'];

function formatCurrency(val: number, currency = 'USD'): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(val);
}

function priceDecimals(symbol: string): number {
  if (symbol.includes('JPY')) return 3;
  if (symbol.includes('XAU')) return 2;
  return 5;
}

export function App() {
  const [state, setState] = useState<EngineStateResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [infoBanner, setInfoBanner] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<NavTab>('batches');
  const [selectedSymbol, setSelectedSymbol] = useState<string>('');
  const [scanTimeframe, setScanTimeframe] = useState<Timeframe>('M15');
  const [autoPoll, setAutoPoll] = useState<boolean>(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Operator Bearer token held strictly in React state memory (never localStorage/sessionStorage)
  const [authToken, setAuthToken] = useState<string | null>(null);
  const seenDesktopIds = useRef<Set<string>>(new Set());

  const authHeaders = useCallback((): Record<string, string> => {
    const h: Record<string, string> = { 'Content-Type': 'application/json' };
    if (authToken) h.Authorization = `Bearer ${authToken}`;
    return h;
  }, [authToken]);

  const triggerDesktopNotifications = useCallback((data: EngineStateResponse) => {
    if (
      !data.notifications.desktopEnabled ||
      typeof window === 'undefined' ||
      !('Notification' in window) ||
      window.Notification.permission !== 'granted'
    ) {
      return;
    }
    for (const alert of data.desktopAlerts) {
      if (!seenDesktopIds.current.has(alert.id)) {
        seenDesktopIds.current.add(alert.id);
        try {
          new window.Notification(alert.title, { body: alert.message });
        } catch {
          // Ignore browser notification failure
        }
      }
    }
  }, []);

  const fetchState = useCallback(
    async (forceRefresh = false) => {
      try {
        const res = await fetch(
          `/api/engine/state${forceRefresh ? '?refresh=true' : ''}`,
          { headers: authToken ? { Authorization: `Bearer ${authToken}` } : {} }
        );
        if (!res.ok) throw new Error('Failed to load engine state');
        const data: EngineStateResponse = await res.json();
        setState(data);
        setScanTimeframe(data.config.defaultTimeframe);
        if (data.quotes.length > 0 && !data.quotes.some((q) => q.symbol === selectedSymbol)) {
          setSelectedSymbol(data.quotes[0].symbol);
        }
        triggerDesktopNotifications(data);
      } catch (err) {
        setErrorBanner(err instanceof Error ? err.message : 'Unable to reach engine API');
      } finally {
        setLoading(false);
      }
    },
    [authToken, selectedSymbol, triggerDesktopNotifications]
  );

  useEffect(() => {
    void fetchState(false);
  }, [fetchState]);

  useEffect(() => {
    if (!autoPoll) return;
    const timer = setInterval(() => {
      void fetchState(true);
    }, 10000);
    return () => clearInterval(timer);
  }, [autoPoll, fetchState]);

  const handleClaimPasscode = async (passcode: string, operatorLabel: string) => {
    setBusyAction('auth');
    setErrorBanner(null);
    try {
      const res = await fetch('/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode, operatorLabel }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Setup failed');
      setAuthToken(data.token);
      setInfoBanner(`Operator passcode claimed (${data.operatorLabel}).`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Passcode setup failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleLogin = async (passcode: string) => {
    setBusyAction('auth');
    setErrorBanner(null);
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Authentication failed');
      setAuthToken(data.token);
      setInfoBanner(`Authenticated as ${data.operatorLabel}.`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Login failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleScanSignals = async () => {
    setBusyAction('scan');
    setErrorBanner(null);
    try {
      const res = await fetch('/api/engine/scan', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ timeframe: scanTimeframe }),
      });
      const data = await res.json();
      if (data.state) setState(data.state);
      else if (data.config) setState(data);
      if (!res.ok) throw new Error(data.error || 'Scan failed');
      triggerDesktopNotifications(data);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Signal scan failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleApproveBatch = async (params: {
    batchId: string;
    selectedOpportunityIds: string[];
    maxAuthorizedTrades: number;
    maxAggregateRiskPct: number;
  }) => {
    setBusyAction(params.batchId);
    setErrorBanner(null);
    try {
      const res = await fetch(`/api/batches/${params.batchId}/approve`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(params),
      });
      const data = await res.json();
      if (data.state) setState(data.state);
      if (!res.ok) throw new Error(data.error || 'Batch approval failed');
      setInfoBanner(
        `Batch ${params.batchId} processed (${data.result?.executions?.length ?? 0} order checks).`
      );
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Batch approval failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRejectBatch = async (batchId: string) => {
    setBusyAction(batchId);
    setErrorBanner(null);
    try {
      const res = await fetch(`/api/batches/${batchId}/reject`, {
        method: 'POST',
        headers: authHeaders(),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Reject failed');
      setState(data);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Reject failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRemoveOpportunity = async (batchId: string, opportunityId: string) => {
    setBusyAction(batchId);
    try {
      const res = await fetch(`/api/batches/${batchId}/remove-opportunity`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ opportunityId }),
      });
      const data = await res.json();
      if (res.ok) setState(data);
    } finally {
      setBusyAction(null);
    }
  };

  const handleClosePosition = async (id: string) => {
    setBusyAction(id);
    setErrorBanner(null);
    try {
      const res = await fetch(`/api/engine/positions/${id}/close`, {
        method: 'POST',
        headers: authHeaders(),
      });
      const data = await res.json();
      if (data.state) setState(data.state);
      else if (data.config) setState(data);
      if (!res.ok) throw new Error(data.error || 'Failed to close position');
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Close position failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleKillSwitch = async () => {
    if (!state) return;
    setBusyAction('kill');
    setErrorBanner(null);
    try {
      const res = await fetch('/api/engine/kill-switch', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ active: !state.config.killSwitchActive }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Kill switch failed');
      setState(data);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Kill switch request failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSwitchEnvironment = async (target: 'DEMO' | 'LIVE', confirmLiveAccount: boolean) => {
    setBusyAction('env');
    setErrorBanner(null);
    try {
      const res = await fetch('/api/engine/environment', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ target, confirmLiveAccount }),
      });
      const data = await res.json();
      if (data.state) setState(data.state);
      else if (data.config) setState(data);
      if (!res.ok) throw new Error(data.error || 'Environment switch blocked');
      setInfoBanner(`Switched active environment to ${target}.`);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Environment switch failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleSaveConfig = async (patch: Record<string, unknown>) => {
    setBusyAction('config');
    setErrorBanner(null);
    try {
      const res = await fetch('/api/engine/config', {
        method: 'PATCH',
        headers: authHeaders(),
        body: JSON.stringify(patch),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Save failed');
      setState(data);
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Failed to save policy');
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleStrategy = async (strategyId: string, enabled: boolean) => {
    setBusyAction(strategyId);
    try {
      const res = await fetch(`/api/strategies/${strategyId}/toggle`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ enabled }),
      });
      const data = await res.json();
      if (res.ok) setState(data);
      else setErrorBanner(data.error || 'Toggle failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunBacktest = async (params: {
    symbol: string;
    timeframe: Timeframe;
    strategyId: string;
    mode: 'HISTORICAL' | 'OUT_OF_SAMPLE' | 'WALK_FORWARD';
  }) => {
    setBusyAction('backtest');
    setErrorBanner(null);
    try {
      const res = await fetch('/api/backtest/run', {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(params),
      });
      const data = await res.json();
      if (data.state) setState(data.state);
      if (!res.ok) throw new Error(data.error || 'Validation failed');
    } catch (err) {
      setErrorBanner(err instanceof Error ? err.message : 'Validation failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleUpdateNotifications = async (patch: Partial<NotificationSettings>) => {
    const res = await fetch('/api/notifications/settings', {
      method: 'PATCH',
      headers: authHeaders(),
      body: JSON.stringify(patch),
    });
    const data = await res.json();
    if (res.ok) setState(data);
  };

  const handleTestNotifications = async () => {
    setBusyAction('test-notif');
    try {
      const res = await fetch('/api/notifications/test', {
        method: 'POST',
        headers: authHeaders(),
      });
      const data = await res.json();
      if (data.state) {
        setState(data.state);
        triggerDesktopNotifications(data.state);
      }
      if (!res.ok) setErrorBanner(data.error || 'Notification test failed');
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateBackup = async () => {
    setBusyAction('backup');
    try {
      const res = await fetch('/api/database/backup', {
        method: 'POST',
        headers: authHeaders(),
      });
      const data = await res.json();
      if (data.state) setState(data.state);
      if (res.ok) setInfoBanner(`SQLite backup saved: ${data.backupFile}`);
      else setErrorBanner(data.error || 'Backup failed');
    } finally {
      setBusyAction(null);
    }
  };

  const navItems: { id: NavTab; label: string; icon: React.ReactNode }[] = [
    { id: 'batches', label: 'Batch Approval Centre', icon: <CheckSquare className="w-4 h-4" /> },
    { id: 'scanner', label: 'Market Scanner', icon: <BarChart3 className="w-4 h-4" /> },
    { id: 'positions', label: 'Positions & Executions', icon: <BookOpen className="w-4 h-4" /> },
    { id: 'analytics', label: 'Strategies & Backtests', icon: <LineChart className="w-4 h-4" /> },
    { id: 'policy', label: 'Risk & Environment', icon: <SlidersHorizontal className="w-4 h-4" /> },
    { id: 'diagnostics', label: 'Alerts & Diagnostics', icon: <Bell className="w-4 h-4" /> },
  ];

  const isConnected = Boolean(state?.connected && state?.account);
  const isLiveEnv = state?.config.environment === 'LIVE';

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex">
      {/* Sidebar */}
      <aside
        className={`${
          mobileMenuOpen ? 'fixed inset-y-0 left-0 z-40 flex' : 'hidden'
        } lg:flex lg:static w-64 shrink-0 flex-col bg-white border-r border-slate-200`}
      >
        <div className="h-16 px-6 flex items-center justify-between border-b border-slate-200">
          <span className="text-base font-bold tracking-tight text-slate-900 whitespace-nowrap">
            Forex Intelligence
          </span>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            className="lg:hidden p-1.5 text-slate-500 hover:text-slate-900 cursor-pointer"
            aria-label="Close navigation"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 px-3 py-4 space-y-1" aria-label="Workspace sections">
          {navItems.map((item) => {
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveTab(item.id);
                  setMobileMenuOpen(false);
                }}
                className={`w-full flex items-center gap-3 px-3 py-2.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap cursor-pointer ${
                  active
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-200 text-xs space-y-1.5">
          <div className={`font-semibold ${isLiveEnv ? 'text-red-700' : 'text-sky-800'}`}>
            {state ? `${state.config.environment} ENVIRONMENT` : 'DEMO ENVIRONMENT'}
          </div>
          <div className={isConnected ? 'text-emerald-700 font-medium' : 'text-red-700 font-medium'}>
            {isConnected ? `MT5 Connected (${state?.provider})` : 'MT5 Disconnected'}
          </div>
          {state?.account && (
            <div className="font-mono text-slate-500 truncate">
              #{state.account.login} · {state.account.server}
            </div>
          )}
        </div>
      </aside>

      {/* Main Content */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Top Bar Contract */}
        <header
          className={`h-16 px-6 border-b flex items-center justify-between gap-8 shrink-0 ${
            isLiveEnv ? 'bg-red-50 border-red-200' : 'bg-white border-slate-200'
          }`}
        >
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileMenuOpen(true)}
              className="lg:hidden p-2 -ml-2 text-slate-600 hover:text-slate-900 cursor-pointer"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="text-sm text-slate-500 truncate">
              <span className={`font-semibold ${isLiveEnv ? 'text-red-800' : 'text-sky-900'}`}>
                {state?.config.environment ?? 'DEMO'}
              </span>
              <span className="mx-2 text-slate-300" aria-hidden="true">/</span>
              <span className="font-medium text-slate-900">
                {navItems.find((n) => n.id === activeTab)?.label}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={isConnected ? handleScanSignals : () => fetchState(true)}
            disabled={busyAction === 'scan' || loading}
            className="px-4 py-2 text-sm font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {isConnected
              ? busyAction === 'scan'
                ? 'Scanning...'
                : 'Scan Signals'
              : 'Retry MT5'}
          </button>
        </header>

        <main className="flex-1 p-6 max-w-[1340px] w-full mx-auto space-y-6">
          {/* Workspace Operational Toolbar */}
          {state && (
            <div className="flex flex-wrap items-center justify-between gap-4 pb-3 border-b border-slate-200">
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
                <span className="font-medium text-slate-900">Engine: {state.engineStatus}</span>
                <span aria-hidden="true">·</span>
                <span className={isConnected ? 'text-emerald-700 font-medium' : 'text-red-700 font-medium'}>
                  {isConnected ? 'MT5 Online' : 'MT5 Offline'}
                </span>
                {state.account && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className={state.account.sessionOpen ? 'text-emerald-700' : 'text-amber-700'}>
                      {state.account.sessionOpen ? 'Session Open' : 'Outside Session'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono">
                      {String(state.config.sessionStartUtc).padStart(2, '0')}:00–
                      {String(state.config.sessionEndUtc).padStart(2, '0')}:00 UTC
                    </span>
                  </>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <label className="flex items-center gap-2 text-xs text-slate-600">
                  <span>TF</span>
                  <select
                    value={scanTimeframe}
                    onChange={(e) => setScanTimeframe(e.target.value as Timeframe)}
                    className="px-2 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-md"
                  >
                    {TIMEFRAMES.map((tf) => (
                      <option key={tf} value={tf}>
                        {tf}
                      </option>
                    ))}
                  </select>
                </label>

                <button
                  type="button"
                  onClick={() => fetchState(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  Sync MT5
                </button>

                <button
                  type="button"
                  onClick={() => setAutoPoll((v) => !v)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md border cursor-pointer ${
                    autoPoll
                      ? 'bg-sky-50 border-sky-300 text-sky-800'
                      : 'bg-white border-slate-300 text-slate-700'
                  }`}
                >
                  {autoPoll ? 'Auto-Poll: 10s' : 'Auto-Poll: Off'}
                </button>

                <button
                  type="button"
                  disabled={!state.auth.authenticated || busyAction === 'kill'}
                  onClick={handleKillSwitch}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-md border cursor-pointer disabled:opacity-40 ${
                    state.config.killSwitchActive
                      ? 'bg-red-700 border-red-800 text-white'
                      : 'bg-white border-red-300 text-red-700 hover:bg-red-50'
                  }`}
                >
                  <ShieldAlert className="w-3.5 h-3.5" />
                  {state.config.killSwitchActive ? 'Kill Switch ACTIVE (Resume)' : 'Kill Switch'}
                </button>
              </div>
            </div>
          )}

          {errorBanner && (
            <div
              role="alert"
              className="flex items-center justify-between gap-4 px-4 py-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-800"
            >
              <div className="flex items-center gap-2.5">
                <AlertTriangle className="w-4 h-4 shrink-0 text-red-600" />
                <span>{errorBanner}</span>
              </div>
              <button
                type="button"
                onClick={() => setErrorBanner(null)}
                className="text-xs font-medium text-red-700 cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}

          {infoBanner && (
            <div className="flex items-center justify-between gap-4 px-4 py-2.5 bg-sky-50 border border-sky-200 rounded-lg text-xs text-sky-900">
              <span>{infoBanner}</span>
              <button
                type="button"
                onClick={() => setInfoBanner(null)}
                className="font-medium cursor-pointer"
              >
                Dismiss
              </button>
            </div>
          )}

          {loading || !state ? (
            <div className="space-y-6" aria-busy="true">
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="h-24 bg-white border border-slate-200 rounded-lg animate-pulse" />
                ))}
              </div>
              <div className="h-72 bg-white border border-slate-200 rounded-lg animate-pulse" />
            </div>
          ) : (
            <>
              {/* Account KPI Strip when connected */}
              {state.connected && state.account && activeTab === 'batches' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                  <div className="bg-white border border-slate-200 rounded-lg p-5">
                    <div className="text-xs font-medium text-slate-500">Account Equity</div>
                    <div className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-slate-900">
                      {formatCurrency(state.account.equity, state.account.currency)}
                    </div>
                    <div className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
                      Balance {formatCurrency(state.account.balance, state.account.currency)}
                    </div>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-lg p-5">
                    <div className="text-xs font-medium text-slate-500">Daily P&amp;L</div>
                    <div
                      className={`mt-1.5 text-2xl font-semibold font-mono tabular-nums ${
                        state.account.dailyPnl >= 0 ? 'text-emerald-700' : 'text-red-700'
                      }`}
                    >
                      {state.account.dailyPnl >= 0 ? '+' : ''}
                      {formatCurrency(state.account.dailyPnl, state.account.currency)}
                    </div>
                    <div className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
                      {state.account.dailyPnlPct}% · Trade Mode {state.account.tradeMode}
                    </div>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-lg p-5">
                    <div className="text-xs font-medium text-slate-500">Drawdown</div>
                    <div className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-slate-900">
                      {state.account.totalDrawdownPct.toFixed(2)}%
                    </div>
                    <div className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
                      Max Allowed{' '}
                      {(state.config.environment === 'LIVE'
                        ? state.config.liveProfile
                        : state.config.demoProfile
                      ).maxTotalDrawdownPct}
                      %
                    </div>
                  </div>
                  <div className="bg-white border border-slate-200 rounded-lg p-5">
                    <div className="text-xs font-medium text-slate-500">Open Positions</div>
                    <div className="mt-1.5 text-2xl font-semibold font-mono tabular-nums text-slate-900">
                      {state.account.openPositionsCount} /{' '}
                      {(state.config.environment === 'LIVE'
                        ? state.config.liveProfile
                        : state.config.demoProfile
                      ).maxOpenPositions}
                    </div>
                    <div className="mt-1 text-xs text-slate-500 font-mono tabular-nums">
                      Free Margin {formatCurrency(state.account.freeMargin, state.account.currency)}
                    </div>
                  </div>
                </div>
              )}

              {/* MT5 Disconnected Notice inside Batch/Scanner tabs */}
              {!state.connected && (activeTab === 'batches' || activeTab === 'scanner') && (
                <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-4">
                  <div className="flex items-start gap-3">
                    <Link2Off className="w-5 h-5 text-red-700 shrink-0 mt-0.5" />
                    <div>
                      <h2 className="text-base font-semibold text-slate-900">
                        MetaTrader 5 Not Connected ({state.provider})
                      </h2>
                      <p className="text-sm text-slate-600 mt-1">
                        Simulated market data is disabled. To connect directly to your local MetaTrader 5 terminal without MetaApi, run{' '}
                        <span className="font-mono text-xs">python mt5_bridge/mt5_bridge.py</span> alongside MT5 on Windows and set{' '}
                        <span className="font-mono text-xs">MT5_BRIDGE_URL=http://127.0.0.1:8787</span> in your local <span className="font-mono text-xs">.env</span> file.
                      </p>
                      {state.connectionError && (
                        <p className="text-xs font-mono text-red-700 mt-1">{state.connectionError}</p>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {activeTab === 'batches' && (
                <BatchApprovalCentre
                  batches={state.batches}
                  quotes={state.quotes}
                  priceHistory={state.priceHistory}
                  config={state.config}
                  auth={state.auth}
                  busyAction={busyAction}
                  onClaimPasscode={handleClaimPasscode}
                  onLogin={handleLogin}
                  onApproveBatch={handleApproveBatch}
                  onRejectBatch={handleRejectBatch}
                  onRemoveOpportunity={handleRemoveOpportunity}
                  onScanNow={handleScanSignals}
                />
              )}

              {activeTab === 'scanner' && (
                <div className="space-y-6">
                  <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
                    <div className="xl:col-span-7 bg-white border border-slate-200 rounded-lg p-5">
                      <div className="flex flex-wrap items-center gap-1.5 pb-4 mb-4 border-b border-slate-200">
                        {state.quotes.map((q) => (
                          <button
                            key={q.symbol}
                            type="button"
                            onClick={() => setSelectedSymbol(q.symbol)}
                            className={`px-3 py-1.5 text-xs font-mono font-medium rounded-md cursor-pointer ${
                              selectedSymbol === q.symbol
                                ? 'bg-slate-900 text-white'
                                : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                            }`}
                          >
                            {q.symbol}
                          </button>
                        ))}
                      </div>
                      <PriceChart
                        symbol={selectedSymbol || state.config.symbols[0] || 'EURUSD'}
                        data={state.priceHistory[selectedSymbol] ?? []}
                        decimals={priceDecimals(selectedSymbol || 'EURUSD')}
                      />
                    </div>

                    <div className="xl:col-span-5 bg-white border border-slate-200 rounded-lg overflow-hidden">
                      <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                        <h2 className="text-sm font-semibold text-slate-900">
                          Hybrid Technical &amp; ML Watchlist
                        </h2>
                        <span className="text-xs text-slate-500 font-mono">
                          Min Conf {state.config.mlConfidenceThreshold}%
                        </span>
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-left border-collapse text-xs">
                          <thead>
                            <tr className="border-b border-slate-200 text-slate-500">
                              <th className="py-2.5 px-4">Pair / Regime</th>
                              <th className="py-2.5 px-3 text-right">Bid / Ask</th>
                              <th className="py-2.5 px-3 text-right">Spread</th>
                              <th className="py-2.5 px-4 text-right">Calib. Quality</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {state.quotes.length === 0 ? (
                              <tr>
                                <td colSpan={4} className="py-8 text-center text-slate-500">
                                  No live quotes yet. Connect MT5 and click Scan Signals.
                                </td>
                              </tr>
                            ) : (
                              state.quotes.map((q) => {
                                const dec = priceDecimals(q.symbol);
                                return (
                                  <tr
                                    key={q.symbol}
                                    onClick={() => setSelectedSymbol(q.symbol)}
                                    className="cursor-pointer hover:bg-slate-50"
                                  >
                                    <td className="py-2.5 px-4">
                                      <div className="font-mono font-semibold text-slate-900">
                                        {q.symbol}
                                      </div>
                                      <div className="text-slate-500">
                                        {q.ml?.regime ?? 'N/A'} · ADX {q.indicators?.adx14 ?? '-'}
                                      </div>
                                    </td>
                                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                                      {q.bid.toFixed(dec)} / {q.ask.toFixed(dec)}
                                    </td>
                                    <td
                                      className={`py-2.5 px-3 text-right font-mono tabular-nums ${
                                        q.spreadOk ? 'text-slate-700' : 'text-red-700 font-medium'
                                      }`}
                                    >
                                      {q.spreadPips.toFixed(1)}p
                                    </td>
                                    <td className="py-2.5 px-4 text-right font-mono tabular-nums">
                                      <span
                                        className={
                                          q.trendBias === 'BUY'
                                            ? 'text-emerald-700 font-semibold'
                                            : q.trendBias === 'SELL'
                                            ? 'text-red-700 font-semibold'
                                            : 'text-slate-500'
                                        }
                                      >
                                        {q.trendBias} {q.confidence}%
                                      </span>
                                    </td>
                                  </tr>
                                );
                              })
                            )}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>

                  {state.calendarEvents.length > 0 && (
                    <div className="bg-white border border-slate-200 rounded-lg p-5">
                      <h3 className="text-sm font-semibold text-slate-900 mb-3">
                        Economic Calendar &amp; Event Risk Window
                      </h3>
                      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                        {state.calendarEvents.map((ev) => (
                          <div key={ev.id} className="p-3 border border-slate-200 rounded-md">
                            <div className="font-mono font-semibold text-slate-900">
                              {ev.currency} · {ev.impact} IMPACT ({ev.minutesAway}m)
                            </div>
                            <div className="text-slate-600 mt-1">{ev.title}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {activeTab === 'positions' && (
                <div className="space-y-6">
                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between">
                      <h2 className="text-sm font-semibold text-slate-900">
                        Open MT5 Positions ({state.positions.length})
                      </h2>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-slate-200 text-slate-500">
                            <th className="py-2.5 px-4">Ticket / Pair</th>
                            <th className="py-2.5 px-3 text-right">Lots</th>
                            <th className="py-2.5 px-3 text-right">Open / Mark</th>
                            <th className="py-2.5 px-3 text-right">SL / TP</th>
                            <th className="py-2.5 px-3 text-right">Pips</th>
                            <th className="py-2.5 px-3 text-right">Unrealized P&amp;L</th>
                            <th className="py-2.5 px-4 text-right">Action</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {state.positions.length === 0 ? (
                            <tr>
                              <td colSpan={7} className="py-8 text-center text-slate-500">
                                No open positions on connected MT5 terminal.
                              </td>
                            </tr>
                          ) : (
                            state.positions.map((pos) => {
                              const dec = priceDecimals(pos.symbol);
                              return (
                                <tr key={pos.id}>
                                  <td className="py-2.5 px-4 font-mono font-semibold text-slate-900">
                                    {pos.symbol}{' '}
                                    <span
                                      className={
                                        pos.direction === 'BUY' ? 'text-emerald-700' : 'text-red-700'
                                      }
                                    >
                                      {pos.direction}
                                    </span>{' '}
                                    <span className="text-slate-400">#{pos.id}</span>
                                  </td>
                                  <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                                    {pos.lots.toFixed(2)}
                                  </td>
                                  <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                                    {pos.openPrice.toFixed(dec)} / {pos.currentPrice.toFixed(dec)}
                                  </td>
                                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-500">
                                    {pos.stopLoss.toFixed(dec)} / {pos.takeProfit.toFixed(dec)}
                                  </td>
                                  <td
                                    className={`py-2.5 px-3 text-right font-mono tabular-nums ${
                                      pos.pips >= 0 ? 'text-emerald-700' : 'text-red-700'
                                    }`}
                                  >
                                    {pos.pips >= 0 ? '+' : ''}
                                    {pos.pips.toFixed(1)}
                                  </td>
                                  <td
                                    className={`py-2.5 px-3 text-right font-mono tabular-nums font-medium ${
                                      pos.unrealizedPnl >= 0 ? 'text-emerald-700' : 'text-red-700'
                                    }`}
                                  >
                                    {pos.unrealizedPnl >= 0 ? '+' : ''}
                                    {formatCurrency(pos.unrealizedPnl, state.account?.currency)}
                                  </td>
                                  <td className="py-2.5 px-4 text-right">
                                    <button
                                      type="button"
                                      disabled={!state.auth.authenticated || busyAction === pos.id}
                                      onClick={() => handleClosePosition(pos.id)}
                                      className="px-3 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-100 disabled:opacity-40 cursor-pointer"
                                    >
                                      Close
                                    </button>
                                  </td>
                                </tr>
                              );
                            })
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* Execution Records */}
                  <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <div className="px-5 py-4 border-b border-slate-200">
                      <h2 className="text-sm font-semibold text-slate-900">
                        Verified Execution Monitor ({state.executions.length})
                      </h2>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-slate-200 text-slate-500">
                            <th className="py-2.5 px-4">Time</th>
                            <th className="py-2.5 px-3">Batch</th>
                            <th className="py-2.5 px-3">Pair / Side</th>
                            <th className="py-2.5 px-3 text-right">Filled Lots</th>
                            <th className="py-2.5 px-3 text-right">Fill Price</th>
                            <th className="py-2.5 px-3 text-right">Slippage</th>
                            <th className="py-2.5 px-4 text-right">Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {state.executions.length === 0 ? (
                            <tr>
                              <td colSpan={7} className="py-6 text-center text-slate-500">
                                No execution records yet.
                              </td>
                            </tr>
                          ) : (
                            state.executions.map((ex) => (
                              <tr key={ex.id}>
                                <td className="py-2.5 px-4 font-mono tabular-nums text-slate-500">
                                  {ex.createdAt.replace('T', ' ').slice(0, 19)}
                                </td>
                                <td className="py-2.5 px-3 font-mono">{ex.batchId}</td>
                                <td className="py-2.5 px-3 font-mono font-semibold">
                                  {ex.symbol} {ex.direction}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                                  {ex.filledLots.toFixed(2)}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                                  {ex.filledPrice ?? '-'}
                                </td>
                                <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                                  {ex.slippagePips !== null ? `${ex.slippagePips}p` : '-'}
                                </td>
                                <td className="py-2.5 px-4 text-right">
                                  <span
                                    className={`font-medium ${
                                      ex.status === 'EXECUTED'
                                        ? 'text-emerald-700'
                                        : 'text-red-700'
                                    }`}
                                  >
                                    {ex.status}
                                  </span>
                                  <div className="text-slate-500">{ex.reason}</div>
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}

              {activeTab === 'analytics' && (
                <AnalyticsAndBacktest
                  strategies={state.strategies}
                  backtests={state.backtests}
                  config={state.config}
                  authenticated={state.auth.authenticated}
                  connected={state.connected}
                  busyAction={busyAction}
                  onToggleStrategy={handleToggleStrategy}
                  onRunBacktest={handleRunBacktest}
                />
              )}

              {activeTab === 'policy' && (
                <RiskPolicyForm
                  config={state.config}
                  authenticated={state.auth.authenticated}
                  onSave={handleSaveConfig}
                  onSwitchEnv={handleSwitchEnvironment}
                  saving={busyAction === 'config' || busyAction === 'env'}
                />
              )}

              {activeTab === 'diagnostics' && (
                <NotificationsAndDiagnostics
                  notifications={state.notifications}
                  notificationHistory={state.notificationHistory}
                  discoveredSymbols={state.discoveredSymbols}
                  auditLog={state.auditLog}
                  authenticated={state.auth.authenticated}
                  busyAction={busyAction}
                  onUpdateNotifications={handleUpdateNotifications}
                  onTestNotifications={handleTestNotifications}
                  onCreateBackup={handleCreateBackup}
                />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}

export default App;
