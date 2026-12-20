import { UNDERLYING_TOKENS } from "../../StrategyCreate/constants";

export const STRADDLE_AVERAGING_TYPE = "STRADDLE_AVERAGING" as const;

export const STRADDLE_DEFAULTS = {
  startTime: "09:20" as const,
  squareOffTime: "15:15",
  entryDropPoints: 20,
  initialLots: 1,
  quantityMultiplier: 2,
  maxDoublings: 3,
  singleEntryTarget: 50,
  averagedEntryTarget: 10,
} as const;

const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ANGEL_EXPIRY_REGEX =
  /^(0[1-9]|[12]\d|3[01])(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)(\d{4})$/;

const MONTH_INDEX: Record<string, number> = {
  JAN: 0,
  FEB: 1,
  MAR: 2,
  APR: 3,
  MAY: 4,
  JUN: 5,
  JUL: 6,
  AUG: 7,
  SEP: 8,
  OCT: 9,
  NOV: 10,
  DEC: 11,
};

export interface QuantityProgressionRow {
  entryNumber: number;
  additionalLotsPerLeg: number;
  cumulativeLotsPerLeg: number;
}

export interface QuantityProgressionResult {
  valid: boolean;
  error: string | null;
  maxTotalEntries: number;
  maxLotsPerLeg: number;
  maxCombinedLots: number;
  rows: QuantityProgressionRow[];
  truncated: boolean;
}

export interface StraddleFormInput {
  name?: string;
  symbol?: string;
  instrumentType?: string;
  mode?: string;
  tradeExpiry?: string;
  squareOffTime?: string;
  straddleEntryDropPoints?: string | number;
  straddleInitialLots?: string | number;
  straddleQuantityMultiplier?: string | number;
  straddleMaxDoublings?: string | number;
  straddleSingleEntryTarget?: string | number;
  straddleAveragedEntryTarget?: string | number;
}

export interface StraddleValidationResult {
  valid: boolean;
  errors: Record<string, string>;
  firstError: string | null;
}

export function parseStrictNumber(value: string | number | undefined): number {
  if (value === undefined || value === null) return Number.NaN;
  if (typeof value === "number") return value;
  const trimmed = value.trim();
  if (trimmed === "") return Number.NaN;
  return Number(trimmed);
}

export function isValidAngelExpiryFormat(expiry: string): boolean {
  const match = ANGEL_EXPIRY_REGEX.exec(expiry);
  if (!match) return false;
  const day = Number(match[1]);
  const month = MONTH_INDEX[match[2]!];
  const year = Number(match[3]);
  if (month === undefined) return false;
  const date = new Date(Date.UTC(year, month, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month &&
    date.getUTCDate() === day
  );
}

function parseHhMmToMinutes(value: string): number | null {
  const match = HHMM_REGEX.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * Computes the dynamic quantity progression for the preview table while
 * verifying safe integer bounds without imposing arbitrary trading caps.
 * Caps rendered rows at `maxDisplayRows` so unusually large `maxDoublings`
 * never freeze the browser DOM.
 */
export function computeQuantityProgression(
  rawInitialLots: string | number | undefined,
  rawMultiplier: string | number | undefined,
  rawMaxDoublings: string | number | undefined,
  maxDisplayRows = 16,
): QuantityProgressionResult {
  const initialLots = parseStrictNumber(rawInitialLots);
  const multiplier = parseStrictNumber(rawMultiplier);
  const maxDoublings = parseStrictNumber(rawMaxDoublings);

  const empty = (error: string): QuantityProgressionResult => ({
    valid: false,
    error,
    maxTotalEntries: 0,
    maxLotsPerLeg: 0,
    maxCombinedLots: 0,
    rows: [],
    truncated: false,
  });

  if (!Number.isSafeInteger(initialLots) || initialLots < 1) {
    return empty("Initial lots per leg must be a positive integer (>= 1).");
  }
  if (!Number.isSafeInteger(multiplier) || multiplier < 1) {
    return empty("Quantity multiplier must be a positive integer (>= 1).");
  }
  if (!Number.isSafeInteger(maxDoublings) || maxDoublings < 0) {
    return empty("Maximum doublings must be a non-negative integer (>= 0).");
  }

  const maxTotalEntries = maxDoublings + 1;
  if (!Number.isSafeInteger(maxTotalEntries)) {
    return empty("Maximum total entries exceeds safe integer limits.");
  }

  // Fast-path for multiplier === 1 so very large maxDoublings never loop forever
  if (multiplier === 1) {
    const totalLots = initialLots * maxTotalEntries;
    const combinedLots = totalLots * 2;
    if (!Number.isSafeInteger(totalLots) || !Number.isSafeInteger(combinedLots)) {
      return empty("Computed lot progression exceeds safe integer limits.");
    }
    const rows: QuantityProgressionRow[] = [];
    const displayCount = Math.min(maxTotalEntries, maxDisplayRows);
    for (let i = 0; i < displayCount; i++) {
      rows.push({
        entryNumber: i + 1,
        additionalLotsPerLeg: initialLots,
        cumulativeLotsPerLeg: initialLots * (i + 1),
      });
    }
    return {
      valid: true,
      error: null,
      maxTotalEntries,
      maxLotsPerLeg: totalLots,
      maxCombinedLots: combinedLots,
      rows,
      truncated: maxTotalEntries > maxDisplayRows,
    };
  }

  const rows: QuantityProgressionRow[] = [];
  let currentLots = initialLots;
  let cumulativeLots = initialLots;

  rows.push({
    entryNumber: 1,
    additionalLotsPerLeg: currentLots,
    cumulativeLotsPerLeg: cumulativeLots,
  });

  for (let i = 1; i <= maxDoublings; i++) {
    const nextLots = currentLots * multiplier;
    if (!Number.isSafeInteger(nextLots) || nextLots <= 0) {
      return empty("Computed lot progression exceeds safe integer limits.");
    }
    const nextCumulative = cumulativeLots + nextLots;
    if (!Number.isSafeInteger(nextCumulative) || nextCumulative <= 0) {
      return empty("Computed cumulative lots exceed safe integer limits.");
    }
    currentLots = nextLots;
    cumulativeLots = nextCumulative;
    if (rows.length < maxDisplayRows) {
      rows.push({
        entryNumber: i + 1,
        additionalLotsPerLeg: currentLots,
        cumulativeLotsPerLeg: cumulativeLots,
      });
    }
  }

  const maxCombinedLots = cumulativeLots * 2;
  if (!Number.isSafeInteger(maxCombinedLots)) {
    return empty("Combined CE + PE lots exceed safe integer limits.");
  }

  return {
    valid: true,
    error: null,
    maxTotalEntries,
    maxLotsPerLeg: cumulativeLots,
    maxCombinedLots,
    rows,
    truncated: maxTotalEntries > maxDisplayRows,
  };
}

/**
 * Mirrors the backend Zod validation schema in `straddle-averaging/config.ts`.
 * Never silently coerces invalid inputs to defaults.
 */
export function validateStraddleForm(
  form: StraddleFormInput,
): StraddleValidationResult {
  const errors: Record<string, string> = {};

  if (!form.name || !form.name.trim()) {
    errors.name = "Strategy name is required.";
  }

  if (form.symbol !== "NIFTY" && form.symbol !== "BANKNIFTY") {
    errors.symbol = "Underlying must be NIFTY or BANKNIFTY.";
  }

  if (form.instrumentType !== "OPTION") {
    errors.instrumentType = "Instrument type must be OPTION.";
  }

  if (form.mode && form.mode !== "PAPER") {
    errors.mode = "Only PAPER mode is supported.";
  }

  const expiry = (form.tradeExpiry || "").trim();
  if (!expiry || !isValidAngelExpiryFormat(expiry)) {
    errors.tradeExpiry =
      "Select a valid option expiry in DDMMMYYYY format (e.g. 18JUN2026).";
  }

  const squareOff = (form.squareOffTime || "").trim();
  const squareOffMins = parseHhMmToMinutes(squareOff);
  const startMins = parseHhMmToMinutes(STRADDLE_DEFAULTS.startTime)!; // 560
  const closeMins = parseHhMmToMinutes("15:30")!; // 930
  if (squareOffMins === null) {
    errors.squareOffTime = "Square-off time must be in HH:MM format (e.g. 15:15).";
  } else if (squareOffMins <= startMins) {
    errors.squareOffTime = "Square-off time must be after 09:20 IST.";
  } else if (squareOffMins > closeMins) {
    errors.squareOffTime = "Square-off time cannot be later than 15:30 IST.";
  }

  const entryDrop = parseStrictNumber(form.straddleEntryDropPoints);
  if (!Number.isFinite(entryDrop) || entryDrop <= 0) {
    errors.straddleEntryDropPoints = "Entry drop points must be a positive number.";
  }

  const singleTarget = parseStrictNumber(form.straddleSingleEntryTarget);
  if (!Number.isFinite(singleTarget) || singleTarget <= 0) {
    errors.straddleSingleEntryTarget =
      "Single-entry target points must be a positive number.";
  }

  const avgTarget = parseStrictNumber(form.straddleAveragedEntryTarget);
  if (!Number.isFinite(avgTarget) || avgTarget <= 0) {
    errors.straddleAveragedEntryTarget =
      "Averaged-entry target points must be a positive number.";
  }

  const initialLots = parseStrictNumber(form.straddleInitialLots);
  if (!Number.isSafeInteger(initialLots) || initialLots < 1) {
    errors.straddleInitialLots = "Initial lots per leg must be an integer >= 1.";
  }

  const multiplier = parseStrictNumber(form.straddleQuantityMultiplier);
  if (!Number.isSafeInteger(multiplier) || multiplier < 1) {
    errors.straddleQuantityMultiplier =
      "Quantity multiplier must be an integer >= 1.";
  }

  const maxDoublings = parseStrictNumber(form.straddleMaxDoublings);
  if (!Number.isSafeInteger(maxDoublings) || maxDoublings < 0) {
    errors.straddleMaxDoublings =
      "Maximum doublings must be an integer >= 0.";
  }

  if (
    !errors.straddleInitialLots &&
    !errors.straddleQuantityMultiplier &&
    !errors.straddleMaxDoublings
  ) {
    const progression = computeQuantityProgression(
      initialLots,
      multiplier,
      maxDoublings,
    );
    if (!progression.valid && progression.error) {
      errors.straddleMaxDoublings = progression.error;
    }
  }

  const firstError = Object.values(errors)[0] ?? null;
  return {
    valid: Object.keys(errors).length === 0,
    errors,
    firstError,
  };
}

/**
 * Builds the exact rules, trade, and risk payloads expected by backend
 * `straddleAveragingConfigSchema` (no extra or foreign strategy fields).
 */
export function buildStraddlePayloads(form: StraddleFormInput) {
  const symbol = form.symbol === "BANKNIFTY" ? "BANKNIFTY" : "NIFTY";
  const underlyingSpec = UNDERLYING_TOKENS[symbol];

  const rules = {
    type: STRADDLE_AVERAGING_TYPE,
    underlyingToken: underlyingSpec.token,
    underlyingExchange: "NSE" as const,
    underlyingExchangeType: 1 as const,
    startTime: STRADDLE_DEFAULTS.startTime,
    squareOffTime: (form.squareOffTime || "").trim(),
    entryDropPoints: parseStrictNumber(form.straddleEntryDropPoints),
    singleEntryTarget: parseStrictNumber(form.straddleSingleEntryTarget),
    averagedEntryTarget: parseStrictNumber(form.straddleAveragedEntryTarget),
  };

  const trade = {
    instrumentType: "OPTION" as const,
    exchange: "NFO" as const,
    exchangeType: 2 as const,
    expiry: (form.tradeExpiry || "").trim(),
    initialLots: parseStrictNumber(form.straddleInitialLots),
    quantityMultiplier: parseStrictNumber(form.straddleQuantityMultiplier),
    maxDoublings: parseStrictNumber(form.straddleMaxDoublings),
  };

  const risk = {};

  return { rules, trade, risk };
}

/**
 * Extracts saved STRADDLE_AVERAGING values for edit mode, strictly preserving
 * legitimate zero values (such as `maxDoublings: 0`) and custom parameters.
 */
export function prefillStraddleFormValues(existingStrategy: any) {
  const rules = existingStrategy?.rules || {};
  const trade = existingStrategy?.trade || {};

  return {
    name: existingStrategy?.name ?? "",
    symbol: (existingStrategy?.symbol === "BANKNIFTY" ? "BANKNIFTY" : "NIFTY") as "NIFTY" | "BANKNIFTY",
    instrumentType: "OPTION" as const,
    mode: "PAPER" as const,
    strategyType: STRADDLE_AVERAGING_TYPE,
    tradeExpiry: trade.expiry ?? "",
    squareOffTime: rules.squareOffTime ?? STRADDLE_DEFAULTS.squareOffTime,
    straddleEntryDropPoints:
      rules.entryDropPoints !== undefined ? String(rules.entryDropPoints) : String(STRADDLE_DEFAULTS.entryDropPoints),
    straddleSingleEntryTarget:
      rules.singleEntryTarget !== undefined ? String(rules.singleEntryTarget) : String(STRADDLE_DEFAULTS.singleEntryTarget),
    straddleAveragedEntryTarget:
      rules.averagedEntryTarget !== undefined ? String(rules.averagedEntryTarget) : String(STRADDLE_DEFAULTS.averagedEntryTarget),
    straddleInitialLots:
      trade.initialLots !== undefined ? String(trade.initialLots) : String(STRADDLE_DEFAULTS.initialLots),
    straddleQuantityMultiplier:
      trade.quantityMultiplier !== undefined ? String(trade.quantityMultiplier) : String(STRADDLE_DEFAULTS.quantityMultiplier),
    straddleMaxDoublings:
      trade.maxDoublings !== undefined ? String(trade.maxDoublings) : String(STRADDLE_DEFAULTS.maxDoublings),
  };
}

export function isStraddleActiveCyclePhase(phase?: unknown): boolean {
  return (
    phase === "INITIALIZING" ||
    phase === "OBSERVING" ||
    phase === "POSITION_OPEN" ||
    phase === "EXITING"
  );
}
