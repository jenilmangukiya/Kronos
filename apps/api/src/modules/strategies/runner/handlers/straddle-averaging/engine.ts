import type {
  ConfirmedInitialization,
  ConfirmedPairedBuy,
  ConfirmedPairedExit,
  LockedStraddleContracts,
  OptionContractCandidate,
  QuantityProgressionSummary,
  StraddleAveragingConfig,
  StraddleAveragingRules,
  StraddleAveragingState,
  StraddleDerivedMetrics,
  StraddleEngineDecision,
  StraddleEntryRecord,
  StraddleEvaluationInput,
} from "./types.js";

const IST_OFFSET_MS = 330 * 60 * 1000; // UTC+05:30
const HHMM_REGEX = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * Centralized initialization window tolerance after 09:20:00 IST.
 * Default 59 seconds => 09:20:00 through 09:20:59 IST inclusive.
 */
export const DEFAULT_INITIALIZATION_WINDOW_SECONDS = 59 as const;

/**
 * Narrowly scoped floating-point comparison tolerance to absorb IEEE-754
 * representation artifacts (e.g. 280.1 - 20 = 260.09999999999997) without
 * affecting real tick differences (Indian options tick size is 0.05; 1e-9 is
 * seven orders of magnitude smaller).
 */
export const PRICE_COMPARISON_EPSILON = 1e-9 as const;

export interface IstDateParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hours: number; // 0-23
  minutes: number; // 0-59
  seconds: number; // 0-59
  tradingDate: string; // YYYY-MM-DD
  minutesOfDay: number; // 0-1439
  secondsOfDay: number; // 0-86399
}

export interface EvaluateTickOptions {
  initializationWindowSeconds?: number;
}

function assertValidTimestamp(timestampMs: number): void {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) {
    throw new Error("Timestamp must be a finite number (epoch ms)");
  }
}

function isValidPositivePrice(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function normalizeExecutionId(executionId: string): string {
  if (typeof executionId !== "string" || executionId.trim().length === 0) {
    throw new Error("Confirmed execution requires a non-empty deterministic executionId");
  }
  return executionId.trim();
}

export function isPriceLessThanOrEqual(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    throw new Error("Price comparison inputs must be finite numbers");
  }
  return a <= b + PRICE_COMPARISON_EPSILON;
}

export function isPriceGreaterThanOrEqual(a: number, b: number): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) {
    throw new Error("Price comparison inputs must be finite numbers");
  }
  return a + PRICE_COMPARISON_EPSILON >= b;
}

export function getIstDateParts(timestampMs: number): IstDateParts {
  assertValidTimestamp(timestampMs);
  const ist = new Date(timestampMs + IST_OFFSET_MS);

  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth() + 1;
  const day = ist.getUTCDate();
  const hours = ist.getUTCHours();
  const minutes = ist.getUTCMinutes();
  const seconds = ist.getUTCSeconds();

  const tradingDate = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const minutesOfDay = hours * 60 + minutes;
  const secondsOfDay = minutesOfDay * 60 + seconds;

  return {
    year,
    month,
    day,
    hours,
    minutes,
    seconds,
    tradingDate,
    minutesOfDay,
    secondsOfDay,
  };
}

export function getIstTradingDate(timestampMs: number): string {
  return getIstDateParts(timestampMs).tradingDate;
}

export function parseTimeToMinutes(hhmm: string): number {
  const match = HHMM_REGEX.exec(hhmm);
  if (!match) {
    throw new Error(`Invalid HH:MM time string: "${hhmm}"`);
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  return hours * 60 + minutes;
}

export function isBeforeStrategyStart(
  timestampMs: number,
  startTime = "09:20",
): boolean {
  const { minutesOfDay } = getIstDateParts(timestampMs);
  const startMinutes = parseTimeToMinutes(startTime);
  return minutesOfDay < startMinutes;
}

export function isWithinInitializationWindow(
  timestampMs: number,
  startTime = "09:20",
  windowSeconds: number = DEFAULT_INITIALIZATION_WINDOW_SECONDS,
): boolean {
  if (!Number.isSafeInteger(windowSeconds) || windowSeconds < 0) {
    throw new Error("initializationWindowSeconds must be a non-negative integer");
  }
  const { secondsOfDay } = getIstDateParts(timestampMs);
  const startSeconds = parseTimeToMinutes(startTime) * 60;
  return (
    secondsOfDay >= startSeconds &&
    secondsOfDay <= startSeconds + windowSeconds
  );
}

export function isAfterInitializationWindow(
  timestampMs: number,
  startTime = "09:20",
  windowSeconds: number = DEFAULT_INITIALIZATION_WINDOW_SECONDS,
): boolean {
  if (!Number.isSafeInteger(windowSeconds) || windowSeconds < 0) {
    throw new Error("initializationWindowSeconds must be a non-negative integer");
  }
  const { secondsOfDay } = getIstDateParts(timestampMs);
  const startSeconds = parseTimeToMinutes(startTime) * 60;
  return secondsOfDay > startSeconds + windowSeconds;
}

export function isAtOrAfterSquareOff(
  timestampMs: number,
  squareOffTime: string,
): boolean {
  const { minutesOfDay } = getIstDateParts(timestampMs);
  const squareOffMinutes = parseTimeToMinutes(squareOffTime);
  return minutesOfDay >= squareOffMinutes;
}

export function createInitialStraddleState(
  tradingDate: string | null = null,
): StraddleAveragingState {
  return {
    tradingDate,
    phase: "WAITING_FOR_START",
    lockedStrike: null,
    selectedExpiry: null,
    ceContract: null,
    peContract: null,
    lotSize: null,
    initialCombinedPremium: null,
    observationReference: null,
    entries: [],
    cePositionId: null,
    pePositionId: null,
    exitExecutionId: null,
    exitReason: null,
    completedAtMs: null,
    lateStartWarning: null,
  };
}

export function hasUnresolvedOpenPositions(
  state: StraddleAveragingState,
): boolean {
  if (state.phase === "POSITION_OPEN" || state.phase === "EXITING") {
    return true;
  }
  if (
    state.phase !== "COMPLETED" &&
    (state.cePositionId !== null || state.pePositionId !== null)
  ) {
    return true;
  }
  return false;
}

/**
 * Prepares runtime state for a trading date without auto-starting a cycle.
 * - Same trading date: returns state unchanged (completed dates remain completed).
 * - New trading date with unresolved open positions: preserves state unchanged.
 * - New trading date with no unresolved positions: returns fresh WAITING_FOR_START state.
 */
export function prepareStateForTradingDay(
  state: StraddleAveragingState,
  timestampMs: number,
): StraddleAveragingState {
  const today = getIstTradingDate(timestampMs);

  if (state.tradingDate === today) {
    return state;
  }

  if (hasUnresolvedOpenPositions(state)) {
    return state;
  }

  return createInitialStraddleState(today);
}

/**
 * Validates a manual user start action separately from runtime tick evaluation.
 * An already-initialized or already-running strategy for the current trading day
 * is never classified as a late start.
 */
export function evaluateManualStart(
  timestampMs: number,
  rules: Pick<StraddleAveragingRules, "startTime" | "squareOffTime">,
  currentState: StraddleAveragingState,
): {
  isLateStart: boolean;
  warning: string | null;
  nextState: StraddleAveragingState;
} {
  const parts = getIstDateParts(timestampMs);
  const prepared = prepareStateForTradingDay(currentState, timestampMs);

  // If already completed, observing, or holding positions (including unresolved
  // previous-day positions), preserve state without classifying as late start.
  if (
    prepared.phase === "COMPLETED" ||
    prepared.phase === "OBSERVING" ||
    prepared.phase === "POSITION_OPEN" ||
    prepared.phase === "EXITING"
  ) {
    return {
      isLateStart: false,
      warning: null,
      nextState: prepared,
    };
  }

  const startSeconds = parseTimeToMinutes(rules.startTime) * 60;
  if (parts.secondsOfDay > startSeconds) {
    const warning = `Strategy started after ${rules.startTime} IST (${String(parts.hours).padStart(2, "0")}:${String(parts.minutes).padStart(2, "0")}:${String(parts.seconds).padStart(2, "0")} IST). No historical 09:20 reference or executions will be fabricated.`;
    return {
      isLateStart: true,
      warning,
      nextState: {
        ...prepared,
        tradingDate: parts.tradingDate,
        phase: "LATE_START_BLOCKED",
        lateStartWarning: warning,
      },
    };
  }

  return {
    isLateStart: false,
    warning: null,
    nextState: {
      ...prepared,
      tradingDate: parts.tradingDate,
      phase: "WAITING_FOR_START",
      lateStartWarning: null,
    },
  };
}

/**
 * Selects the closest available strike that has both a valid CE and PE contract
 * for the requested expiry with distinct tokens and matching valid lot sizes.
 * Tie-breaker for equidistant strikes: selects the higher strike.
 */
export function selectAtmStraddleContracts(
  underlyingPrice: number,
  expiry: string,
  contracts: readonly OptionContractCandidate[],
): LockedStraddleContracts {
  if (!isValidPositivePrice(underlyingPrice)) {
    throw new Error("Underlying price must be a finite positive number");
  }

  if (!expiry || typeof expiry !== "string") {
    throw new Error("Expiry is required for ATM strike selection");
  }

  const byStrike = new Map<
    number,
    { ce?: OptionContractCandidate; pe?: OptionContractCandidate }
  >();

  for (const contract of contracts) {
    if (contract.expiry !== expiry) {
      continue;
    }
    if (
      !contract.token ||
      !contract.symbol ||
      !Number.isFinite(contract.strike) ||
      contract.strike <= 0 ||
      !Number.isSafeInteger(contract.lotSize) ||
      contract.lotSize < 1
    ) {
      continue;
    }

    const entry = byStrike.get(contract.strike) ?? {};
    if (contract.optionType === "CE" && !entry.ce) {
      entry.ce = contract;
    } else if (contract.optionType === "PE" && !entry.pe) {
      entry.pe = contract;
    }
    byStrike.set(contract.strike, entry);
  }

  let bestStrike: number | null = null;
  let bestDistance = Infinity;
  let bestPair: { ce: OptionContractCandidate; pe: OptionContractCandidate } | null =
    null;

  for (const [strike, pair] of byStrike.entries()) {
    if (!pair.ce || !pair.pe) {
      continue;
    }
    if (pair.ce.token === pair.pe.token) {
      continue;
    }
    if (pair.ce.lotSize !== pair.pe.lotSize) {
      continue;
    }

    const distance = Math.abs(strike - underlyingPrice);
    if (
      distance < bestDistance ||
      (distance === bestDistance && (bestStrike === null || strike > bestStrike))
    ) {
      bestDistance = distance;
      bestStrike = strike;
      bestPair = { ce: pair.ce, pe: pair.pe };
    }
  }

  if (bestStrike === null || !bestPair) {
    throw new Error(
      `No valid matching CE/PE option contract pair found for expiry ${expiry}`,
    );
  }

  return {
    strike: bestStrike,
    expiry,
    lotSize: bestPair.ce.lotSize,
    ce: {
      token: bestPair.ce.token,
      symbol: bestPair.ce.symbol,
      optionType: "CE",
    },
    pe: {
      token: bestPair.pe.token,
      symbol: bestPair.pe.symbol,
      optionType: "PE",
    },
  };
}

export function calculateCombinedPremium(
  cePrice: number | null | undefined,
  pePrice: number | null | undefined,
): number {
  if (!isValidPositivePrice(cePrice)) {
    throw new Error("CE price must be a finite positive number");
  }
  if (!isValidPositivePrice(pePrice)) {
    throw new Error("PE price must be a finite positive number");
  }
  const combined = cePrice + pePrice;
  if (!Number.isFinite(combined)) {
    throw new Error("Combined premium must be finite");
  }
  return combined;
}

export function calculateEntryQuantity(params: {
  initialLots: number;
  quantityMultiplier: number;
  entriesCount: number;
  lotSize: number;
}): { lotsPerLeg: number; qtyPerLeg: number } {
  const { initialLots, quantityMultiplier, entriesCount, lotSize } = params;

  if (!Number.isSafeInteger(initialLots) || initialLots < 1) {
    throw new Error("initialLots must be a positive safe integer");
  }
  if (!Number.isSafeInteger(quantityMultiplier) || quantityMultiplier < 1) {
    throw new Error("quantityMultiplier must be a positive safe integer");
  }
  if (!Number.isSafeInteger(entriesCount) || entriesCount < 0) {
    throw new Error("entriesCount must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(lotSize) || lotSize < 1) {
    throw new Error("lotSize must be a positive safe integer");
  }

  const multiplierPow = quantityMultiplier ** entriesCount;
  if (!Number.isSafeInteger(multiplierPow) || multiplierPow < 1) {
    throw new Error("Computed quantity multiplier exceeds safe integer limits");
  }

  const lotsPerLeg = initialLots * multiplierPow;
  if (!Number.isSafeInteger(lotsPerLeg) || lotsPerLeg < 1) {
    throw new Error("Computed lotsPerLeg exceeds safe integer limits");
  }

  const qtyPerLeg = lotsPerLeg * lotSize;
  if (!Number.isSafeInteger(qtyPerLeg) || qtyPerLeg < 1) {
    throw new Error("Computed qtyPerLeg exceeds safe integer limits");
  }

  return { lotsPerLeg, qtyPerLeg };
}

/**
 * Validates the complete configured quantity progression once the actual
 * instrument lot size is known, verifying every per-entry quantity and
 * cumulative total quantity are finite positive safe integers (and within
 * `maxSafeQuantity`, e.g. Prisma INT32_MAX when supplied by Phase 3).
 */
export function validateQuantityProgressionForLotSize(params: {
  initialLots: number;
  quantityMultiplier: number;
  maxDoublings: number;
  lotSize: number;
  maxSafeQuantity?: number;
}): QuantityProgressionSummary {
  const {
    initialLots,
    quantityMultiplier,
    maxDoublings,
    lotSize,
    maxSafeQuantity = Number.MAX_SAFE_INTEGER,
  } = params;

  if (!Number.isSafeInteger(maxDoublings) || maxDoublings < 0) {
    throw new Error("maxDoublings must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(maxSafeQuantity) || maxSafeQuantity < 1) {
    throw new Error("maxSafeQuantity must be a positive safe integer");
  }

  const perEntryLots: number[] = [];
  const perEntryQuantities: number[] = [];
  let totalLotsPerLeg = 0;
  let totalQuantityPerLeg = 0;

  const totalEntries = 1 + maxDoublings;
  for (let i = 0; i < totalEntries; i++) {
    const { lotsPerLeg, qtyPerLeg } = calculateEntryQuantity({
      initialLots,
      quantityMultiplier,
      entriesCount: i,
      lotSize,
    });

    if (qtyPerLeg > maxSafeQuantity) {
      throw new Error(
        `Entry #${i + 1} quantity (${qtyPerLeg}) exceeds maximum allowed quantity (${maxSafeQuantity})`,
      );
    }

    const nextTotalLots = totalLotsPerLeg + lotsPerLeg;
    const nextTotalQty = totalQuantityPerLeg + qtyPerLeg;

    if (!Number.isSafeInteger(nextTotalLots) || !Number.isSafeInteger(nextTotalQty)) {
      throw new Error("Cumulative quantity progression exceeds safe integer limits");
    }
    if (nextTotalQty > maxSafeQuantity) {
      throw new Error(
        `Cumulative quantity (${nextTotalQty}) exceeds maximum allowed quantity (${maxSafeQuantity})`,
      );
    }

    perEntryLots.push(lotsPerLeg);
    perEntryQuantities.push(qtyPerLeg);
    totalLotsPerLeg = nextTotalLots;
    totalQuantityPerLeg = nextTotalQty;
  }

  return {
    perEntryLots,
    perEntryQuantities,
    totalLotsPerLeg,
    totalQuantityPerLeg,
  };
}

export function calculateWeightedAverageCombinedEntry(
  entries: readonly StraddleEntryRecord[],
): number | null {
  if (entries.length === 0) {
    return null;
  }

  let weightedSum = 0;
  let totalQty = 0;

  for (const entry of entries) {
    if (
      !isValidPositivePrice(entry.combinedPrice) ||
      !Number.isSafeInteger(entry.qtyPerLeg) ||
      entry.qtyPerLeg < 1
    ) {
      throw new Error("Invalid entry record in weighted average calculation");
    }
    weightedSum += entry.combinedPrice * entry.qtyPerLeg;
    totalQty += entry.qtyPerLeg;
    if (!Number.isSafeInteger(totalQty)) {
      throw new Error("Cumulative entry quantity exceeds safe integer limits");
    }
  }

  if (!Number.isFinite(weightedSum) || totalQty <= 0) {
    throw new Error("Weighted average calculation overflowed");
  }

  const avg = weightedSum / totalQty;
  if (!Number.isFinite(avg)) {
    throw new Error("Weighted average calculation is non-finite");
  }

  return avg;
}

export function calculateExitTarget(
  entries: readonly StraddleEntryRecord[],
  rules: Pick<StraddleAveragingRules, "singleEntryTarget" | "averagedEntryTarget">,
): number | null {
  if (entries.length === 0) {
    return null;
  }

  if (entries.length === 1) {
    const target = entries[0]!.combinedPrice + rules.singleEntryTarget;
    if (!Number.isFinite(target)) {
      throw new Error("Single-entry exit target is non-finite");
    }
    return target;
  }

  const weightedAvg = calculateWeightedAverageCombinedEntry(entries);
  if (weightedAvg === null) {
    return null;
  }

  const target = weightedAvg + rules.averagedEntryTarget;
  if (!Number.isFinite(target)) {
    throw new Error("Averaged-entry exit target is non-finite");
  }
  return target;
}

export function deriveStraddleMetrics(
  state: StraddleAveragingState,
  rules: Pick<StraddleAveragingRules, "singleEntryTarget" | "averagedEntryTarget">,
): StraddleDerivedMetrics {
  const entriesCount = state.entries.length;
  const doublingsUsed = entriesCount > 0 ? entriesCount - 1 : 0;
  const firstCombinedEntryPrice =
    entriesCount > 0 ? state.entries[0]!.combinedPrice : null;
  const lastEntryQtyPerLeg =
    entriesCount > 0 ? state.entries[entriesCount - 1]!.qtyPerLeg : null;

  let totalLotsPerLeg = 0;
  let totalQtyPerLeg = 0;
  for (const entry of state.entries) {
    totalLotsPerLeg += entry.lotsPerLeg;
    totalQtyPerLeg += entry.qtyPerLeg;
    if (!Number.isSafeInteger(totalLotsPerLeg) || !Number.isSafeInteger(totalQtyPerLeg)) {
      throw new Error("Cumulative entry quantities exceed safe integer limits");
    }
  }

  const weightedAvgCombinedEntry = calculateWeightedAverageCombinedEntry(
    state.entries,
  );
  const exitTarget = calculateExitTarget(state.entries, rules);

  return {
    entriesCount,
    doublingsUsed,
    firstCombinedEntryPrice,
    lastEntryQtyPerLeg,
    totalLotsPerLeg,
    totalQtyPerLeg,
    weightedAvgCombinedEntry,
    exitTarget,
  };
}

/**
 * Pure evaluation function: inspects state + current market input and returns
 * a single decision without mutating `state`.
 */
export function evaluateStraddleTick(
  state: StraddleAveragingState,
  config: Pick<StraddleAveragingConfig, "rules" | "trade">,
  input: StraddleEvaluationInput,
  options?: EvaluateTickOptions,
): StraddleEngineDecision {
  assertValidTimestamp(input.timestampMs);
  const { rules, trade } = config;
  const eventDate = getIstTradingDate(input.timestampMs);
  const initWindowSeconds =
    options?.initializationWindowSeconds ?? DEFAULT_INITIALIZATION_WINDOW_SECONDS;

  // Previous-day unresolved open positions take highest safety priority.
  if (
    state.tradingDate !== null &&
    state.tradingDate < eventDate &&
    hasUnresolvedOpenPositions(state)
  ) {
    return {
      type: "RECOVERY_REQUIRED",
      reason: `Unresolved open positions from previous trading date ${state.tradingDate} require manual/recovery handling before starting ${eventDate}`,
      previousTradingDate: state.tradingDate,
      currentTradingDate: eventDate,
      timestampMs: input.timestampMs,
    };
  }

  // A new trading date must never automatically authorize a new trading cycle.
  if (state.tradingDate !== null && state.tradingDate < eventDate) {
    return {
      type: "WAIT",
      reason: `State belongs to previous trading date ${state.tradingDate}; manual start is required for ${eventDate}`,
    };
  }

  if (state.phase === "COMPLETED") {
    return { type: "WAIT", reason: "Trading cycle already completed for the day" };
  }

  if (state.phase === "LATE_START_BLOCKED") {
    return {
      type: "WAIT",
      reason: state.lateStartWarning || "Blocked due to late start after 09:20 IST",
    };
  }

  if (state.phase === "EXITING") {
    return { type: "WAIT", reason: "Exit execution already in progress" };
  }

  if (isBeforeStrategyStart(input.timestampMs, rules.startTime)) {
    return {
      type: "WAIT",
      reason: `Before strategy start time (${rules.startTime} IST)`,
    };
  }

  // End-of-day square-off strictly takes priority over initialization and new entries.
  if (isAtOrAfterSquareOff(input.timestampMs, rules.squareOffTime)) {
    if (state.phase === "POSITION_OPEN" || state.entries.length > 0) {
      if (!isValidPositivePrice(input.cePrice) || !isValidPositivePrice(input.pePrice)) {
        return {
          type: "WAIT",
          reason: "Waiting for valid CE and PE prices to execute EOD square-off",
        };
      }

      const combinedPremium = calculateCombinedPremium(input.cePrice, input.pePrice);
      const metrics = deriveStraddleMetrics(state, rules);

      return {
        type: "EXIT_PAIR",
        reason: "EOD_SQUARE_OFF",
        qtyPerLeg: metrics.totalQtyPerLeg,
        observedCePrice: input.cePrice,
        observedPePrice: input.pePrice,
        observedCombinedPremium: combinedPremium,
        targetPremium: metrics.exitTarget,
        timestampMs: input.timestampMs,
      };
    }

    return {
      type: "COMPLETE_DAY",
      reason: "NO_ENTRY_EOD",
      timestampMs: input.timestampMs,
    };
  }

  // Initialization strictly within the permitted 09:20 initialization window.
  if (state.phase === "WAITING_FOR_START" || state.phase === "INITIALIZING") {
    if (isAfterInitializationWindow(input.timestampMs, rules.startTime, initWindowSeconds)) {
      return {
        type: "BLOCK_LATE_INITIALIZATION",
        reason: `Initialization window (${rules.startTime}:00 + ${initWindowSeconds}s IST) expired without capturing 09:20 ATM straddle`,
        timestampMs: input.timestampMs,
      };
    }

    // Pending initialization: contracts already locked, waiting for valid CE & PE premiums.
    if (
      state.lockedStrike !== null &&
      state.ceContract !== null &&
      state.peContract !== null
    ) {
      if (isValidPositivePrice(input.cePrice) && isValidPositivePrice(input.pePrice)) {
        return {
          type: "INITIALIZE",
          reason: "Capture initial combined premium for locked ATM straddle",
          underlyingPrice: isValidPositivePrice(input.underlyingPrice)
            ? input.underlyingPrice
            : state.lockedStrike,
          timestampMs: input.timestampMs,
        };
      }

      return {
        type: "WAIT",
        reason: "Contracts locked; awaiting valid CE and PE premiums within initialization window",
      };
    }

    if (!isValidPositivePrice(input.underlyingPrice)) {
      return {
        type: "WAIT",
        reason: "Waiting for valid underlying price to lock ATM straddle",
      };
    }

    return {
      type: "INITIALIZE",
      reason: `Lock ATM straddle at ${rules.startTime} IST`,
      underlyingPrice: input.underlyingPrice,
      timestampMs: input.timestampMs,
    };
  }

  // OBSERVING or POSITION_OPEN requires valid CE & PE prices.
  if (!isValidPositivePrice(input.cePrice) || !isValidPositivePrice(input.pePrice)) {
    return {
      type: "WAIT",
      reason: "Waiting for valid CE and PE option prices",
    };
  }

  const combinedPremium = calculateCombinedPremium(input.cePrice, input.pePrice);
  const metrics = deriveStraddleMetrics(state, rules);

  // Target exit check when positions are open.
  if (state.phase === "POSITION_OPEN" && metrics.exitTarget !== null) {
    if (isPriceGreaterThanOrEqual(combinedPremium, metrics.exitTarget)) {
      return {
        type: "EXIT_PAIR",
        reason: "TARGET",
        qtyPerLeg: metrics.totalQtyPerLeg,
        observedCePrice: input.cePrice,
        observedPePrice: input.pePrice,
        observedCombinedPremium: combinedPremium,
        targetPremium: metrics.exitTarget,
        timestampMs: input.timestampMs,
      };
    }
  }

  // Entry / averaging check (at most ONE paired purchase per evaluation event).
  const maxTotalEntries = 1 + trade.maxDoublings;
  if (
    metrics.entriesCount < maxTotalEntries &&
    state.observationReference !== null &&
    state.lotSize !== null
  ) {
    const triggerThreshold = state.observationReference - rules.entryDropPoints;
    if (!Number.isFinite(triggerThreshold)) {
      throw new Error("Entry trigger threshold is non-finite");
    }

    if (isPriceLessThanOrEqual(combinedPremium, triggerThreshold)) {
      const { lotsPerLeg, qtyPerLeg } = calculateEntryQuantity({
        initialLots: trade.initialLots,
        quantityMultiplier: trade.quantityMultiplier,
        entriesCount: metrics.entriesCount,
        lotSize: state.lotSize,
      });

      const nextTotalQty = metrics.totalQtyPerLeg + qtyPerLeg;
      if (!Number.isSafeInteger(nextTotalQty)) {
        throw new Error("Cumulative position quantity exceeds safe integer limits");
      }

      return {
        type: "BUY_PAIR",
        reason:
          metrics.entriesCount === 0
            ? `Combined premium ${combinedPremium} dropped to/below initial trigger ${triggerThreshold}`
            : `Combined premium ${combinedPremium} dropped to/below averaging trigger ${triggerThreshold}`,
        entryNumber: metrics.entriesCount + 1,
        lotsPerLeg,
        qtyPerLeg,
        triggerThreshold,
        observedCePrice: input.cePrice,
        observedPePrice: input.pePrice,
        observedCombinedPremium: combinedPremium,
        timestampMs: input.timestampMs,
      };
    }
  }

  return {
    type: "WAIT",
    reason:
      state.phase === "POSITION_OPEN"
        ? "Monitoring open straddle position"
        : "Observing combined premium for entry drop",
  };
}

function assertValidContractsForInit(contracts: LockedStraddleContracts): void {
  if (!contracts) {
    throw new Error("Confirmed initialization requires locked contracts");
  }
  if (!Number.isFinite(contracts.strike) || contracts.strike <= 0) {
    throw new Error("Confirmed initialization requires a finite positive strike");
  }
  if (typeof contracts.expiry !== "string" || contracts.expiry.trim().length === 0) {
    throw new Error("Confirmed initialization requires a non-empty expiry");
  }
  if (!Number.isSafeInteger(contracts.lotSize) || contracts.lotSize < 1) {
    throw new Error("Confirmed initialization requires a positive safe integer lotSize");
  }
  if (!contracts.ce || !contracts.pe) {
    throw new Error("Confirmed initialization requires both CE and PE contracts");
  }
  if (contracts.ce.optionType !== "CE" || contracts.pe.optionType !== "PE") {
    throw new Error("Confirmed initialization requires valid CE and PE optionTypes");
  }
  if (
    !contracts.ce.token?.trim() ||
    !contracts.pe.token?.trim() ||
    !contracts.ce.symbol?.trim() ||
    !contracts.pe.symbol?.trim()
  ) {
    throw new Error("Confirmed initialization requires non-empty CE/PE tokens and symbols");
  }
  if (contracts.ce.token === contracts.pe.token) {
    throw new Error("CE and PE contract tokens must be distinct");
  }
}

/**
 * Pure intermediate transition that locks the selected ATM CE/PE contracts
 * while awaiting valid CE and PE premiums within the 09:20 initialization window.
 * Valid transition: WAITING_FOR_START -> INITIALIZING.
 * Never allows overwriting already-locked contracts.
 */
export function applyContractsLocked(
  state: StraddleAveragingState,
  params: {
    tradingDate: string;
    contracts: LockedStraddleContracts;
    timestampMs: number;
  },
): StraddleAveragingState {
  assertValidTimestamp(params.timestampMs);

  if (state.phase !== "WAITING_FOR_START") {
    throw new Error(
      `Invalid contract-locking transition from phase ${state.phase}`,
    );
  }

  if (
    state.lockedStrike !== null ||
    state.ceContract !== null ||
    state.peContract !== null ||
    state.observationReference !== null ||
    state.initialCombinedPremium !== null
  ) {
    throw new Error(
      "Cannot lock contracts: contracts or observation reference are already locked",
    );
  }

  if (state.entries.length > 0 || hasUnresolvedOpenPositions(state)) {
    throw new Error(
      "Cannot lock contracts when successful entries or unresolved positions exist",
    );
  }

  const timestampDate = getIstTradingDate(params.timestampMs);
  if (
    typeof params.tradingDate !== "string" ||
    params.tradingDate !== timestampDate
  ) {
    throw new Error(
      `Contract-locking tradingDate (${params.tradingDate}) does not match timestamp IST date (${timestampDate})`,
    );
  }

  if (state.tradingDate !== null && state.tradingDate !== params.tradingDate) {
    throw new Error(
      `Contract-locking tradingDate (${params.tradingDate}) does not match intended state tradingDate (${state.tradingDate})`,
    );
  }

  assertValidContractsForInit(params.contracts);

  return {
    ...state,
    tradingDate: params.tradingDate,
    phase: "INITIALIZING",
    lockedStrike: params.contracts.strike,
    selectedExpiry: params.contracts.expiry,
    ceContract: { ...params.contracts.ce },
    peContract: { ...params.contracts.pe },
    lotSize: params.contracts.lotSize,
    lateStartWarning: null,
  };
}

/**
 * Pure transition after 09:20 ATM contracts and initial premiums are confirmed.
 * Valid transition: WAITING_FOR_START | INITIALIZING -> OBSERVING.
 * Never allows overwriting already-locked contracts with different contracts
 * or re-initializing once observationReference is captured.
 */
export function applyInitializationConfirmed(
  state: StraddleAveragingState,
  confirmed: ConfirmedInitialization,
): StraddleAveragingState {
  assertValidTimestamp(confirmed.timestampMs);

  if (state.phase !== "WAITING_FOR_START" && state.phase !== "INITIALIZING") {
    throw new Error(
      `Invalid initialization transition from phase ${state.phase}`,
    );
  }

  if (
    state.observationReference !== null ||
    state.initialCombinedPremium !== null
  ) {
    throw new Error(
      "Cannot re-initialize: observation reference is already locked",
    );
  }

  if (state.entries.length > 0 || hasUnresolvedOpenPositions(state)) {
    throw new Error(
      "Cannot initialize when successful entries or unresolved positions exist",
    );
  }

  const hasLockedContracts =
    state.lockedStrike !== null ||
    state.ceContract !== null ||
    state.peContract !== null;

  if (hasLockedContracts) {
    if (state.phase !== "INITIALIZING") {
      throw new Error(
        "Cannot re-initialize: contracts or observation reference are already locked",
      );
    }
    if (
      state.lockedStrike !== confirmed.contracts?.strike ||
      state.selectedExpiry !== confirmed.contracts?.expiry ||
      state.lotSize !== confirmed.contracts?.lotSize ||
      state.ceContract?.token !== confirmed.contracts?.ce?.token ||
      state.peContract?.token !== confirmed.contracts?.pe?.token
    ) {
      throw new Error(
        "Cannot overwrite pending locked contracts with different contracts during initialization",
      );
    }
  }

  const timestampDate = getIstTradingDate(confirmed.timestampMs);
  if (
    typeof confirmed.tradingDate !== "string" ||
    confirmed.tradingDate !== timestampDate
  ) {
    throw new Error(
      `Initialization tradingDate (${confirmed.tradingDate}) does not match timestamp IST date (${timestampDate})`,
    );
  }

  if (state.tradingDate !== null && state.tradingDate !== confirmed.tradingDate) {
    throw new Error(
      `Initialization tradingDate (${confirmed.tradingDate}) does not match intended state tradingDate (${state.tradingDate})`,
    );
  }

  assertValidContractsForInit(confirmed.contracts);

  const initialCombined = calculateCombinedPremium(
    confirmed.cePrice,
    confirmed.pePrice,
  );

  return {
    ...state,
    tradingDate: confirmed.tradingDate,
    phase: "OBSERVING",
    lockedStrike: confirmed.contracts.strike,
    selectedExpiry: confirmed.contracts.expiry,
    ceContract: { ...confirmed.contracts.ce },
    peContract: { ...confirmed.contracts.pe },
    lotSize: confirmed.contracts.lotSize,
    initialCombinedPremium: initialCombined,
    observationReference: initialCombined,
    lateStartWarning: null,
  };
}

/**
 * Pure transition when initialization window expires before 09:20 lock succeeds.
 * Valid transition: WAITING_FOR_START | INITIALIZING -> LATE_START_BLOCKED.
 */
export function applyInitializationBlocked(
  state: StraddleAveragingState,
  params: { reason: string; timestampMs: number },
): StraddleAveragingState {
  assertValidTimestamp(params.timestampMs);

  if (state.phase !== "WAITING_FOR_START" && state.phase !== "INITIALIZING") {
    throw new Error(
      `Cannot block initialization from phase ${state.phase}`,
    );
  }

  return {
    ...state,
    tradingDate: state.tradingDate ?? getIstTradingDate(params.timestampMs),
    phase: "LATE_START_BLOCKED",
    lateStartWarning: params.reason,
  };
}

/**
 * Pure transition after a paired CE + PE purchase has been confirmed.
 * Valid transitions: OBSERVING -> POSITION_OPEN, POSITION_OPEN -> POSITION_OPEN.
 * Duplicate confirmations with an already-recorded executionId are safely ignored.
 */
export function applyPairedBuyConfirmed(
  state: StraddleAveragingState,
  confirmed: ConfirmedPairedBuy,
  config: Pick<StraddleAveragingConfig, "trade">,
): StraddleAveragingState {
  assertValidTimestamp(confirmed.executedAtMs);
  const executionId = normalizeExecutionId(confirmed.executionId);

  // Idempotent duplicate protection: safely ignore already-recorded executionId.
  if (state.entries.some((entry) => entry.executionId === executionId)) {
    return state;
  }

  if (state.phase !== "OBSERVING" && state.phase !== "POSITION_OPEN") {
    throw new Error(
      `Invalid paired buy transition from phase ${state.phase}`,
    );
  }

  if (
    state.tradingDate === null ||
    state.lockedStrike === null ||
    state.ceContract === null ||
    state.peContract === null ||
    state.lotSize === null ||
    state.observationReference === null
  ) {
    throw new Error(
      "Cannot confirm paired buy before contracts, lotSize, and observationReference are locked",
    );
  }

  const executedDate = getIstTradingDate(confirmed.executedAtMs);
  if (executedDate !== state.tradingDate) {
    throw new Error(
      `Confirmed buy trading date (${executedDate}) does not match state trading date (${state.tradingDate})`,
    );
  }

  if (
    !Number.isSafeInteger(confirmed.ceQty) ||
    !Number.isSafeInteger(confirmed.peQty) ||
    confirmed.ceQty < 1 ||
    confirmed.peQty < 1
  ) {
    throw new Error("Confirmed CE and PE quantities must be positive safe integers");
  }

  if (confirmed.ceQty !== confirmed.peQty) {
    throw new Error(
      `Mismatched CE (${confirmed.ceQty}) and PE (${confirmed.peQty}) execution quantities`,
    );
  }

  if (!Number.isSafeInteger(confirmed.lotsPerLeg) || confirmed.lotsPerLeg < 1) {
    throw new Error("Confirmed lotsPerLeg must be a positive safe integer");
  }

  const maxTotalEntries = 1 + config.trade.maxDoublings;
  if (state.entries.length >= maxTotalEntries) {
    throw new Error("Maximum allowed entries already reached");
  }

  const expected = calculateEntryQuantity({
    initialLots: config.trade.initialLots,
    quantityMultiplier: config.trade.quantityMultiplier,
    entriesCount: state.entries.length,
    lotSize: state.lotSize,
  });

  if (confirmed.lotsPerLeg !== expected.lotsPerLeg) {
    throw new Error(
      `Confirmed lotsPerLeg (${confirmed.lotsPerLeg}) does not match expected progression (${expected.lotsPerLeg})`,
    );
  }

  if (confirmed.ceQty !== expected.qtyPerLeg) {
    throw new Error(
      `Confirmed quantity (${confirmed.ceQty}) does not match expected progression (${expected.qtyPerLeg})`,
    );
  }

  const actualCombinedPrice = calculateCombinedPremium(
    confirmed.cePrice,
    confirmed.pePrice,
  );

  const newEntry: StraddleEntryRecord = {
    executionId,
    entryNumber: state.entries.length + 1,
    lotsPerLeg: confirmed.lotsPerLeg,
    qtyPerLeg: confirmed.ceQty,
    cePrice: confirmed.cePrice,
    pePrice: confirmed.pePrice,
    combinedPrice: actualCombinedPrice,
    executedAtMs: confirmed.executedAtMs,
  };

  const nextEntries = [...state.entries, newEntry];
  const totalQty = nextEntries.reduce((acc, e) => acc + e.qtyPerLeg, 0);
  if (!Number.isSafeInteger(totalQty)) {
    throw new Error("Cumulative quantity exceeds safe integer limits");
  }

  return {
    ...state,
    phase: "POSITION_OPEN",
    observationReference: actualCombinedPrice,
    entries: nextEntries,
    cePositionId: confirmed.cePositionId ?? state.cePositionId,
    pePositionId: confirmed.pePositionId ?? state.pePositionId,
  };
}

/**
 * Pure transition after a paired CE + PE exit has been confirmed.
 * Valid transitions: POSITION_OPEN | EXITING -> COMPLETED.
 * Duplicate exit confirmations with matching exitExecutionId are safely ignored.
 */
export function applyPairedExitConfirmed(
  state: StraddleAveragingState,
  confirmed: ConfirmedPairedExit,
): StraddleAveragingState {
  assertValidTimestamp(confirmed.executedAtMs);
  const executionId = normalizeExecutionId(confirmed.executionId);

  // Idempotent duplicate protection for an already-completed cycle.
  if (state.phase === "COMPLETED" && state.exitExecutionId === executionId) {
    return state;
  }

  if (state.phase !== "POSITION_OPEN" && state.phase !== "EXITING") {
    throw new Error(
      `Invalid paired exit transition from phase ${state.phase}`,
    );
  }

  if (state.entries.length === 0) {
    throw new Error("Cannot confirm paired exit when no entries exist");
  }

  if (
    !Number.isSafeInteger(confirmed.ceQty) ||
    !Number.isSafeInteger(confirmed.peQty) ||
    confirmed.ceQty < 1 ||
    confirmed.peQty < 1
  ) {
    throw new Error("Confirmed exit quantities must be positive safe integers");
  }

  if (confirmed.ceQty !== confirmed.peQty) {
    throw new Error(
      `Mismatched CE (${confirmed.ceQty}) and PE (${confirmed.peQty}) exit quantities`,
    );
  }

  const totalOpenQty = state.entries.reduce((acc, e) => acc + e.qtyPerLeg, 0);
  if (confirmed.ceQty !== totalOpenQty) {
    throw new Error(
      `Exit quantity (${confirmed.ceQty}) must equal total open quantity per leg (${totalOpenQty})`,
    );
  }

  calculateCombinedPremium(confirmed.cePrice, confirmed.pePrice);

  return {
    ...state,
    phase: "COMPLETED",
    cePositionId: null,
    pePositionId: null,
    exitExecutionId: executionId,
    exitReason: confirmed.exitReason,
    completedAtMs: confirmed.executedAtMs,
  };
}

/**
 * Pure transition when square-off is reached with zero open positions.
 * Valid transitions: WAITING_FOR_START | INITIALIZING | OBSERVING | LATE_START_BLOCKED -> COMPLETED.
 * Never marks the day completed if open positions or entries exist, or if already completed.
 */
export function applyDayCompletedWithoutTrades(
  state: StraddleAveragingState,
  timestampMs: number,
): StraddleAveragingState {
  assertValidTimestamp(timestampMs);

  if (
    state.phase !== "WAITING_FOR_START" &&
    state.phase !== "INITIALIZING" &&
    state.phase !== "OBSERVING" &&
    state.phase !== "LATE_START_BLOCKED"
  ) {
    throw new Error(
      `Cannot complete trading day without trades from phase ${state.phase}`,
    );
  }

  if (hasUnresolvedOpenPositions(state) || state.entries.length > 0) {
    throw new Error(
      "Cannot complete trading day without trades while open positions or entries exist",
    );
  }

  return {
    ...state,
    phase: "COMPLETED",
    exitReason: "NO_ENTRY_EOD",
    completedAtMs: timestampMs,
  };
}

/**
 * Pure recovery transition when an attempted initialization, buy, or exit fails.
 * Preserves all previously successful entries, observationReference, and locked contracts.
 */
export function applyExecutionFailed(
  state: StraddleAveragingState,
): StraddleAveragingState {
  if (state.phase === "EXITING") {
    return {
      ...state,
      phase: "POSITION_OPEN",
    };
  }
  if (state.phase === "INITIALIZING") {
    return {
      ...state,
      phase: "WAITING_FOR_START",
    };
  }
  return state;
}
