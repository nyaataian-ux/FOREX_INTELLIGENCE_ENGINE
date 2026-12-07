import nodemailer from 'nodemailer';
import type { FieDatabase } from './db.ts';
import type {
  NotificationLogEntry,
  NotificationSettings,
} from '../src/types/engine.ts';

export class NotificationDispatcher {
  private readonly db: FieDatabase;
  private readonly lastSentByKey = new Map<string, number>();
  private readonly desktopQueue: NotificationLogEntry[] = [];
  private counter = 0;

  public settings: NotificationSettings = {
    telegramEnabled: true,
    telegramConfigured: Boolean(
      process.env.TELEGRAM_BOT_TOKEN?.trim() && process.env.TELEGRAM_CHAT_ID?.trim()
    ),
    emailEnabled: true,
    emailConfigured: Boolean(
      process.env.SMTP_HOST?.trim() &&
        process.env.SMTP_USER?.trim() &&
        process.env.SMTP_PASS?.trim() &&
        process.env.FIE_ALERT_EMAIL_TO?.trim()
    ),
    desktopEnabled: true,
    dedupeWindowSeconds: 120,
  };

  constructor(db: FieDatabase) {
    this.db = db;
  }

  public refreshEnvStatus() {
    this.settings.telegramConfigured = Boolean(
      process.env.TELEGRAM_BOT_TOKEN?.trim() && process.env.TELEGRAM_CHAT_ID?.trim()
    );
    this.settings.emailConfigured = Boolean(
      process.env.SMTP_HOST?.trim() &&
        process.env.SMTP_USER?.trim() &&
        process.env.SMTP_PASS?.trim() &&
        process.env.FIE_ALERT_EMAIL_TO?.trim()
    );
  }

  public updateSettings(patch: Partial<NotificationSettings>) {
    if (typeof patch.telegramEnabled === 'boolean') {
      this.settings.telegramEnabled = patch.telegramEnabled;
    }
    if (typeof patch.emailEnabled === 'boolean') {
      this.settings.emailEnabled = patch.emailEnabled;
    }
    if (typeof patch.desktopEnabled === 'boolean') {
      this.settings.desktopEnabled = patch.desktopEnabled;
    }
    if (
      typeof patch.dedupeWindowSeconds === 'number' &&
      patch.dedupeWindowSeconds >= 0 &&
      patch.dedupeWindowSeconds <= 3600
    ) {
      this.settings.dedupeWindowSeconds = Math.round(patch.dedupeWindowSeconds);
    }
    this.refreshEnvStatus();
  }

  public drainDesktopAlerts(): NotificationLogEntry[] {
    return this.desktopQueue.slice(-15);
  }

  private nextId() {
    return `NTF-${Date.now()}-${++this.counter}`;
  }

  private isDuplicate(dedupeKey: string): boolean {
    if (this.settings.dedupeWindowSeconds <= 0) return false;
    const prev = this.lastSentByKey.get(dedupeKey);
    if (prev && Date.now() - prev < this.settings.dedupeWindowSeconds * 1000) {
      return true;
    }
    this.lastSentByKey.set(dedupeKey, Date.now());
    return false;
  }

  public async dispatchAll(params: {
    eventType: string;
    dedupeKey: string;
    title: string;
    message: string;
    telegramReplyMarkup?: Record<string, unknown>;
  }): Promise<NotificationLogEntry[]> {
    this.refreshEnvStatus();
    const { eventType, dedupeKey, title, message, telegramReplyMarkup } = params;
    const now = new Date().toISOString();
    const results: NotificationLogEntry[] = [];

    if (this.isDuplicate(dedupeKey)) {
      const dedupedEntry: NotificationLogEntry = {
        id: this.nextId(),
        channel: 'DASHBOARD',
        eventType,
        title,
        message: `Suppressed duplicate alert (${dedupeKey})`,
        status: 'DEDUPED',
        createdAt: now,
      };
      this.db.recordNotification(dedupedEntry);
      return [dedupedEntry];
    }

    // 1. Dashboard channel
    const dashEntry: NotificationLogEntry = {
      id: this.nextId(),
      channel: 'DASHBOARD',
      eventType,
      title,
      message,
      status: 'SENT',
      createdAt: now,
    };
    this.db.recordNotification(dashEntry);
    results.push(dashEntry);

    // 2. Desktop notification channel (delivered to browser Notification API)
    if (this.settings.desktopEnabled) {
      const desktopEntry: NotificationLogEntry = {
        id: this.nextId(),
        channel: 'DESKTOP',
        eventType,
        title,
        message,
        status: 'SENT',
        createdAt: now,
      };
      this.desktopQueue.push(desktopEntry);
      if (this.desktopQueue.length > 30) this.desktopQueue.shift();
      this.db.recordNotification(desktopEntry);
      results.push(desktopEntry);
    }

    // 3. Telegram channel
    if (this.settings.telegramEnabled) {
      const botToken = process.env.TELEGRAM_BOT_TOKEN?.trim();
      const chatId = process.env.TELEGRAM_CHAT_ID?.trim();
      if (!botToken || !chatId) {
        const entry: NotificationLogEntry = {
          id: this.nextId(),
          channel: 'TELEGRAM',
          eventType,
          title,
          message,
          status: 'SKIPPED_UNCONFIGURED',
          createdAt: now,
        };
        this.db.recordNotification(entry);
        results.push(entry);
      } else {
        try {
          const url = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
          const body: Record<string, unknown> = {
            chat_id: chatId,
            text: `${title}\n\n${message}`,
          };
          if (telegramReplyMarkup) {
            body.reply_markup = telegramReplyMarkup;
          }
          const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
          const status = res.ok ? 'SENT' : 'FAILED';
          const entry: NotificationLogEntry = {
            id: this.nextId(),
            channel: 'TELEGRAM',
            eventType,
            title,
            message: res.ok ? message : `Telegram API HTTP ${res.status}`,
            status,
            createdAt: now,
          };
          this.db.recordNotification(entry);
          results.push(entry);
        } catch (err) {
          const entry: NotificationLogEntry = {
            id: this.nextId(),
            channel: 'TELEGRAM',
            eventType,
            title,
            message: err instanceof Error ? err.message : 'Telegram request failed',
            status: 'FAILED',
            createdAt: now,
          };
          this.db.recordNotification(entry);
          results.push(entry);
        }
      }
    }

    // 4. Email channel (SMTP via nodemailer)
    if (this.settings.emailEnabled) {
      const host = process.env.SMTP_HOST?.trim();
      const user = process.env.SMTP_USER?.trim();
      const pass = process.env.SMTP_PASS?.trim();
      const to = process.env.FIE_ALERT_EMAIL_TO?.trim();
      if (!host || !user || !pass || !to) {
        const entry: NotificationLogEntry = {
          id: this.nextId(),
          channel: 'EMAIL',
          eventType,
          title,
          message,
          status: 'SKIPPED_UNCONFIGURED',
          createdAt: now,
        };
        this.db.recordNotification(entry);
        results.push(entry);
      } else {
        try {
          const port = Number(process.env.SMTP_PORT || 587);
          const secure =
            process.env.SMTP_SECURE === 'true' || port === 465;
          const transporter = nodemailer.createTransport({
            host,
            port,
            secure,
            auth: { user, pass },
          });
          await transporter.sendMail({
            from: process.env.SMTP_FROM?.trim() || user,
            to,
            subject: `[FIE] ${title}`,
            text: `${title}\n\n${message}`,
          });
          const entry: NotificationLogEntry = {
            id: this.nextId(),
            channel: 'EMAIL',
            eventType,
            title,
            message,
            status: 'SENT',
            createdAt: now,
          };
          this.db.recordNotification(entry);
          results.push(entry);
        } catch (err) {
          const entry: NotificationLogEntry = {
            id: this.nextId(),
            channel: 'EMAIL',
            eventType,
            title,
            message: err instanceof Error ? err.message : 'SMTP delivery failed',
            status: 'FAILED',
            createdAt: now,
          };
          this.db.recordNotification(entry);
          results.push(entry);
        }
      }
    }

    return results;
  }
}
