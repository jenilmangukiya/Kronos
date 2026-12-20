import { z } from "zod";

import { AppError } from "../../../../../errors/app-error.js";
import {
  STRADDLE_AVERAGING_STRATEGY_TYPE,
  SUPPORTED_STRADDLE_UNDERLYINGS,
  type StraddleAveragingConfig,
  type StraddleAveragingRules,
  type StraddleAveragingTrade,
  type StraddleUnderlyingSymbol,
} from "./types.js";

export const STRADDLE_START_TIME = "09:20" as const;
export const MARKET_CLOSE_TIME = "15:30" as const;

/**
 * PostgreSQL INT4 (Prisma `Int`) maximum value for PaperOrder.quantity and
 * PaperPosition.quantity. Exported for Phase 3 storage-limit enforcement.
 */
export const PRISMA_INT32_MAX = 2_147_483_647 as const;

export const DEFAULT_STRADDLE_RULES: Omit<
  StraddleAveragingRules,
  "underlyingToken"
> = {
  type: STRADDLE_AVERAGING_STRATEGY_TYPE,
  underlyingExchange: "NSE",
  underlyingExchangeType: 1,
  startTime: STRADDLE_START_TIME,
  squareOffTime: "15:15",
  entryDropPoints: 20,
  singleEntryTarget: 50,
  averagedEntryTarget: 10,
};

export const DEFAULT_STRADDLE_TRADE: Omit<StraddleAveragingTrade, "expiry"> = {
  instrumentType: "OPTION",
  exchange: "NFO",
  exchangeType: 2,
  initialLots: 1,
  quantityMultiplier: 2,
  maxDoublings: 3,
};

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

function parseHhMmToMinutes(value: string): number | null {
  const match = HHMM_REGEX.exec(value);
  if (!match) {
    return null;
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

export function isValidAngelExpiryFormat(expiry: string): boolean {
  const match = ANGEL_EXPIRY_REGEX.exec(expiry);
  if (!match) {
    return false;
  }

  const day = Number(match[1]);
  const month = MONTH_INDEX[match[2]!];
  const year = Number(match[3]);
  if (month === undefined) {
    return false;
  }

  const date = new Date(Date.UTC(year, month, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month &&
    date.getUTCDate() === day
  );
}

/**
 * Verifies that every scheduled entry lot count and cumulative total lots
 * remain finite, positive, safe integers without introducing an arbitrary cap
 * on `maxDoublings`.
 */
export function areLotProgressionsSafe(
  initialLots: number,
  quantityMultiplier: number,
  maxDoublings: number,
): boolean {
  if (
    !Number.isSafeInteger(initialLots) ||
    initialLots < 1 ||
    !Number.isSafeInteger(quantityMultiplier) ||
    quantityMultiplier < 1 ||
    !Number.isSafeInteger(maxDoublings) ||
    maxDoublings < 0
  ) {
    return false;
  }

  if (quantityMultiplier === 1) {
    const totalEntries = maxDoublings + 1;
    if (!Number.isSafeInteger(totalEntries)) {
      return false;
    }
    const totalLots = initialLots * totalEntries;
    return Number.isSafeInteger(totalLots) && totalLots > 0;
  }

  // For multiplier >= 2, entryLots grows exponentially; check iteratively so
  // large maxDoublings fail fast on overflow instead of looping forever.
  let currentLots = initialLots;
  let totalLots = initialLots;

  for (let i = 1; i <= maxDoublings; i++) {
    const nextLots = currentLots * quantityMultiplier;
    if (!Number.isSafeInteger(nextLots) || nextLots <= 0) {
      return false;
    }
    const nextTotal = totalLots + nextLots;
    if (!Number.isSafeInteger(nextTotal) || nextTotal <= 0) {
      return false;
    }
    currentLots = nextLots;
    totalLots = nextTotal;
  }

  return true;
}

const finitePositiveNumberSchema = z
  .number()
  .refine((v) => Number.isFinite(v) && v > 0, {
    message: "Must be a finite positive number",
  });

const positiveSafeIntSchema = z
  .number()
  .refine((v) => Number.isSafeInteger(v) && v >= 1, {
    message: "Must be a positive safe integer",
  });

const nonNegativeSafeIntSchema = z
  .number()
  .refine((v) => Number.isSafeInteger(v) && v >= 0, {
    message: "Must be a non-negative safe integer",
  });

export const straddleAveragingRulesSchema = z
  .object({
    type: z.literal(STRADDLE_AVERAGING_STRATEGY_TYPE),
    underlyingToken: z.string().min(1),
    underlyingExchange: z.literal("NSE"),
    underlyingExchangeType: z.literal(1),
    startTime: z.literal(STRADDLE_START_TIME),
    squareOffTime: z
      .string()
      .regex(HHMM_REGEX, "Square-off time must be in HH:MM format"),
    entryDropPoints: finitePositiveNumberSchema,
    singleEntryTarget: finitePositiveNumberSchema,
    averagedEntryTarget: finitePositiveNumberSchema,
  })
  .strict()
  .superRefine((rules, ctx) => {
    const startMinutes = parseHhMmToMinutes(STRADDLE_START_TIME)!;
    const closeMinutes = parseHhMmToMinutes(MARKET_CLOSE_TIME)!;
    const squareOffMinutes = parseHhMmToMinutes(rules.squareOffTime);

    if (squareOffMinutes === null) {
      return;
    }

    if (squareOffMinutes <= startMinutes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["squareOffTime"],
        message: `Square-off time must be after ${STRADDLE_START_TIME} IST`,
      });
    }

    if (squareOffMinutes > closeMinutes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["squareOffTime"],
        message: `Square-off time cannot be later than ${MARKET_CLOSE_TIME} IST`,
      });
    }
  });

export const straddleAveragingTradeSchema = z
  .object({
    instrumentType: z.literal("OPTION"),
    exchange: z.literal("NFO"),
    exchangeType: z.literal(2),
    expiry: z
      .string()
      .refine(isValidAngelExpiryFormat, {
        message: "Expiry must be a valid date in DDMMMYYYY format (e.g. 18JUN2026)",
      }),
    initialLots: positiveSafeIntSchema,
    quantityMultiplier: positiveSafeIntSchema,
    maxDoublings: nonNegativeSafeIntSchema,
  })
  .strict()
  .superRefine((trade, ctx) => {
    if (
      !areLotProgressionsSafe(
        trade.initialLots,
        trade.quantityMultiplier,
        trade.maxDoublings,
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["maxDoublings"],
        message:
          "Computed lot progression exceeds safe integer limits",
      });
    }
  });

export const straddleAveragingRiskSchema = z.object({}).strict();

export const straddleAveragingConfigSchema = z
  .object({
    name: z.string().trim().min(1, "Strategy name is required"),
    symbol: z.enum(["NIFTY", "BANKNIFTY"]),
    instrumentType: z.literal("OPTION"),
    rules: straddleAveragingRulesSchema,
    trade: straddleAveragingTradeSchema,
    risk: straddleAveragingRiskSchema.default({}),
  })
  .superRefine((cfg, ctx) => {
    const spec = SUPPORTED_STRADDLE_UNDERLYINGS[cfg.symbol as StraddleUnderlyingSymbol];
    if (cfg.rules.underlyingToken !== spec.underlyingToken) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["rules", "underlyingToken"],
        message: `Underlying token for ${cfg.symbol} must be ${spec.underlyingToken}`,
      });
    }
    if (cfg.rules.underlyingExchange !== spec.underlyingExchange) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["rules", "underlyingExchange"],
        message: `Underlying exchange for ${cfg.symbol} must be ${spec.underlyingExchange}`,
      });
    }
    if (cfg.rules.underlyingExchangeType !== spec.underlyingExchangeType) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["rules", "underlyingExchangeType"],
        message: `Underlying exchangeType for ${cfg.symbol} must be ${spec.underlyingExchangeType}`,
      });
    }
  });

export function validateStraddleAveragingConfig(
  input: unknown,
): StraddleAveragingConfig {
  const parsed = straddleAveragingConfigSchema.safeParse(input);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    const path = firstIssue?.path?.length ? `${firstIssue.path.join(".")}: ` : "";
    throw new AppError(
      `${path}${firstIssue?.message ?? "Invalid STRADDLE_AVERAGING configuration"}`,
      400,
      "INVALID_STRATEGY_CONFIG",
    );
  }
  return parsed.data as StraddleAveragingConfig;
}
