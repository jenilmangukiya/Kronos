import { AppError } from "../../errors/app-error.js";
import type { ReplayCandle } from "./replay.types.js";

/**
 * Provisional per-broker minimum spacing between Angel One SmartAPI historical
 * `getCandleData` requests. Angel One SmartAPI enforces 3 req/sec (~333ms);
 * 400ms provides a safety margin without blocking unrelated broker accounts.
 * Completely independent of replay playback speed or `enablePlaybackDelay`.
 */
export const DEFAULT_HISTORICAL_MIN_SPACING_MS = 400 as const;
export const DEFAULT_HISTORICAL_MAX_RETRIES = 2 as const;
export const DEFAULT_HISTORICAL_BACKOFF_MS = [600, 1200] as const;
export const MAX_RETRY_AFTER_MS = 10_000 as const;
export const DEFAULT_REPLAY_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const DEFAULT_REPLAY_CACHE_MAX_ENTRIES = 500;

export type HistoricalFetchErrorKind =
  | "RATE_LIMITED"
  | "AUTH_ERROR"
  | "PERMISSION_DENIED"
  | "NETWORK_ERROR"
  | "PROVIDER_SERVER_ERROR"
  | "CANCELLED"
  | "FETCH_FAILED";

export interface ProviderErrorMetadata {
  httpStatus?: number | null;
  providerErrorCode?: string | null;
  retryAfterHeader?: string | null;
  networkCode?: string | null;
}

export class HistoricalFetchError extends AppError {
  readonly kind: HistoricalFetchErrorKind;
  readonly retryable: boolean;
  readonly httpStatus: number | null;
  readonly providerErrorCode: string | null;
  readonly retryAfterMs: number | null;
  readonly attempts: number;

  constructor(params: {
    kind: HistoricalFetchErrorKind;
    message: string;
    retryable: boolean;
    httpStatus?: number | null;
    providerErrorCode?: string | null;
    retryAfterMs?: number | null;
    attempts?: number;
  }) {
    const statusCode =
      params.kind === "AUTH_ERROR"
        ? 401
        : params.kind === "PERMISSION_DENIED"
          ? 403
          : params.kind === "RATE_LIMITED"
            ? 429
            : params.kind === "CANCELLED"
              ? 499
              : 502;
    const code = `HISTORICAL_${params.kind}`;
    super(params.message, statusCode, code);
    this.kind = params.kind;
    this.retryable = params.retryable;
    this.httpStatus = params.httpStatus ?? null;
    this.providerErrorCode = params.providerErrorCode ?? null;
    this.retryAfterMs = params.retryAfterMs ?? null;
    this.attempts = params.attempts ?? 1;
  }
}

const ANGEL_AUTH_ERROR_CODES = new Set([
  "AG8001",
  "AG8002",
  "AG8003",
  "AB8050",
  "AB8051",
  "AB1010",
  "AB1000",
]);

const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNABORTED",
  "ETIMEDOUT",
  "ECONNRESET",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
]);

export function parseRetryAfterMs(header: string | null | undefined): number | null {
  if (!header || typeof header !== "string") return null;
  const trimmed = header.trim();
  if (!trimmed) return null;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), MAX_RETRY_AFTER_MS);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    return Math.min(Math.max(0, delta), MAX_RETRY_AFTER_MS);
  }

  return null;
}

/**
 * Classifies a provider/transport error without blindly treating every HTTP 403
 * as rate limiting and without exposing secrets or auth headers.
 */
export function classifyHistoricalFetchError(
  error: unknown,
  attempts = 1,
): HistoricalFetchError {
  if (error instanceof HistoricalFetchError) {
    return error;
  }

  const errObj = (error && typeof error === "object" ? error : {}) as {
    message?: string;
    code?: string;
    statusCode?: number;
    providerMeta?: ProviderErrorMetadata;
    response?: {
      status?: number;
      data?: { message?: string; errorcode?: string };
      headers?: Record<string, string | undefined>;
    };
  };

  const meta: ProviderErrorMetadata = errObj.providerMeta ?? {
    httpStatus: errObj.response?.status ?? null,
    providerErrorCode: errObj.response?.data?.errorcode ?? null,
    retryAfterHeader: errObj.response?.headers?.["retry-after"] ?? null,
    networkCode: errObj.code ?? null,
  };

  const httpStatus = meta.httpStatus ?? null;
  const providerCode = meta.providerErrorCode?.toUpperCase() ?? null;
  const rawMessage =
    errObj.response?.data?.message ||
    errObj.message ||
    "Historical market data fetch failed";
  const lowerMsg = rawMessage.toLowerCase();
  const retryAfterMs = parseRetryAfterMs(meta.retryAfterHeader);

  // 1. Explicit authentication / expired session errors (NEVER retry)
  if (
    httpStatus === 401 ||
    (providerCode && ANGEL_AUTH_ERROR_CODES.has(providerCode)) ||
    lowerMsg.includes("invalid token") ||
    lowerMsg.includes("token expired") ||
    lowerMsg.includes("session expired") ||
    lowerMsg.includes("unauthorized")
  ) {
    return new HistoricalFetchError({
      kind: "AUTH_ERROR",
      message: `Historical data authentication failed (${providerCode || httpStatus || "AUTH"}): ${rawMessage}`,
      retryable: false,
      httpStatus,
      providerErrorCode: providerCode,
      attempts,
    });
  }

  // 2. Explicit rate-limit errors (HTTP 429 or explicit rate-limit wording)
  if (
    httpStatus === 429 ||
    lowerMsg.includes("rate limit") ||
    lowerMsg.includes("too many requests") ||
    lowerMsg.includes("access rate") ||
    lowerMsg.includes("exceeding access rate")
  ) {
    return new HistoricalFetchError({
      kind: "RATE_LIMITED",
      message: `Historical data provider rate-limited request (HTTP ${httpStatus ?? 429}): ${rawMessage}`,
      retryable: true,
      httpStatus,
      providerErrorCode: providerCode,
      retryAfterMs,
      attempts,
    });
  }

  // 3. HTTP 403 discrimination:
  //    - Permission / forbidden account errors -> NOT retryable
  //    - Angel One SmartAPI WAF/gateway burst throttle returns bare HTTP 403
  //      ("Request failed with status code 403" with no auth/permission errorcode) -> retryable rate-limit
  if (httpStatus === 403) {
    const isExplicitPermission =
      lowerMsg.includes("permission") ||
      lowerMsg.includes("not subscribed") ||
      lowerMsg.includes("account disabled") ||
      lowerMsg.includes("ip not whitelisted") ||
      lowerMsg.includes("forbidden") ||
      Boolean(providerCode && !providerCode.startsWith("AB1004"));

    if (isExplicitPermission) {
      return new HistoricalFetchError({
        kind: "PERMISSION_DENIED",
        message: `Historical data access denied (HTTP 403${providerCode ? `, ${providerCode}` : ""}): ${rawMessage}`,
        retryable: false,
        httpStatus,
        providerErrorCode: providerCode,
        attempts,
      });
    }

    return new HistoricalFetchError({
      kind: "RATE_LIMITED",
      message: `Historical data provider burst throttle (HTTP 403): ${rawMessage}`,
      retryable: true,
      httpStatus,
      providerErrorCode: providerCode,
      retryAfterMs,
      attempts,
    });
  }

  // 4. Provider server errors (5xx) -> retryable
  if (httpStatus !== null && httpStatus >= 500) {
    return new HistoricalFetchError({
      kind: "PROVIDER_SERVER_ERROR",
      message: `Historical data provider server error (HTTP ${httpStatus}): ${rawMessage}`,
      retryable: true,
      httpStatus,
      providerErrorCode: providerCode,
      retryAfterMs,
      attempts,
    });
  }

  // 5. Transient network / timeout errors -> retryable
  if (
    (meta.networkCode && RETRYABLE_NETWORK_CODES.has(meta.networkCode)) ||
    lowerMsg.includes("timeout") ||
    lowerMsg.includes("econnreset") ||
    lowerMsg.includes("socket hang up")
  ) {
    return new HistoricalFetchError({
      kind: "NETWORK_ERROR",
      message: `Historical data network error (${meta.networkCode || "NETWORK"}): ${rawMessage}`,
      retryable: true,
      httpStatus,
      providerErrorCode: providerCode,
      attempts,
    });
  }

  // 6. All other errors -> non-retryable fetch failure
  return new HistoricalFetchError({
    kind: "FETCH_FAILED",
    message: `Historical data fetch failed: ${rawMessage}`,
    retryable: false,
    httpStatus,
    providerErrorCode: providerCode,
    attempts,
  });
}

export interface BrokerThrottlerOptions {
  minSpacingMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Per-broker-account FIFO request spacer. Coordinates underlying, CE, PE, and
 * concurrent historical candle requests for the same broker account without
 * blocking unrelated broker accounts.
 */
export class BrokerRequestThrottler {
  private readonly minSpacingMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly chains = new Map<string, Promise<void>>();
  private readonly lastStartedAt = new Map<string, number>();

  constructor(options: BrokerThrottlerOptions = {}) {
    this.minSpacingMs = options.minSpacingMs ?? DEFAULT_HISTORICAL_MIN_SPACING_MS;
    this.now = options.now ?? (() => Date.now());
    this.sleep =
      options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async schedule<T>(
    brokerAccountId: string,
    fn: () => Promise<T>,
    isCancelled?: () => boolean,
  ): Promise<T> {
    const prev = this.chains.get(brokerAccountId) ?? Promise.resolve();
    let release!: () => void;
    const nextGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => nextGate);
    this.chains.set(brokerAccountId, chained);

    try {
      await prev;

      if (isCancelled?.()) {
        throw new HistoricalFetchError({
          kind: "CANCELLED",
          message: "Historical data fetch cancelled because replay session stopped or was replaced",
          retryable: false,
        });
      }

      const lastTs = this.lastStartedAt.get(brokerAccountId);
      if (lastTs !== undefined && this.minSpacingMs > 0) {
        const elapsed = this.now() - lastTs;
        const waitMs = this.minSpacingMs - elapsed;
        if (waitMs > 0) {
          await this.sleep(waitMs);
        }
      }

      if (isCancelled?.()) {
        throw new HistoricalFetchError({
          kind: "CANCELLED",
          message: "Historical data fetch cancelled because replay session stopped or was replaced",
          retryable: false,
        });
      }

      this.lastStartedAt.set(brokerAccountId, this.now());
      return await fn();
    } finally {
      release();
      if (this.chains.get(brokerAccountId) === chained) {
        this.chains.delete(brokerAccountId);
      }
    }
  }

  reset(): void {
    this.chains.clear();
    this.lastStartedAt.clear();
  }
}

export interface HistoricalCacheKey {
  brokerAccountId: string;
  source?: string;
  sourceAccountId?: string;
  userId?: string;
  exchange: string;
  token: string;
  interval: string;
  fromDate: string;
  toDate: string;
  contractIdentity?: string;
}

interface ReplayCacheEntry {
  candles: ReplayCandle[];
  cachedAtMs: number;
}

/**
 * In-memory historical candle cache for Market Replay reuse.
 * - Scoped by brokerAccountId, exchange, token, interval, date range, and contractIdentity.
 * - NEVER caches failed requests or empty/partial datasets.
 * - Returns cloned arrays so callers cannot mutate cached data.
 */
export class HistoricalReplayCache {
  private readonly store = new Map<string, ReplayCacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options?: {
    ttlMs?: number;
    maxEntries?: number;
    now?: () => number;
  }) {
    this.ttlMs = options?.ttlMs ?? DEFAULT_REPLAY_CACHE_TTL_MS;
    this.maxEntries = options?.maxEntries ?? DEFAULT_REPLAY_CACHE_MAX_ENTRIES;
    this.now = options?.now ?? (() => Date.now());
  }

  buildKey(k: HistoricalCacheKey): string {
    return [
      k.userId ?? "",
      k.source ?? "ANGEL_ONE",
      k.sourceAccountId ?? k.brokerAccountId,
      k.brokerAccountId,
      k.exchange,
      k.token,
      k.interval,
      k.fromDate,
      k.toDate,
      k.contractIdentity ?? "",
    ].join("|");
  }

  get(keySpec: HistoricalCacheKey): ReplayCandle[] | null {
    const key = this.buildKey(keySpec);
    const entry = this.store.get(key);
    if (!entry) return null;
    if (this.now() - entry.cachedAtMs > this.ttlMs) {
      this.store.delete(key);
      return null;
    }
    return entry.candles.map((c) => ({ ...c }));
  }

  set(keySpec: HistoricalCacheKey, candles: readonly ReplayCandle[]): void {
    if (!Array.isArray(candles) || candles.length === 0) {
      // Never cache empty/failed/partial datasets
      return;
    }
    const key = this.buildKey(keySpec);
    if (this.store.size >= this.maxEntries && !this.store.has(key)) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey !== undefined) {
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, {
      candles: candles.map((c) => ({ ...c })),
      cachedAtMs: this.now(),
    });
  }

  clear(): void {
    this.store.clear();
  }

  clearProvider(providerAccountId: string): void {
    for (const key of this.store.keys()) {
      if (key.includes(`|FYERS|${providerAccountId}|`)) this.store.delete(key);
    }
  }

  get size(): number {
    return this.store.size;
  }
}

export interface FetchWithRetryOptions {
  throttler: BrokerRequestThrottler;
  brokerAccountId: string;
  maxRetries?: number;
  backoffMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  isCancelled?: () => boolean;
}

export async function fetchHistoricalWithRetry<T>(
  fn: () => Promise<T>,
  options: FetchWithRetryOptions,
): Promise<T> {
  const maxRetries = options.maxRetries ?? DEFAULT_HISTORICAL_MAX_RETRIES;
  const backoffSchedule = options.backoffMs ?? DEFAULT_HISTORICAL_BACKOFF_MS;
  const sleep =
    options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  let attempt = 0;
  while (true) {
    if (options.isCancelled?.()) {
      throw new HistoricalFetchError({
        kind: "CANCELLED",
        message: "Historical data fetch cancelled because replay session stopped or was replaced",
        retryable: false,
        attempts: attempt,
      });
    }

    attempt++;
    try {
      const result = await options.throttler.schedule(
        options.brokerAccountId,
        fn,
        options.isCancelled,
      );
      if (options.isCancelled?.()) {
        throw new HistoricalFetchError({
          kind: "CANCELLED",
          message: "Historical data fetch cancelled after response arrived",
          retryable: false,
          attempts: attempt,
        });
      }
      return result;
    } catch (err) {
      const classified = classifyHistoricalFetchError(err, attempt);
      if (
        !classified.retryable ||
        attempt > maxRetries ||
        options.isCancelled?.()
      ) {
        throw classified;
      }

      const defaultWait =
        backoffSchedule[Math.min(attempt - 1, backoffSchedule.length - 1)] ??
        DEFAULT_HISTORICAL_BACKOFF_MS[DEFAULT_HISTORICAL_BACKOFF_MS.length - 1]!;
      const waitMs = classified.retryAfterMs ?? defaultWait;
      await sleep(waitMs);
    }
  }
}

export const historicalRequestThrottler = new BrokerRequestThrottler();
export const historicalReplayCache = new HistoricalReplayCache();
