export const STRADDLE_AVERAGING_STRATEGY_TYPE = "STRADDLE_AVERAGING" as const;

export type StraddleUnderlyingSymbol = "NIFTY" | "BANKNIFTY";

export interface SupportedUnderlyingSpec {
  readonly symbol: StraddleUnderlyingSymbol;
  readonly underlyingToken: string;
  readonly underlyingExchange: "NSE";
  readonly underlyingExchangeType: 1;
}

export const SUPPORTED_STRADDLE_UNDERLYINGS: Readonly<
  Record<StraddleUnderlyingSymbol, SupportedUnderlyingSpec>
> = {
  NIFTY: {
    symbol: "NIFTY",
    underlyingToken: "99926000",
    underlyingExchange: "NSE",
    underlyingExchangeType: 1,
  },
  BANKNIFTY: {
    symbol: "BANKNIFTY",
    underlyingToken: "99926009",
    underlyingExchange: "NSE",
    underlyingExchangeType: 1,
  },
};

export interface StraddleAveragingRules {
  type: typeof STRADDLE_AVERAGING_STRATEGY_TYPE;
  underlyingToken: string;
  underlyingExchange: "NSE";
  underlyingExchangeType: 1;
  startTime: "09:20";
  squareOffTime: string;
  entryDropPoints: number;
  singleEntryTarget: number;
  averagedEntryTarget: number;
}

export interface StraddleAveragingTrade {
  instrumentType: "OPTION";
  exchange: "NFO";
  exchangeType: 2;
  expiry: string;
  initialLots: number;
  quantityMultiplier: number;
  maxDoublings: number;
}

export type StraddleAveragingRisk = Record<string, never>;

export interface StraddleAveragingConfig {
  name: string;
  symbol: StraddleUnderlyingSymbol;
  instrumentType: "OPTION";
  rules: StraddleAveragingRules;
  trade: StraddleAveragingTrade;
  risk: StraddleAveragingRisk;
}

export interface OptionContractCandidate {
  token: string;
  symbol: string;
  strike: number;
  optionType: "CE" | "PE";
  expiry: string;
  lotSize: number;
}

export interface LockedOptionContract {
  token: string;
  symbol: string;
  optionType: "CE" | "PE";
}

export interface LockedStraddleContracts {
  strike: number;
  expiry: string;
  lotSize: number;
  ce: LockedOptionContract;
  pe: LockedOptionContract;
}

export type StraddleAveragingPhase =
  | "WAITING_FOR_START"
  | "INITIALIZING"
  | "OBSERVING"
  | "POSITION_OPEN"
  | "EXITING"
  | "COMPLETED"
  | "LATE_START_BLOCKED";

export type StraddleExitReason =
  | "TARGET"
  | "EOD_SQUARE_OFF"
  | "NO_ENTRY_EOD"
  | "MANUAL";

export interface StraddleEntryRecord {
  /** Deterministic caller-supplied execution identifier for duplicate protection. */
  executionId: string;
  entryNumber: number;
  lotsPerLeg: number;
  qtyPerLeg: number;
  cePrice: number;
  pePrice: number;
  combinedPrice: number;
  executedAtMs: number;
  ceOrderId?: string | null;
  peOrderId?: string | null;
}

export interface StraddleExitSummary {
  executionId: string;
  exitReason: "TARGET" | "EOD_SQUARE_OFF" | "MANUAL";
  qtyPerLeg: number;
  cePrice: number;
  pePrice: number;
  combinedPrice: number;
  ceOrderId: string;
  peOrderId: string;
  ceRealizedPnl: number;
  peRealizedPnl: number;
  totalRealizedPnl: number;
  executedAtMs: number;
}

/**
 * JSON-serializable runtime state persisted in Strategy.state.
 *
 * Values that can be derived deterministically from `entries` (entriesCount,
 * doublingsUsed, firstCombinedEntryPrice, lastEntryQtyPerLeg, totalLotsPerLeg,
 * totalQtyPerLeg, weightedAvgCombinedEntry, exitTarget) are computed via
 * `deriveStraddleMetrics()` to prevent state drift.
 */
export interface StraddleAveragingState {
  tradingDate: string | null;
  phase: StraddleAveragingPhase;
  lockedStrike: number | null;
  selectedExpiry: string | null;
  ceContract: LockedOptionContract | null;
  peContract: LockedOptionContract | null;
  lotSize: number | null;
  initialCombinedPremium: number | null;
  observationReference: number | null;
  entries: StraddleEntryRecord[];
  cePositionId: string | null;
  pePositionId: string | null;
  exitExecutionId: string | null;
  exitReason: StraddleExitReason | null;
  exitSummary?: StraddleExitSummary | null;
  completedAtMs: number | null;
  lateStartWarning: string | null;
}

export interface StraddleDerivedMetrics {
  entriesCount: number;
  doublingsUsed: number;
  firstCombinedEntryPrice: number | null;
  lastEntryQtyPerLeg: number | null;
  totalLotsPerLeg: number;
  totalQtyPerLeg: number;
  weightedAvgCombinedEntry: number | null;
  exitTarget: number | null;
}

export interface StraddleEvaluationInput {
  timestampMs: number;
  underlyingPrice?: number | null;
  cePrice?: number | null;
  pePrice?: number | null;
}

export type StraddleEngineDecision =
  | {
      type: "WAIT";
      reason: string;
    }
  | {
      type: "INITIALIZE";
      reason: string;
      underlyingPrice: number;
      timestampMs: number;
    }
  | {
      type: "BLOCK_LATE_INITIALIZATION";
      reason: string;
      timestampMs: number;
    }
  | {
      type: "RECOVERY_REQUIRED";
      reason: string;
      previousTradingDate: string;
      currentTradingDate: string;
      timestampMs: number;
    }
  | {
      type: "BUY_PAIR";
      reason: string;
      entryNumber: number;
      lotsPerLeg: number;
      qtyPerLeg: number;
      triggerThreshold: number;
      observedCePrice: number;
      observedPePrice: number;
      observedCombinedPremium: number;
      timestampMs: number;
    }
  | {
      type: "EXIT_PAIR";
      reason: "TARGET" | "EOD_SQUARE_OFF";
      qtyPerLeg: number;
      observedCePrice: number;
      observedPePrice: number;
      observedCombinedPremium: number;
      targetPremium: number | null;
      timestampMs: number;
    }
  | {
      type: "COMPLETE_DAY";
      reason: "NO_ENTRY_EOD";
      timestampMs: number;
    };

export interface ConfirmedInitialization {
  tradingDate: string;
  contracts: LockedStraddleContracts;
  cePrice: number;
  pePrice: number;
  timestampMs: number;
}

export interface ConfirmedPairedBuy {
  /** Deterministic caller-supplied execution identifier (e.g. `${strategyId}:${tradingDate}:BUY:${entryNumber}`). */
  executionId: string;
  cePrice: number;
  pePrice: number;
  ceQty: number;
  peQty: number;
  lotsPerLeg: number;
  cePositionId?: string | null;
  pePositionId?: string | null;
  executedAtMs: number;
}

export interface ConfirmedPairedExit {
  /** Deterministic caller-supplied execution identifier (e.g. `${strategyId}:${tradingDate}:EXIT:${exitReason}`). */
  executionId: string;
  cePrice: number;
  pePrice: number;
  ceQty: number;
  peQty: number;
  exitReason: "TARGET" | "EOD_SQUARE_OFF" | "MANUAL";
  executedAtMs: number;
}

export interface QuantityProgressionSummary {
  perEntryLots: number[];
  perEntryQuantities: number[];
  totalLotsPerLeg: number;
  totalQuantityPerLeg: number;
}
