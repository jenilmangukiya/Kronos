/**
 * Provisional infrastructure safeguards for live option quote freshness and
 * CE/PE synchronization. Centralized here so they can be tuned based on live
 * Angel One feed telemetry without altering strategy trading rules.
 */
export const DEFAULT_MAX_QUOTE_AGE_MS = 5_000 as const;
export const DEFAULT_MAX_LEG_SKEW_MS = 5_000 as const;

export interface CapturedQuote {
  readonly token: string;
  readonly exchange: string;
  readonly ltp: number;
  /** Exchange timestamp in epoch ms decoded from Angel One binary packet. */
  readonly exchangeTimestamp: number;
  /** Local wall-clock receipt timestamp in epoch ms recorded on tick ingest. */
  readonly receivedAt: number;
  readonly sequenceNumber?: string;
}

export interface QuoteFreshnessConfig {
  maxQuoteAgeMs?: number;
  maxLegSkewMs?: number;
  /**
   * Optional lower-bound timestamp (e.g. 09:20:00 IST or post-reconnect /
   * post-restart cutoff) to reject stale pre-start or pre-reconnect quotes.
   */
  minAcceptedTimestampMs?: number | null;
}

export type QuoteFreshnessStatus =
  | "VALID"
  | "WAITING_FOR_QUOTES"
  | "INVALID_QUOTE"
  | "STALE_QUOTE"
  | "FUTURE_QUOTE"
  | "PRE_START_QUOTE"
  | "SKEW_EXCEEDED";

export interface SingleQuoteValidationResult {
  valid: boolean;
  status: QuoteFreshnessStatus;
  reason: string;
  quoteAgeMs: number | null;
}

export interface PairedQuoteValidationResult {
  valid: boolean;
  status: QuoteFreshnessStatus;
  reason: string;
  cePrice: number | null;
  pePrice: number | null;
  combinedPremium: number | null;
  ceAgeMs: number | null;
  peAgeMs: number | null;
  legSkewMs: number | null;
}

export function validateSingleQuote(params: {
  quote: CapturedQuote | null | undefined;
  expectedToken: string;
  expectedExchange: string;
  evaluationTimestampMs: number;
  config?: QuoteFreshnessConfig;
}): SingleQuoteValidationResult {
  const { quote, expectedToken, expectedExchange, evaluationTimestampMs } = params;
  const maxQuoteAgeMs = params.config?.maxQuoteAgeMs ?? DEFAULT_MAX_QUOTE_AGE_MS;
  const minAcceptedTimestampMs = params.config?.minAcceptedTimestampMs ?? null;

  if (!quote) {
    return {
      valid: false,
      status: "WAITING_FOR_QUOTES",
      reason: `Waiting for quote on token ${expectedToken}`,
      quoteAgeMs: null,
    };
  }

  if (quote.token !== expectedToken) {
    return {
      valid: false,
      status: "INVALID_QUOTE",
      reason: `Quote token ${quote.token} does not match expected token ${expectedToken}`,
      quoteAgeMs: null,
    };
  }

  if (quote.exchange !== expectedExchange) {
    return {
      valid: false,
      status: "INVALID_QUOTE",
      reason: `Quote exchange ${quote.exchange} does not match expected exchange ${expectedExchange}`,
      quoteAgeMs: null,
    };
  }

  if (!Number.isFinite(quote.ltp) || quote.ltp <= 0) {
    return {
      valid: false,
      status: "INVALID_QUOTE",
      reason: `Quote LTP (${quote.ltp}) for token ${expectedToken} is not a finite positive number`,
      quoteAgeMs: null,
    };
  }

  if (!Number.isFinite(quote.exchangeTimestamp) || quote.exchangeTimestamp <= 0) {
    return {
      valid: false,
      status: "INVALID_QUOTE",
      reason: `Quote for token ${expectedToken} is missing a valid exchangeTimestamp`,
      quoteAgeMs: null,
    };
  }

  if (!Number.isFinite(quote.receivedAt) || quote.receivedAt <= 0) {
    return {
      valid: false,
      status: "INVALID_QUOTE",
      reason: `Quote for token ${expectedToken} is missing a valid receivedAt timestamp`,
      quoteAgeMs: null,
    };
  }

  if (
    minAcceptedTimestampMs !== null &&
    (quote.exchangeTimestamp < minAcceptedTimestampMs ||
      quote.receivedAt < minAcceptedTimestampMs)
  ) {
    return {
      valid: false,
      status: "PRE_START_QUOTE",
      reason: `Quote for token ${expectedToken} predates minimum accepted timestamp`,
      quoteAgeMs: evaluationTimestampMs - quote.receivedAt,
    };
  }

  const receiptAgeMs = evaluationTimestampMs - quote.receivedAt;
  const exchangeAgeMs = evaluationTimestampMs - quote.exchangeTimestamp;

  // Reject future quotes (allow 1000ms clock skew tolerance between exchange and local clock).
  if (receiptAgeMs < -1000 || exchangeAgeMs < -1000) {
    return {
      valid: false,
      status: "FUTURE_QUOTE",
      reason: `Quote for token ${expectedToken} has a future timestamp relative to evaluation time`,
      quoteAgeMs: receiptAgeMs,
    };
  }

  if (receiptAgeMs > maxQuoteAgeMs || exchangeAgeMs > maxQuoteAgeMs) {
    return {
      valid: false,
      status: "STALE_QUOTE",
      reason: `Quote for token ${expectedToken} is stale (receiptAge=${receiptAgeMs}ms, exchangeAge=${exchangeAgeMs}ms, max=${maxQuoteAgeMs}ms)`,
      quoteAgeMs: Math.max(receiptAgeMs, exchangeAgeMs),
    };
  }

  return {
    valid: true,
    status: "VALID",
    reason: "Quote is fresh and valid",
    quoteAgeMs: Math.max(0, receiptAgeMs),
  };
}

export function validatePairedOptionQuotes(params: {
  ceQuote: CapturedQuote | null | undefined;
  peQuote: CapturedQuote | null | undefined;
  expectedCeToken: string;
  expectedPeToken: string;
  expectedExchange?: string;
  evaluationTimestampMs: number;
  config?: QuoteFreshnessConfig;
}): PairedQuoteValidationResult {
  const expectedExchange = params.expectedExchange ?? "NFO";
  const maxLegSkewMs = params.config?.maxLegSkewMs ?? DEFAULT_MAX_LEG_SKEW_MS;

  const ceCheck = validateSingleQuote({
    quote: params.ceQuote,
    expectedToken: params.expectedCeToken,
    expectedExchange,
    evaluationTimestampMs: params.evaluationTimestampMs,
    config: params.config,
  });

  if (!ceCheck.valid) {
    return {
      valid: false,
      status: ceCheck.status,
      reason: `CE invalid: ${ceCheck.reason}`,
      cePrice: null,
      pePrice: null,
      combinedPremium: null,
      ceAgeMs: ceCheck.quoteAgeMs,
      peAgeMs: null,
      legSkewMs: null,
    };
  }

  const peCheck = validateSingleQuote({
    quote: params.peQuote,
    expectedToken: params.expectedPeToken,
    expectedExchange,
    evaluationTimestampMs: params.evaluationTimestampMs,
    config: params.config,
  });

  if (!peCheck.valid) {
    return {
      valid: false,
      status: peCheck.status,
      reason: `PE invalid: ${peCheck.reason}`,
      cePrice: null,
      pePrice: null,
      combinedPremium: null,
      ceAgeMs: ceCheck.quoteAgeMs,
      peAgeMs: peCheck.quoteAgeMs,
      legSkewMs: null,
    };
  }

  const ce = params.ceQuote!;
  const pe = params.peQuote!;
  const exchangeSkewMs = Math.abs(ce.exchangeTimestamp - pe.exchangeTimestamp);
  const receiptSkewMs = Math.abs(ce.receivedAt - pe.receivedAt);
  const legSkewMs = Math.max(exchangeSkewMs, receiptSkewMs);

  if (legSkewMs > maxLegSkewMs) {
    return {
      valid: false,
      status: "SKEW_EXCEEDED",
      reason: `CE/PE quote timestamp skew (${legSkewMs}ms) exceeds max (${maxLegSkewMs}ms)`,
      cePrice: null,
      pePrice: null,
      combinedPremium: null,
      ceAgeMs: ceCheck.quoteAgeMs,
      peAgeMs: peCheck.quoteAgeMs,
      legSkewMs,
    };
  }

  const combinedPremium = ce.ltp + pe.ltp;
  if (!Number.isFinite(combinedPremium) || combinedPremium <= 0) {
    return {
      valid: false,
      status: "INVALID_QUOTE",
      reason: "Combined premium is non-finite or non-positive",
      cePrice: null,
      pePrice: null,
      combinedPremium: null,
      ceAgeMs: ceCheck.quoteAgeMs,
      peAgeMs: peCheck.quoteAgeMs,
      legSkewMs,
    };
  }

  return {
    valid: true,
    status: "VALID",
    reason: "CE and PE quotes are synchronized and fresh",
    cePrice: ce.ltp,
    pePrice: pe.ltp,
    combinedPremium,
    ceAgeMs: ceCheck.quoteAgeMs,
    peAgeMs: peCheck.quoteAgeMs,
    legSkewMs,
  };
}
