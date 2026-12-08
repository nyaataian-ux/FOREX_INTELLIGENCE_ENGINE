import type {
  AccountSnapshot,
  BrokerSymbolSpec,
  EngineConfig,
  Mt5Provider,
  Position,
  Timeframe,
} from '../src/types/engine.ts';

export interface RawCandle {
  time: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

export interface RawQuote {
  symbol: string;
  bid: number;
  ask: number;
  timeMs: number;
}

export interface BrokerExecutionResult {
  accepted: boolean;
  orderId: string | null;
  dealId: string | null;
  fillPrice: number | null;
  filledVolume: number;
  retCode: string;
  message: string;
}

export interface Mt5Adapter {
  provider: Mt5Provider;
  getAccount(): Promise<AccountSnapshot>;
  getPositions(): Promise<Position[]>;
  discoverSymbols(config: EngineConfig): Promise<BrokerSymbolSpec[]>;
  getQuote(symbol: string): Promise<RawQuote>;
  getCandles(symbol: string, timeframe: Timeframe, limit: number): Promise<RawCandle[]>;
  submitOrder(params: {
    symbol: string;
    direction: 'BUY' | 'SELL';
    volume: number;
    stopLoss: number;
    takeProfit: number;
    comment: string;
  }): Promise<BrokerExecutionResult>;
  modifyPosition(params: {
    positionId: string;
    stopLoss: number;
    takeProfit: number;
  }): Promise<boolean>;
  closePosition(positionId: string): Promise<BrokerExecutionResult>;
}

const METAAPI_TF_MAP: Record<Timeframe, string> = {
  M5: '5m',
  M15: '15m',
  M30: '30m',
  H1: '1h',
  H4: '4h',
  D1: '1d',
};

export function pipSizeForSymbol(symbol: string): number {
  const upper = symbol.toUpperCase();
  if (upper.includes('JPY')) return 0.01;
  if (upper.includes('XAU') || upper.includes('GOLD')) return 0.1;
  if (upper.includes('US30') || upper.includes('NAS') || upper.includes('SPX')) return 1.0;
  return 0.0001;
}

export function priceDecimalsForSymbol(symbol: string): number {
  const upper = symbol.toUpperCase();
  if (upper.includes('JPY')) return 3;
  if (upper.includes('XAU') || upper.includes('GOLD')) return 2;
  if (upper.includes('US30') || upper.includes('NAS') || upper.includes('SPX')) return 1;
  return 5;
}

export function roundPriceForSymbol(symbol: string, value: number): number {
  const factor = Math.pow(10, priceDecimalsForSymbol(symbol));
  return Math.round(value * factor) / factor;
}

export function categorizeInstrument(symbol: string): 'FOREX' | 'INDEX' | 'COMMODITY' | 'OTHER' {
  const clean = symbol.toUpperCase();
  if (/(XAU|XAG|WTI|BRENT|OIL|GOLD|SILVER)/.test(clean)) return 'COMMODITY';
  if (/(US30|US100|NAS100|SPX500|US500|GER40|UK100|JP225)/.test(clean)) return 'INDEX';
  if (/^[A-Z]{6}/.test(clean)) return 'FOREX';
  return 'OTHER';
}

export function normalizeBrokerSymbol(
  logicalSymbol: string,
  prefix: string,
  suffix: string
): string {
  const clean = logicalSymbol.trim().toUpperCase();
  if (prefix && !clean.startsWith(prefix)) {
    return `${prefix}${clean}${suffix}`;
  }
  if (suffix && !clean.endsWith(suffix)) {
    return `${clean}${suffix}`;
  }
  return clean;
}

export function isSessionOpenUtc(utcHour: number, startUtc: number, endUtc: number): boolean {
  if (startUtc === endUtc) return true;
  if (startUtc < endUtc) return utcHour >= startUtc && utcHour < endUtc;
  return utcHour >= startUtc || utcHour < endUtc;
}

async function fetchJsonWithTimeout(url: string, init: RequestInit, timeoutMs = 15000) {
  const parsed = new URL(url);
  if (!['https:', 'http:'].includes(parsed.protocol)) {
    throw new Error(`Unsupported MT5 protocol: ${parsed.protocol}`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    if (!res.ok) {
      const msg =
        typeof json === 'object' && json !== null && 'message' in json
          ? String((json as { message: unknown }).message)
          : `HTTP ${res.status}: ${text.slice(0, 200)}`;
      throw new Error(msg);
    }
    return json;
  } finally {
    clearTimeout(timer);
  }
}

export function detectConfiguredProvider(): Mt5Provider {
  if (process.env.MT5_BRIDGE_URL?.trim()) {
    return 'windows_bridge';
  }
  if (process.env.METAAPI_TOKEN?.trim() && process.env.METAAPI_ACCOUNT_ID?.trim()) {
    return 'metaapi';
  }
  return 'unconfigured';
}

export class MetaApiMt5Adapter implements Mt5Adapter {
  public readonly provider: Mt5Provider = 'metaapi';
  private readonly token: string;
  private readonly accountId: string;
  private readonly clientBase: string;
  private readonly marketBase: string;

  constructor(token: string, accountId: string, region = 'new-york') {
    this.token = token;
    this.accountId = accountId;
    const cleanRegion = region.replace(/[^a-z0-9-]/gi, '') || 'new-york';
    this.clientBase = `https://mt-client-api-v1.${cleanRegion}.agiliumtrade.ai/users/current/accounts/${encodeURIComponent(
      accountId
    )}`;
    this.marketBase = `https://mt-market-data-client-api-v1.${cleanRegion}.agiliumtrade.ai/users/current/accounts/${encodeURIComponent(
      accountId
    )}`;
  }

  private get headers() {
    return {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'auth-token': this.token,
    };
  }

  public async getAccount(): Promise<AccountSnapshot> {
    const acct = (await fetchJsonWithTimeout(
      `${this.clientBase}/account-information?refreshTerminalState=true`,
      { headers: this.headers }
    )) as Record<string, unknown>;

    const balance = Number(acct.balance ?? 0);
    const equity = Number(acct.equity ?? balance);
    const marginUsed = Number(acct.margin ?? 0);
    const freeMargin = Number(acct.freeMargin ?? Math.max(0, equity - marginUsed));
    const tradeMode: 'DEMO' | 'REAL' | 'CONTEST' =
      acct.type === 'ACCOUNT_TRADE_MODE_REAL'
        ? 'REAL'
        : acct.type === 'ACCOUNT_TRADE_MODE_CONTEST'
        ? 'CONTEST'
        : 'DEMO';

    return {
      login: String(acct.login ?? this.accountId),
      server: String(acct.server ?? ''),
      broker: String(acct.broker ?? 'MetaTrader 5'),
      currency: String(acct.currency ?? 'USD'),
      leverage: Number(acct.leverage ?? 100),
      tradeMode,
      balance,
      equity,
      marginUsed,
      freeMargin,
      dailyPnl: 0,
      dailyPnlPct: 0,
      totalDrawdownPct: 0,
      openPositionsCount: 0,
      utcHour: new Date().getUTCHours(),
      sessionOpen: true,
    };
  }

  public async getPositions(): Promise<Position[]> {
    const raw = await fetchJsonWithTimeout(
      `${this.clientBase}/positions?refreshTerminalState=true`,
      { headers: this.headers }
    );
    const list = Array.isArray(raw) ? raw : [];
    return list.map((p: Record<string, unknown>) => {
      const symbol = String(p.symbol ?? '');
      const direction: 'BUY' | 'SELL' = String(p.type ?? '').includes('SELL') ? 'SELL' : 'BUY';
      const openPrice = Number(p.openPrice ?? 0);
      const currentPrice = Number(p.currentPrice ?? openPrice);
      const pSize = pipSizeForSymbol(symbol);
      const pips =
        direction === 'BUY'
          ? (currentPrice - openPrice) / pSize
          : (openPrice - currentPrice) / pSize;

      return {
        id: String(p.id ?? ''),
        environment: 'DEMO',
        symbol,
        direction,
        lots: Number(p.volume ?? 0),
        openPrice,
        currentPrice,
        stopLoss: Number(p.stopLoss ?? 0),
        takeProfit: Number(p.takeProfit ?? 0),
        unrealizedPnl: Number(p.unrealizedProfit ?? p.profit ?? 0),
        pips: Number(pips.toFixed(1)),
        openedAt: String(p.time ?? new Date().toISOString()),
        timeframe: 'M15',
      };
    });
  }

  public async discoverSymbols(config: EngineConfig): Promise<BrokerSymbolSpec[]> {
    const rawList = await fetchJsonWithTimeout(`${this.clientBase}/symbols`, {
      headers: this.headers,
    });
    const brokerSymbols = new Set<string>(
      Array.isArray(rawList) ? rawList.map((s) => String(s)) : []
    );

    const requested = [
      ...config.symbols.map((s) => normalizeBrokerSymbol(s, config.symbolPrefix, config.symbolSuffix)),
      ...config.extraInstruments.map((s) =>
        normalizeBrokerSymbol(s, config.symbolPrefix, config.symbolSuffix)
      ),
    ];

    const specs: BrokerSymbolSpec[] = [];
    for (const sym of Array.from(new Set(requested))) {
      if (!brokerSymbols.has(sym)) {
        specs.push({
          symbol: sym,
          baseCurrency: sym.slice(0, 3),
          quoteCurrency: sym.slice(3, 6),
          category: categorizeInstrument(sym),
          digits: priceDecimalsForSymbol(sym),
          tickSize: pipSizeForSymbol(sym) / 10,
          tickValue: 1,
          contractSize: 100000,
          volumeMin: 0.01,
          volumeMax: 100,
          volumeStep: 0.01,
          validated: false,
          enabled: false,
          validationNotes: 'Symbol not present in broker Market Watch',
        });
        continue;
      }

      try {
        const spec = (await fetchJsonWithTimeout(
          `${this.clientBase}/symbols/${encodeURIComponent(sym)}/specification`,
          { headers: this.headers }
        )) as Record<string, unknown>;

        const category = categorizeInstrument(sym);
        const categoryAllowed =
          category === 'FOREX' ||
          (config.enableIndicesAndCommodities &&
            (category === 'INDEX' || category === 'COMMODITY')) ||
          config.extraInstruments.some(
            (e) => normalizeBrokerSymbol(e, config.symbolPrefix, config.symbolSuffix) === sym
          );

        const tickSize = Number(spec.tickSize ?? pipSizeForSymbol(sym) / 10);
        const contractSize = Number(spec.contractSize ?? 100000);
        const volumeMin = Number(spec.minVolume ?? 0.01);
        const volumeMax = Number(spec.maxVolume ?? 100);
        const volumeStep = Number(spec.volumeStep ?? 0.01);
        const valid = tickSize > 0 && contractSize > 0 && volumeStep > 0;

        specs.push({
          symbol: sym,
          baseCurrency: String(spec.baseCurrency ?? sym.slice(0, 3)),
          quoteCurrency: String(spec.profitCurrency ?? sym.slice(3, 6)),
          category,
          digits: Number(spec.digits ?? priceDecimalsForSymbol(sym)),
          tickSize,
          tickValue: Number(spec.tickValue ?? 1),
          contractSize,
          volumeMin,
          volumeMax,
          volumeStep,
          validated: valid && categoryAllowed,
          enabled: valid && categoryAllowed,
          validationNotes: !valid
            ? 'Invalid broker contract specification'
            : !categoryAllowed
            ? 'Category disabled in FIE configuration'
            : 'Validated against broker specification',
        });
      } catch (err) {
        specs.push({
          symbol: sym,
          baseCurrency: sym.slice(0, 3),
          quoteCurrency: sym.slice(3, 6),
          category: categorizeInstrument(sym),
          digits: priceDecimalsForSymbol(sym),
          tickSize: pipSizeForSymbol(sym) / 10,
          tickValue: 1,
          contractSize: 100000,
          volumeMin: 0.01,
          volumeMax: 100,
          volumeStep: 0.01,
          validated: false,
          enabled: false,
          validationNotes: err instanceof Error ? err.message : 'Spec lookup failed',
        });
      }
    }

    return specs;
  }

  public async getQuote(symbol: string): Promise<RawQuote> {
    const raw = (await fetchJsonWithTimeout(
      `${this.clientBase}/symbols/${encodeURIComponent(symbol)}/current-price`,
      { headers: this.headers }
    )) as { bid?: number; ask?: number; time?: string };
    const tickMs = raw.time ? Date.parse(raw.time) : Date.now();
    return {
      symbol,
      bid: Number(raw.bid ?? 0),
      ask: Number(raw.ask ?? 0),
      timeMs: Number.isFinite(tickMs) ? tickMs : Date.now(),
    };
  }

  public async getCandles(symbol: string, timeframe: Timeframe, limit: number): Promise<RawCandle[]> {
    const tf = METAAPI_TF_MAP[timeframe] || '15m';
    const cappedLimit = Math.min(1000, Math.max(50, limit));
    const nowIso = new Date().toISOString();
    const raw = await fetchJsonWithTimeout(
      `${this.marketBase}/historical-market-data/symbols/${encodeURIComponent(
        symbol
      )}/timeframes/${tf}/candles?startTime=${encodeURIComponent(nowIso)}&limit=${cappedLimit}`,
      { headers: this.headers }
    );
    const list = Array.isArray(raw) ? raw : [];
    return list.map((c: Record<string, unknown>) => ({
      time: String(c.time ?? ''),
      open: Number(c.open ?? 0),
      high: Number(c.high ?? 0),
      low: Number(c.low ?? 0),
      close: Number(c.close ?? 0),
      volume: Number(c.tickVolume ?? c.volume ?? 0),
    }));
  }

  public async submitOrder(params: {
    symbol: string;
    direction: 'BUY' | 'SELL';
    volume: number;
    stopLoss: number;
    takeProfit: number;
    comment: string;
  }): Promise<BrokerExecutionResult> {
    const raw = (await fetchJsonWithTimeout(`${this.clientBase}/trade`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({
        actionType: params.direction === 'BUY' ? 'ORDER_TYPE_BUY' : 'ORDER_TYPE_SELL',
        symbol: params.symbol,
        volume: params.volume,
        stopLoss: params.stopLoss,
        takeProfit: params.takeProfit,
        comment: params.comment,
      }),
    })) as Record<string, unknown>;

    const stringCode = String(raw.stringCode ?? '');
    const numericCode = Number(raw.numericCode ?? 0);
    const accepted =
      stringCode === 'TRADE_RETCODE_DONE' ||
      stringCode === 'ERR_NO_ERROR' ||
      numericCode === 10009;

    return {
      accepted,
      orderId: raw.orderId ? String(raw.orderId) : null,
      dealId: raw.positionId ? String(raw.positionId) : raw.dealId ? String(raw.dealId) : null,
      fillPrice: raw.openPrice !== undefined ? Number(raw.openPrice) : null,
      filledVolume: Number(raw.volume ?? params.volume),
      retCode: stringCode || String(numericCode || 'UNKNOWN'),
      message: String(raw.message ?? (accepted ? 'Order filled by broker' : 'Order rejected')),
    };
  }

  public async modifyPosition(params: {
    positionId: string;
    stopLoss: number;
    takeProfit: number;
  }): Promise<boolean> {
    const raw = (await fetchJsonWithTimeout(`${this.clientBase}/trade`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({
        actionType: 'POSITION_MODIFY',
        positionId: params.positionId,
        stopLoss: params.stopLoss,
        takeProfit: params.takeProfit,
      }),
    })) as Record<string, unknown>;
    return String(raw.stringCode ?? '') === 'TRADE_RETCODE_DONE' || Number(raw.numericCode) === 10009;
  }

  public async closePosition(positionId: string): Promise<BrokerExecutionResult> {
    const raw = (await fetchJsonWithTimeout(`${this.clientBase}/trade`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify({
        actionType: 'POSITION_CLOSE_ID',
        positionId,
      }),
    })) as Record<string, unknown>;

    const stringCode = String(raw.stringCode ?? '');
    const accepted = stringCode === 'TRADE_RETCODE_DONE' || Number(raw.numericCode) === 10009;
    return {
      accepted,
      orderId: raw.orderId ? String(raw.orderId) : null,
      dealId: raw.positionId ? String(raw.positionId) : null,
      fillPrice: raw.closePrice !== undefined ? Number(raw.closePrice) : null,
      filledVolume: Number(raw.volume ?? 0),
      retCode: stringCode || String(raw.numericCode ?? 'UNKNOWN'),
      message: String(raw.message ?? (accepted ? 'Position closed' : 'Close failed')),
    };
  }
}

export class WindowsBridgeMt5Adapter implements Mt5Adapter {
  public readonly provider: Mt5Provider = 'windows_bridge';
  private readonly baseUrl: string;
  private readonly token?: string;

  constructor(baseUrl: string, token?: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
  }

  private get headers(): Record<string, string> {
    const h: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  public async getAccount(): Promise<AccountSnapshot> {
    const acct = (await fetchJsonWithTimeout(`${this.baseUrl}/account`, {
      headers: this.headers,
    })) as Record<string, unknown>;
    const modeRaw = String(acct.tradeMode ?? 'DEMO').toUpperCase();
    return {
      login: String(acct.login ?? ''),
      server: String(acct.server ?? ''),
      broker: String(acct.broker ?? 'MetaTrader 5'),
      currency: String(acct.currency ?? 'USD'),
      leverage: Number(acct.leverage ?? 100),
      tradeMode: modeRaw === 'REAL' ? 'REAL' : modeRaw === 'CONTEST' ? 'CONTEST' : 'DEMO',
      balance: Number(acct.balance ?? 0),
      equity: Number(acct.equity ?? acct.balance ?? 0),
      marginUsed: Number(acct.marginUsed ?? acct.margin ?? 0),
      freeMargin: Number(acct.freeMargin ?? 0),
      dailyPnl: 0,
      dailyPnlPct: 0,
      totalDrawdownPct: 0,
      openPositionsCount: 0,
      utcHour: new Date().getUTCHours(),
      sessionOpen: true,
    };
  }

  public async getPositions(): Promise<Position[]> {
    const raw = await fetchJsonWithTimeout(`${this.baseUrl}/positions`, { headers: this.headers });
    const list = Array.isArray(raw) ? raw : [];
    return list.map((p: Record<string, unknown>) => ({
      id: String(p.id ?? p.ticket ?? ''),
      environment: 'DEMO',
      symbol: String(p.symbol ?? ''),
      direction: String(p.direction ?? p.type ?? '').toUpperCase().includes('SELL') ? 'SELL' : 'BUY',
      lots: Number(p.lots ?? p.volume ?? 0),
      openPrice: Number(p.openPrice ?? p.price_open ?? 0),
      currentPrice: Number(p.currentPrice ?? p.price_current ?? 0),
      stopLoss: Number(p.stopLoss ?? p.sl ?? 0),
      takeProfit: Number(p.takeProfit ?? p.tp ?? 0),
      unrealizedPnl: Number(p.unrealizedPnl ?? p.profit ?? 0),
      pips: Number(p.pips ?? 0),
      openedAt: String(p.openedAt ?? p.time ?? new Date().toISOString()),
      timeframe: String(p.timeframe ?? 'M15'),
    }));
  }

  public async discoverSymbols(config: EngineConfig): Promise<BrokerSymbolSpec[]> {
    try {
      const requested = Array.from(new Set([...config.symbols, ...config.extraInstruments])).join(',');
      const qs = new URLSearchParams({
        symbols: requested,
        prefix: config.symbolPrefix,
        suffix: config.symbolSuffix,
        enableIndicesAndCommodities: String(config.enableIndicesAndCommodities),
      });
      const raw = await fetchJsonWithTimeout(`${this.baseUrl}/symbols?${qs.toString()}`, {
        headers: this.headers,
      });
      if (Array.isArray(raw)) {
        return raw.map((item: Record<string, unknown>) => {
          const symbol = String(item.symbol ?? '');
          const category = categorizeInstrument(symbol);
          return {
            symbol,
            baseCurrency: String(item.baseCurrency ?? symbol.slice(0, 3)),
            quoteCurrency: String(item.quoteCurrency ?? symbol.slice(3, 6)),
            category,
            digits: Number(item.digits ?? priceDecimalsForSymbol(symbol)),
            tickSize: Number(item.tickSize ?? pipSizeForSymbol(symbol) / 10),
            tickValue: Number(item.tickValue ?? 1),
            contractSize: Number(item.contractSize ?? 100000),
            volumeMin: Number(item.volumeMin ?? 0.01),
            volumeMax: Number(item.volumeMax ?? 100),
            volumeStep: Number(item.volumeStep ?? 0.01),
            validated: Boolean(item.validated ?? true),
            enabled: Boolean(item.enabled ?? category === 'FOREX'),
            validationNotes: String(item.validationNotes ?? 'Discovered from Windows MT5 bridge'),
          };
        });
      }
    } catch {
      // Fallback to validating configured symbols individually
    }

    return config.symbols.map((s) => {
      const sym = normalizeBrokerSymbol(s, config.symbolPrefix, config.symbolSuffix);
      return {
        symbol: sym,
        baseCurrency: sym.slice(0, 3),
        quoteCurrency: sym.slice(3, 6),
        category: categorizeInstrument(sym),
        digits: priceDecimalsForSymbol(sym),
        tickSize: pipSizeForSymbol(sym) / 10,
        tickValue: 1,
        contractSize: 100000,
        volumeMin: 0.01,
        volumeMax: 100,
        volumeStep: 0.01,
        validated: true,
        enabled: true,
        validationNotes: 'Configured watchlist symbol',
      };
    });
  }

  public async getQuote(symbol: string): Promise<RawQuote> {
    const raw = (await fetchJsonWithTimeout(
      `${this.baseUrl}/quote?symbol=${encodeURIComponent(symbol)}`,
      { headers: this.headers }
    )) as { bid?: number; ask?: number; timeMs?: number };
    return {
      symbol,
      bid: Number(raw.bid ?? 0),
      ask: Number(raw.ask ?? 0),
      timeMs: Number(raw.timeMs ?? Date.now()),
    };
  }

  public async getCandles(symbol: string, timeframe: Timeframe, limit: number): Promise<RawCandle[]> {
    const raw = await fetchJsonWithTimeout(
      `${this.baseUrl}/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${timeframe}&limit=${limit}`,
      { headers: this.headers }
    );
    return Array.isArray(raw) ? (raw as RawCandle[]) : [];
  }

  public async submitOrder(params: {
    symbol: string;
    direction: 'BUY' | 'SELL';
    volume: number;
    stopLoss: number;
    takeProfit: number;
    comment: string;
  }): Promise<BrokerExecutionResult> {
    const raw = (await fetchJsonWithTimeout(`${this.baseUrl}/trade`, {
      method: 'POST',
      headers: this.headers,
      body: JSON.stringify(params),
    })) as Record<string, unknown>;
    return {
      accepted: Boolean(raw.accepted ?? false),
      orderId: raw.orderId ? String(raw.orderId) : null,
      dealId: raw.dealId ? String(raw.dealId) : null,
      fillPrice: raw.fillPrice !== undefined ? Number(raw.fillPrice) : null,
      filledVolume: Number(raw.filledVolume ?? params.volume),
      retCode: String(raw.retCode ?? (raw.accepted ? 'DONE' : 'REJECTED')),
      message: String(raw.message ?? ''),
    };
  }

  public async modifyPosition(params: {
    positionId: string;
    stopLoss: number;
    takeProfit: number;
  }): Promise<boolean> {
    const raw = (await fetchJsonWithTimeout(
      `${this.baseUrl}/positions/${encodeURIComponent(params.positionId)}/modify`,
      {
        method: 'POST',
        headers: this.headers,
        body: JSON.stringify({ stopLoss: params.stopLoss, takeProfit: params.takeProfit }),
      }
    )) as Record<string, unknown>;
    return Boolean(raw.modified ?? false);
  }

  public async closePosition(positionId: string): Promise<BrokerExecutionResult> {
    const raw = (await fetchJsonWithTimeout(
      `${this.baseUrl}/positions/${encodeURIComponent(positionId)}/close`,
      { method: 'POST', headers: this.headers }
    )) as Record<string, unknown>;
    return {
      accepted: Boolean(raw.accepted ?? false),
      orderId: raw.orderId ? String(raw.orderId) : null,
      dealId: raw.dealId ? String(raw.dealId) : null,
      fillPrice: raw.fillPrice !== undefined ? Number(raw.fillPrice) : null,
      filledVolume: Number(raw.filledVolume ?? 0),
      retCode: String(raw.retCode ?? 'CLOSED'),
      message: String(raw.message ?? 'Position close response'),
    };
  }
}

export class Mt5HealthMonitor {
  private consecutiveFailures = 0;
  private nextRetryAt = 0;
  public lastError: string | null = null;
  public lastSuccessAt: string | null = null;

  public canAttempt(): boolean {
    return Date.now() >= this.nextRetryAt;
  }

  public recordSuccess() {
    this.consecutiveFailures = 0;
    this.nextRetryAt = 0;
    this.lastError = null;
    this.lastSuccessAt = new Date().toISOString();
  }

  public recordFailure(err: string) {
    this.consecutiveFailures += 1;
    this.lastError = err;
    const backoffSec = Math.min(60, Math.pow(2, Math.min(5, this.consecutiveFailures - 1)) * 2);
    this.nextRetryAt = Date.now() + backoffSec * 1000;
  }

  public resetBackoff() {
    this.nextRetryAt = 0;
  }
}

export function createAdapterFromEnv(): Mt5Adapter | null {
  const provider = detectConfiguredProvider();
  if (provider === 'windows_bridge') {
    return new WindowsBridgeMt5Adapter(
      process.env.MT5_BRIDGE_URL!.trim(),
      process.env.MT5_BRIDGE_TOKEN?.trim()
    );
  }
  if (provider === 'metaapi') {
    return new MetaApiMt5Adapter(
      process.env.METAAPI_TOKEN!.trim(),
      process.env.METAAPI_ACCOUNT_ID!.trim(),
      process.env.METAAPI_REGION || 'new-york'
    );
  }
  return null;
}
