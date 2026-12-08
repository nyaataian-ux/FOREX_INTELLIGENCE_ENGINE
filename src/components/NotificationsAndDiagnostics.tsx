import React, { useState } from 'react';
import type {
  AuditEntry,
  BrokerSymbolSpec,
  NotificationLogEntry,
  NotificationSettings,
} from '../types/engine.ts';

interface NotificationsAndDiagnosticsProps {
  notifications: NotificationSettings;
  notificationHistory: NotificationLogEntry[];
  discoveredSymbols: BrokerSymbolSpec[];
  auditLog: AuditEntry[];
  authenticated: boolean;
  busyAction: string | null;
  onUpdateNotifications: (patch: Partial<NotificationSettings>) => Promise<void>;
  onTestNotifications: () => Promise<void>;
  onCreateBackup: () => Promise<void>;
}

export const NotificationsAndDiagnostics: React.FC<NotificationsAndDiagnosticsProps> = ({
  notifications,
  notificationHistory,
  discoveredSymbols,
  auditLog,
  authenticated,
  busyAction,
  onUpdateNotifications,
  onTestNotifications,
  onCreateBackup,
}) => {
  const [desktopPermission, setDesktopPermission] = useState<string>(
    typeof window !== 'undefined' && 'Notification' in window
      ? window.Notification.permission
      : 'unsupported'
  );
  const [auditSearch, setAuditSearch] = useState('');

  const requestDesktopPermission = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) return;
    const perm = await window.Notification.requestPermission();
    setDesktopPermission(perm);
  };

  const filteredAudit = auditLog.filter((a) => {
    if (!auditSearch.trim()) return true;
    const q = auditSearch.trim().toLowerCase();
    return (
      a.symbol.toLowerCase().includes(q) ||
      a.message.toLowerCase().includes(q) ||
      a.category.toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      {/* 4-Channel Notification Settings */}
      <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Notification Channels (Dashboard, Telegram, Email, Desktop)
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              Deduplication window: {notifications.dedupeWindowSeconds}s. Credentials come from server environment variables.
            </p>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={requestDesktopPermission}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 cursor-pointer"
            >
              Desktop Permission: {desktopPermission}
            </button>
            <button
              type="button"
              disabled={!authenticated || busyAction === 'test-notif'}
              onClick={onTestNotifications}
              className="px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
            >
              Send Test Alert
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <label className="flex items-start gap-3 p-3.5 border border-slate-200 rounded-md cursor-pointer">
            <input
              type="checkbox"
              disabled={!authenticated}
              checked={notifications.telegramEnabled}
              onChange={(e) => onUpdateNotifications({ telegramEnabled: e.target.checked })}
              className="mt-0.5 h-4 w-4 rounded border-slate-300"
            />
            <span className="text-xs">
              <span className="block font-semibold text-slate-900">Telegram Alerts</span>
              <span className="block text-slate-500 mt-0.5">
                {notifications.telegramConfigured
                  ? 'Bot token & chat ID configured'
                  : 'Set TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID in env'}
              </span>
            </span>
          </label>

          <label className="flex items-start gap-3 p-3.5 border border-slate-200 rounded-md cursor-pointer">
            <input
              type="checkbox"
              disabled={!authenticated}
              checked={notifications.emailEnabled}
              onChange={(e) => onUpdateNotifications({ emailEnabled: e.target.checked })}
              className="mt-0.5 h-4 w-4 rounded border-slate-300"
            />
            <span className="text-xs">
              <span className="block font-semibold text-slate-900">Email (SMTP)</span>
              <span className="block text-slate-500 mt-0.5">
                {notifications.emailConfigured
                  ? 'SMTP transport configured'
                  : 'Set SMTP_HOST, SMTP_USER, SMTP_PASS, FIE_ALERT_EMAIL_TO'}
              </span>
            </span>
          </label>

          <label className="flex items-start gap-3 p-3.5 border border-slate-200 rounded-md cursor-pointer">
            <input
              type="checkbox"
              disabled={!authenticated}
              checked={notifications.desktopEnabled}
              onChange={(e) => onUpdateNotifications({ desktopEnabled: e.target.checked })}
              className="mt-0.5 h-4 w-4 rounded border-slate-300"
            />
            <span className="text-xs">
              <span className="block font-semibold text-slate-900">Desktop Notifications</span>
              <span className="block text-slate-500 mt-0.5">
                Uses native browser Notification API when permitted
              </span>
            </span>
          </label>
        </div>

        {/* Notification Delivery History */}
        <div className="overflow-x-auto border border-slate-200 rounded-md">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-slate-500">
                <th className="py-2 px-3">Time</th>
                <th className="py-2 px-3">Channel</th>
                <th className="py-2 px-3">Event</th>
                <th className="py-2 px-3">Title</th>
                <th className="py-2 px-3 text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {notificationHistory.length === 0 ? (
                <tr>
                  <td colSpan={5} className="py-4 text-center text-slate-500">
                    No notifications dispatched yet.
                  </td>
                </tr>
              ) : (
                notificationHistory.slice(0, 15).map((n) => (
                  <tr key={n.id}>
                    <td className="py-2 px-3 font-mono tabular-nums text-slate-500">
                      {n.createdAt.replace('T', ' ').slice(0, 19)}
                    </td>
                    <td className="py-2 px-3 font-mono font-medium">{n.channel}</td>
                    <td className="py-2 px-3 font-mono text-slate-600">{n.eventType}</td>
                    <td className="py-2 px-3 text-slate-800">{n.title}</td>
                    <td
                      className={`py-2 px-3 text-right font-medium ${
                        n.status === 'SENT'
                          ? 'text-emerald-700'
                          : n.status === 'FAILED'
                          ? 'text-red-700'
                          : 'text-slate-500'
                      }`}
                    >
                      {n.status}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Discovered Broker Symbols */}
      {discoveredSymbols.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200">
            <h2 className="text-sm font-semibold text-slate-900">
              Broker Symbol Discovery &amp; Contract Validation
            </h2>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-200 text-slate-500">
                  <th className="py-2.5 px-4">Symbol</th>
                  <th className="py-2.5 px-3">Category</th>
                  <th className="py-2.5 px-3 text-right">Contract Size</th>
                  <th className="py-2.5 px-3 text-right">Vol Min / Step</th>
                  <th className="py-2.5 px-3">Validation</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {discoveredSymbols.map((s) => (
                  <tr key={s.symbol}>
                    <td className="py-2.5 px-4 font-mono font-semibold text-slate-900">{s.symbol}</td>
                    <td className="py-2.5 px-3 font-mono">{s.category}</td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">{s.contractSize}</td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums">
                      {s.volumeMin} / {s.volumeStep}
                    </td>
                    <td className={`py-2.5 px-3 ${s.validated ? 'text-emerald-700' : 'text-red-700'}`}>
                      {s.validationNotes}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Local Windows MT5 Bridge Instructions (Non-MetaApi) */}
      <div className="bg-white border border-slate-200 rounded-lg p-6 space-y-3">
        <h2 className="text-sm font-semibold text-slate-900">
          Local MetaTrader 5 Connection (Without MetaApi)
        </h2>
        <p className="text-xs text-slate-600">
          Run FIE locally on the same Windows machine as your MetaTrader 5 terminal using the included Python bridge:
        </p>
        <pre className="p-3 bg-slate-900 text-slate-100 rounded-md text-xs font-mono overflow-x-auto leading-relaxed">
{`pip install -r mt5_bridge/requirements.txt
python mt5_bridge/mt5_bridge.py

# In your local .env file:
MT5_BRIDGE_URL=http://127.0.0.1:8787
MT5_BRIDGE_TOKEN=your-local-shared-token`}
        </pre>
      </div>

      {/* Database Backup & Complete System Audit Trail */}
      <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
          <h2 className="text-sm font-semibold text-slate-900">
            SQLite Persistence &amp; Full System Audit Trail
          </h2>
          <div className="flex items-center gap-3">
            <input
              type="search"
              value={auditSearch}
              onChange={(e) => setAuditSearch(e.target.value)}
              placeholder="Search audit events..."
              className="px-3 py-1.5 text-xs bg-white border border-slate-300 rounded-md"
            />
            <button
              type="button"
              disabled={!authenticated || busyAction === 'backup'}
              onClick={onCreateBackup}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-40 cursor-pointer whitespace-nowrap"
            >
              Backup SQLite DB
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse text-xs">
            <thead>
              <tr className="border-b border-slate-200 text-slate-500">
                <th className="py-2.5 px-4">UTC Time</th>
                <th className="py-2.5 px-3">Env</th>
                <th className="py-2.5 px-3">Category</th>
                <th className="py-2.5 px-3">Target</th>
                <th className="py-2.5 px-3">Message</th>
                <th className="py-2.5 px-4 text-right">Outcome</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredAudit.length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-slate-500">
                    No audit entries recorded.
                  </td>
                </tr>
              ) : (
                filteredAudit.map((entry) => (
                  <tr key={entry.id} className="hover:bg-slate-50">
                    <td className="py-2 px-4 font-mono tabular-nums text-slate-500 whitespace-nowrap">
                      {entry.timestamp.replace('T', ' ').slice(0, 19)}
                    </td>
                    <td className="py-2 px-3 font-mono">{entry.environment}</td>
                    <td className="py-2 px-3 font-medium text-slate-700">{entry.category}</td>
                    <td className="py-2 px-3 font-mono font-medium text-slate-900">{entry.symbol}</td>
                    <td className="py-2 px-3 text-slate-700">{entry.message}</td>
                    <td
                      className={`py-2 px-4 text-right font-medium ${
                        entry.outcome === 'BLOCKED' ||
                        entry.outcome === 'ERROR' ||
                        entry.outcome === 'REJECTED'
                          ? 'text-red-700'
                          : entry.outcome === 'ACCEPTED'
                          ? 'text-emerald-700'
                          : 'text-slate-600'
                      }`}
                    >
                      {entry.outcome}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
