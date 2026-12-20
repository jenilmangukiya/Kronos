import { computeQuantityProgression } from "../straddleAveraging.utils";
import type {
  StraddleBadgeVariant,
  StraddleChartMarker,
  StraddleChartModel,
  StraddleChartSeriesPoint,
  StraddleEntryHistoryRow,
  StraddleLiveObservabilityPayload,
  StraddleMonitorPosition,
  StraddleMonitorViewModel,
  StraddlePairedOrderGroup,
  StraddlePhasePresentation,
  StraddlePremiumPoint,
  StraddleRawEntryRecord,
  StraddleRawExitSummary,
  StraddleReplayCompletionStatus,
  StraddleReplayObservabilityPayload,
  StraddleReplayOrder,
  StraddleReplaySummaryModel,
} from "./types";

export function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function formatPoints(value: number | null | undefined, digits = 2): string {
  if (!isFiniteNumber(value)) return "—";
  return value.toFixed(digits);
}

export function formatSignedPoints(value: number | null | undefined, digits = 2): string {
  if (!isFiniteNumber(value)) return "—";
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${value.toFixed(digits)} pts`;
}

export function formatInrAmount(value: number | null | undefined): string {
  if (!isFiniteNumber(value)) return "—";
  const sign = value < 0 ? "-" : value > 0 ? "+" : "";
  const formatted = Math.abs(value).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${sign}₹${formatted}`;
}

export function formatIstTimeMs(timestampMs: number | null | undefined): string {
  if (!isFiniteNumber(timestampMs) || timestampMs <= 0) return "—";
  return new Date(timestampMs).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function formatIstDateTimeMs(timestampMs: number | null | undefined): string {
  if (!isFiniteNumber(timestampMs) || timestampMs <= 0) return "—";
  return new Date(timestampMs).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

export function computeSquareOffEpochSec(
  tradingDate: string | null | undefined,
  squareOffTime: string | null | undefined,
): number | null {
  if (!tradingDate || !squareOffTime) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tradingDate)) return null;
  if (!/^\d{2}:\d{2}$/.test(squareOffTime)) return null;
  const ms = new Date(`${tradingDate}T${squareOffTime}:00+05:30`).getTime();
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

/**
 * Computes per-entry historical weighted average and exit target strictly
 * reflecting the state immediately after each confirmed entry.
 * Preserves full floating-point precision for calculations.
 */
export function buildStraddleEntryHistory(
  entries: readonly StraddleRawEntryRecord[],
  rules: { singleEntryTarget: number; averagedEntryTarget: number },
): StraddleEntryHistoryRow[] {
  const sorted = [...entries].sort((a, b) => a.entryNumber - b.entryNumber);
  const rows: StraddleEntryHistoryRow[] = [];

  let cumulativeLots = 0;
  let cumulativeQty = 0;
  let weightedSum = 0;

  for (const entry of sorted) {
    const combinedPremium = isFiniteNumber(entry.combinedPrice)
      ? entry.combinedPrice
      : entry.cePrice + entry.pePrice;
    cumulativeLots += entry.lotsPerLeg;
    cumulativeQty += entry.qtyPerLeg;
    weightedSum += combinedPremium * entry.qtyPerLeg;

    const weightedAvgAfterEntry =
      cumulativeQty > 0 ? weightedSum / cumulativeQty : combinedPremium;
    const exitTargetAfterEntry =
      entry.entryNumber === 1
        ? combinedPremium + rules.singleEntryTarget
        : weightedAvgAfterEntry + rules.averagedEntryTarget;

    rows.push({
      entryNumber: entry.entryNumber,
      executionId: entry.executionId,
      executedAtMs: entry.executedAtMs,
      cePrice: entry.cePrice,
      pePrice: entry.pePrice,
      combinedPremium,
      lotsPerLeg: entry.lotsPerLeg,
      qtyPerLeg: entry.qtyPerLeg,
      cumulativeLotsPerLeg: cumulativeLots,
      cumulativeQtyPerLeg: cumulativeQty,
      weightedAvgAfterEntry,
      exitTargetAfterEntry,
    });
  }

  return rows;
}

export function resolveStraddlePhasePresentation(params: {
  source: "LIVE" | "REPLAY";
  strategyStatus: string;
  rawPhase: string;
  lockedStrike: number | null;
  quoteFreshness: string;
  doublingsUsed: number;
  maxDoublings: number;
  entriesCount: number;
  pendingExit: boolean;
  recoveryRequired: boolean;
  degraded: boolean;
  completionStatus?: StraddleReplayCompletionStatus | null;
}): StraddlePhasePresentation {
  const {
    source,
    strategyStatus,
    rawPhase,
    lockedStrike,
    quoteFreshness,
    doublingsUsed,
    maxDoublings,
    entriesCount,
    pendingExit,
    recoveryRequired,
    degraded,
    completionStatus,
  } = params;

  if (recoveryRequired || completionStatus === "RECOVERY_REQUIRED") {
    return { rawPhase, label: "Recovery Required", variant: "danger" };
  }
  if (completionStatus === "STOPPED_MANUALLY") {
    return { rawPhase, label: "Replay Stopped", variant: "warning" };
  }
  if (completionStatus === "HISTORICAL_DATA_FETCH_FAILED") {
    return { rawPhase, label: "Historical Data Fetch Failed", variant: "danger" };
  }
  if (completionStatus === "INCOMPLETE_MISSING_DATA") {
    return { rawPhase, label: "Incomplete (Missing Data)", variant: "warning" };
  }
  if (
    rawPhase === "LATE_START_BLOCKED" ||
    completionStatus === "BLOCKED_LATE_INITIALIZATION"
  ) {
    return { rawPhase, label: "Late Initialization Blocked", variant: "danger" };
  }
  if (rawPhase === "COMPLETED" || completionStatus === "COMPLETED") {
    return { rawPhase, label: "Completed", variant: "info" };
  }
  if (pendingExit || rawPhase === "EXITING") {
    return { rawPhase, label: "Exit Pending", variant: "warning" };
  }
  if (degraded) {
    return { rawPhase, label: "Execution Degraded", variant: "danger" };
  }
  if (source === "LIVE" && strategyStatus !== "RUNNING" && entriesCount === 0) {
    return { rawPhase, label: "Stopped", variant: "neutral" };
  }
  if (rawPhase === "POSITION_OPEN") {
    if (doublingsUsed >= maxDoublings) {
      return { rawPhase, label: "Max Doublings Reached", variant: "warning" };
    }
    return { rawPhase, label: "Position Open", variant: "success" };
  }
  if (rawPhase === "OBSERVING") {
    if (
      quoteFreshness === "WAITING_FOR_QUOTES" ||
      quoteFreshness === "INVALID_QUOTE" ||
      quoteFreshness === "STALE_QUOTE" ||
      quoteFreshness === "PRE_START_QUOTE" ||
      quoteFreshness === "SKEW_EXCEEDED"
    ) {
      return { rawPhase, label: "Waiting for Option Quotes", variant: "warning" };
    }
    return { rawPhase, label: "Observing Combined Premium", variant: "info" };
  }
  if (rawPhase === "INITIALIZING") {
    if (lockedStrike !== null) {
      return { rawPhase, label: "Waiting for Option Quotes", variant: "warning" };
    }
    return { rawPhase, label: "Initializing", variant: "info" };
  }
  if (rawPhase === "WAITING_FOR_START" || rawPhase === "IDLE") {
    return { rawPhase, label: "Waiting for 09:20", variant: "neutral" };
  }

  return { rawPhase: rawPhase || "IDLE", label: rawPhase || "Stopped", variant: "neutral" };
}

export function buildStraddleExplanation(params: {
  source: "LIVE" | "REPLAY";
  strategyStatus: string;
  rawPhase: string;
  lockedStrike: number | null;
  currentCombinedPremium: number | null;
  nextPurchaseThreshold: number | null;
  exitTarget: number | null;
  entriesCount: number;
  doublingsUsed: number;
  maxDoublings: number;
  pendingExit: boolean;
  recoveryRequired: boolean;
  degraded: boolean;
  degradedReason: string | null;
  quoteFreshness: string;
  quoteFreshnessReason: string | null;
  completionStatus?: StraddleReplayCompletionStatus | null;
  exitReason?: string | null;
  openPositionsCount: number;
}): string {
  const {
    source,
    strategyStatus,
    rawPhase,
    lockedStrike,
    currentCombinedPremium,
    nextPurchaseThreshold,
    exitTarget,
    entriesCount,
    doublingsUsed,
    maxDoublings,
    pendingExit,
    recoveryRequired,
    degraded,
    degradedReason,
    quoteFreshness,
    quoteFreshnessReason,
    completionStatus,
    exitReason,
    openPositionsCount,
  } = params;

  if (recoveryRequired || completionStatus === "RECOVERY_REQUIRED") {
    return "Recovery required: unresolved or inconsistent positions detected. Automatic entries are halted.";
  }
  if (completionStatus === "STOPPED_MANUALLY") {
    return openPositionsCount > 0
      ? `Replay stopped manually with ${openPositionsCount} open position(s) remaining. No exit fill was fabricated.`
      : "Replay stopped manually before cycle completion.";
  }
  if (completionStatus === "HISTORICAL_DATA_FETCH_FAILED") {
    return "Failed to fetch required historical option candles from the market-data provider. No trades were executed.";
  }
  if (completionStatus === "INCOMPLETE_MISSING_DATA") {
    return openPositionsCount > 0
      ? "Historical option data is unavailable for exit. Unresolved open positions were preserved without fabricating fills."
      : "Historical option data is unavailable. Replay ended without completing the trading cycle.";
  }
  if (
    rawPhase === "LATE_START_BLOCKED" ||
    completionStatus === "BLOCKED_LATE_INITIALIZATION"
  ) {
    return "Late initialization blocked: strategy started after 09:20 IST. Historical trades are not reconstructed.";
  }
  if (rawPhase === "COMPLETED" || completionStatus === "COMPLETED") {
    if (entriesCount === 0) {
      return "Trading cycle completed at square-off time with no purchases executed.";
    }
    const reasonLabel =
      exitReason === "EOD_SQUARE_OFF"
        ? "at square-off time"
        : exitReason === "MANUAL"
          ? "via manual paired exit"
          : "at profit target";
    return `Both positions exited ${reasonLabel}. Trading cycle completed.`;
  }
  if (pendingExit || rawPhase === "EXITING") {
    return "Square-off or exit condition reached. Waiting for valid paired CE and PE exit prices.";
  }
  if (degraded) {
    return degradedReason || "Execution degraded due to event lag or queue pressure. New entries are paused.";
  }
  if (source === "LIVE" && strategyStatus !== "RUNNING") {
    return "Strategy is stopped. Live paper execution remains gated pending PostgreSQL verification; use Market Replay to simulate historical sessions.";
  }
  if (rawPhase === "WAITING_FOR_START" || rawPhase === "IDLE") {
    return "Waiting until 09:20 IST to select ATM CE and PE contracts.";
  }
  if (rawPhase === "INITIALIZING") {
    return lockedStrike !== null
      ? `ATM strike ${lockedStrike} selected. Waiting for valid CE and PE quotes to capture the initial combined premium.`
      : "Initializing at 09:20 IST. Selecting closest ATM CE and PE contracts.";
  }
  if (
    quoteFreshness === "INVALID_QUOTE" ||
    quoteFreshness === "STALE_QUOTE" ||
    quoteFreshness === "FUTURE_QUOTE" ||
    quoteFreshness === "PRE_START_QUOTE" ||
    quoteFreshness === "SKEW_EXCEEDED"
  ) {
    return quoteFreshnessReason || "Waiting for valid synchronized CE and PE quotes.";
  }
  if (rawPhase === "OBSERVING") {
    if (isFiniteNumber(currentCombinedPremium) && isFiniteNumber(nextPurchaseThreshold)) {
      return `Combined premium is ${currentCombinedPremium.toFixed(2)}. First purchase threshold is ${nextPurchaseThreshold.toFixed(2)} or below.`;
    }
    if (isFiniteNumber(nextPurchaseThreshold)) {
      return `Observing combined premium. Waiting for ${nextPurchaseThreshold.toFixed(2)} or below for the first purchase.`;
    }
    return "Observing combined premium for initial entry drop.";
  }
  if (rawPhase === "POSITION_OPEN") {
    if (doublingsUsed >= maxDoublings) {
      return isFiniteNumber(exitTarget)
        ? `Maximum averaging purchases reached. Monitoring exit target at ${exitTarget.toFixed(2)} or above.`
        : "Maximum averaging purchases reached. Monitoring exit target.";
    }
    if (isFiniteNumber(nextPurchaseThreshold) && isFiniteNumber(exitTarget)) {
      return `Waiting for combined premium <= ${nextPurchaseThreshold.toFixed(2)} for next averaging purchase, or >= ${exitTarget.toFixed(2)} to exit both positions.`;
    }
    if (isFiniteNumber(exitTarget)) {
      return `Monitoring open straddle position. Exit target is ${exitTarget.toFixed(2)} or above.`;
    }
  }
  return "Monitoring straddle averaging runtime.";
}

/**
 * Builds the TradingView Lightweight Charts data model strictly from evaluated
 * points up to `virtualCutoffMs` (for replay) without fabricating missing points
 * or retroactively applying weighted averages / exit targets before Entry 1.
 */
export function buildStraddleChartModel(params: {
  sessionKey: string;
  isReplay: boolean;
  points: readonly StraddlePremiumPoint[];
  entryHistory: readonly StraddleEntryHistoryRow[];
  exitSummary: StraddleRawExitSummary | null;
  initialObservationRef: number | null;
  nextPurchaseThreshold: number | null;
  additionalPurchasesDisabled: boolean;
  isCompleted: boolean;
  virtualCutoffMs: number | null;
  squareOffTimeSec: number | null;
  hasLimitedHistory: boolean;
}): StraddleChartModel {
  const {
    sessionKey,
    isReplay,
    points,
    entryHistory,
    exitSummary,
    initialObservationRef,
    nextPurchaseThreshold,
    additionalPurchasesDisabled,
    isCompleted,
    virtualCutoffMs,
    squareOffTimeSec,
    hasLimitedHistory,
  } = params;

  // Deduplicate by epoch second (Lightweight Charts requires strictly ascending unique timestamps)
  const bySec = new Map<number, StraddlePremiumPoint>();
  for (const pt of points) {
    if (!isFiniteNumber(pt.timestampMs) || !isFiniteNumber(pt.combinedPremium)) continue;
    if (isReplay && isFiniteNumber(virtualCutoffMs) && pt.timestampMs > virtualCutoffMs) {
      // Strictly never reveal future replay prices
      continue;
    }
    const sec = Math.floor(pt.timestampMs / 1000);
    bySec.set(sec, pt);
  }

  const sortedSecs = Array.from(bySec.keys()).sort((a, b) => a - b);

  const combinedPoints: StraddleChartSeriesPoint[] = [];
  const cePoints: StraddleChartSeriesPoint[] = [];
  const pePoints: StraddleChartSeriesPoint[] = [];

  for (const sec of sortedSecs) {
    const pt = bySec.get(sec)!;
    combinedPoints.push({ timeSec: sec, value: pt.combinedPremium });
    if (isFiniteNumber(pt.cePrice)) {
      cePoints.push({ timeSec: sec, value: pt.cePrice });
    }
    if (isFiniteNumber(pt.pePrice)) {
      pePoints.push({ timeSec: sec, value: pt.pePrice });
    }
  }

  // Step-like historical weighted average & exit target series:
  // Only defined from Entry 1 timestamp onward (and up to exit timestamp if exited).
  const weightedAvgStepPoints: StraddleChartSeriesPoint[] = [];
  const exitTargetStepPoints: StraddleChartSeriesPoint[] = [];

  if (entryHistory.length > 0 && sortedSecs.length > 0) {
    const exitSec =
      exitSummary && isFiniteNumber(exitSummary.executedAtMs)
        ? Math.floor(exitSummary.executedAtMs / 1000)
        : null;

    for (const sec of sortedSecs) {
      if (exitSec !== null && sec > exitSec) continue;

      // Find latest entry confirmed at or before `sec`
      let activeEntry: StraddleEntryHistoryRow | null = null;
      for (const entry of entryHistory) {
        if (Math.floor(entry.executedAtMs / 1000) <= sec) {
          activeEntry = entry;
        } else {
          break;
        }
      }

      if (activeEntry) {
        weightedAvgStepPoints.push({
          timeSec: sec,
          value: activeEntry.weightedAvgAfterEntry,
        });
        exitTargetStepPoints.push({
          timeSec: sec,
          value: activeEntry.exitTargetAfterEntry,
        });
      }
    }
  }

  // One paired marker per confirmed execution
  const markers: StraddleChartMarker[] = [];

  for (const entry of entryHistory) {
    const timeSec = Math.floor(entry.executedAtMs / 1000);
    if (isReplay && isFiniteNumber(virtualCutoffMs) && entry.executedAtMs > virtualCutoffMs) {
      continue;
    }
    markers.push({
      timeSec,
      position: "belowBar",
      shape: "arrowUp",
      color: "#10b981",
      text: `Buy #${entry.entryNumber} (${entry.lotsPerLeg}L) @ ${entry.combinedPremium.toFixed(2)}`,
    });
  }

  if (exitSummary && isFiniteNumber(exitSummary.executedAtMs)) {
    const exitTimeSec = Math.floor(exitSummary.executedAtMs / 1000);
    if (!isReplay || !isFiniteNumber(virtualCutoffMs) || exitSummary.executedAtMs <= virtualCutoffMs) {
      const reasonTag =
        exitSummary.exitReason === "EOD_SQUARE_OFF"
          ? "EOD"
          : exitSummary.exitReason === "MANUAL"
            ? "MANUAL"
            : "TARGET";
      const exitCombined = isFiniteNumber(exitSummary.combinedPrice)
        ? exitSummary.combinedPrice
        : exitSummary.cePrice + exitSummary.pePrice;
      markers.push({
        timeSec: exitTimeSec,
        position: "aboveBar",
        shape: "arrowDown",
        color: "#f43f5e",
        text: `Exit (${reasonTag}) @ ${exitCombined.toFixed(2)}`,
      });
    }
  }

  markers.sort((a, b) => a.timeSec - b.timeSec);

  const visibleNextPurchaseThreshold =
    !additionalPurchasesDisabled && !isCompleted && isFiniteNumber(nextPurchaseThreshold)
      ? nextPurchaseThreshold
      : null;

  return {
    sessionKey,
    isReplay,
    combinedPoints,
    cePoints,
    pePoints,
    weightedAvgStepPoints,
    exitTargetStepPoints,
    initialObservationRef: isFiniteNumber(initialObservationRef)
      ? initialObservationRef
      : null,
    nextPurchaseThreshold: visibleNextPurchaseThreshold,
    markers,
    squareOffTimeSec,
    hasLimitedHistory,
  };
}

export function groupPairedOrders(
  orders: readonly StraddleReplayOrder[],
  ceToken: string | null,
  peToken: string | null,
): StraddlePairedOrderGroup[] {
  const byExec = new Map<string, StraddlePairedOrderGroup>();

  for (const order of orders) {
    const execKey = order.executionId || `${order.side}_${order.timestampMs}`;
    let group = byExec.get(execKey);
    if (!group) {
      group = {
        executionId: execKey,
        kind: order.side === "SELL" ? "EXIT_PAIR" : "BUY_PAIR",
        timestampMs: order.timestampMs,
        ceOrder: null,
        peOrder: null,
        combinedPrice: null,
        qtyPerLeg: null,
      };
      byExec.set(execKey, group);
    }

    const isCe =
      (ceToken && order.token === ceToken) || order.symbol.endsWith("CE");
    const isPe =
      (peToken && order.token === peToken) || order.symbol.endsWith("PE");

    const legPayload = {
      symbol: order.symbol,
      side: order.side,
      quantity: order.quantity,
      price: order.price,
    };

    if (isCe) {
      group.ceOrder = legPayload;
    } else if (isPe) {
      group.peOrder = legPayload;
    } else if (!group.ceOrder) {
      group.ceOrder = legPayload;
    } else {
      group.peOrder = legPayload;
    }

    if (group.ceOrder && group.peOrder) {
      group.combinedPrice = group.ceOrder.price + group.peOrder.price;
      group.qtyPerLeg = group.ceOrder.quantity;
    } else {
      group.qtyPerLeg = legPayload.quantity;
    }
  }

  return Array.from(byExec.values()).sort((a, b) => a.timestampMs - b.timestampMs);
}

export function classifyReplayOutcome(params: {
  completionStatus: StraddleReplayCompletionStatus;
  exitReason: string | null;
  entriesCount: number;
}): { label: string; variant: StraddleBadgeVariant } {
  const { completionStatus, exitReason, entriesCount } = params;
  switch (completionStatus) {
    case "RUNNING":
      return { label: "Running", variant: "info" };
    case "COMPLETED":
      if (entriesCount === 0) {
        return { label: "Completed Without Purchases", variant: "neutral" };
      }
      if (exitReason === "EOD_SQUARE_OFF") {
        return { label: "End-of-Day Exit", variant: "info" };
      }
      if (exitReason === "TARGET") {
        return { label: "Successful Target Exit", variant: "success" };
      }
      return { label: "Completed", variant: "success" };
    case "STOPPED_MANUALLY":
      return { label: "Manually Stopped Replay", variant: "warning" };
    case "BLOCKED_LATE_INITIALIZATION":
      return { label: "Blocked Initialization", variant: "danger" };
    case "HISTORICAL_DATA_FETCH_FAILED":
      return { label: "Historical Data Fetch Failed", variant: "danger" };
    case "INCOMPLETE_MISSING_DATA":
      return { label: "Incomplete (Missing Data)", variant: "warning" };
    case "RECOVERY_REQUIRED":
      return { label: "Recovery Required", variant: "danger" };
    default:
      return { label: completionStatus, variant: "neutral" };
  }
}

export function buildStraddleReplayViewModel(params: {
  strategy: {
    id: string;
    name: string;
    symbol: string;
    strategyType: string;
    mode: string;
    rules: any;
    trade: any;
  };
  replaySession: {
    id: string;
    isRunning: boolean;
    isPaused?: boolean;
    speed: number;
    currentIndex: number;
    totalCandles?: number | null;
    currentTime?: number | string | null;
    expiry?: string;
    positions: Array<{
      id: string;
      symbol: string;
      token: string;
      quantity: number;
      entryPrice: number;
      currentPrice: number;
      status: "OPEN" | "CLOSED";
      realizedPnl: number;
      pnl: number;
    }>;
    logs: Array<{ id: string; message: string; createdAt: string }>;
    straddleReplay?: StraddleReplayObservabilityPayload | null;
  };
  livePaperEnabled: boolean;
}): StraddleMonitorViewModel {
  const { strategy, replaySession, livePaperEnabled } = params;
  const obs = replaySession.straddleReplay;
  const rules = strategy.rules || {};
  const trade = strategy.trade || {};

  const initialLots = Number(trade.initialLots ?? 1);
  const quantityMultiplier = Number(trade.quantityMultiplier ?? 2);
  const maxDoublings = Number(trade.maxDoublings ?? 3);
  const singleEntryTarget = Number(rules.singleEntryTarget ?? 50);
  const averagedEntryTarget = Number(rules.averagedEntryTarget ?? 10);
  const startTime = String(rules.startTime || "09:20");
  const squareOffTime = String(rules.squareOffTime || "15:15");

  const progression = computeQuantityProgression(
    initialLots,
    quantityMultiplier,
    maxDoublings,
  );

  const rawEntries = obs?.entries ?? [];
  const entryHistory = buildStraddleEntryHistory(rawEntries, {
    singleEntryTarget,
    averagedEntryTarget,
  });

  const entriesCount = obs?.entriesCount ?? entryHistory.length;
  const doublingsUsed = obs?.doublingsUsed ?? Math.max(0, entriesCount - 1);
  const currentLotsPerLeg =
    obs?.totalLotsPerLeg ??
    (entryHistory.length > 0
      ? entryHistory[entryHistory.length - 1]!.cumulativeLotsPerLeg
      : 0);
  const currentQtyPerLeg =
    obs?.totalQtyPerLeg ??
    (entryHistory.length > 0
      ? entryHistory[entryHistory.length - 1]!.cumulativeQtyPerLeg
      : 0);

  const completionStatus: StraddleReplayCompletionStatus =
    obs?.completionStatus ?? (replaySession.isRunning ? "RUNNING" : "STOPPED_MANUALLY");
  const rawPhase = obs?.phase ?? "WAITING_FOR_START";
  const isCompleted =
    rawPhase === "COMPLETED" ||
    completionStatus === "COMPLETED" ||
    completionStatus === "STOPPED_MANUALLY" ||
    completionStatus === "INCOMPLETE_MISSING_DATA" ||
    completionStatus === "HISTORICAL_DATA_FETCH_FAILED" ||
    completionStatus === "BLOCKED_LATE_INITIALIZATION" ||
    completionStatus === "RECOVERY_REQUIRED";

  const additionalPurchasesDisabled =
    isCompleted || doublingsUsed >= maxDoublings;

  const currentCePrice = isFiniteNumber(obs?.currentCePrice)
    ? obs!.currentCePrice
    : null;
  const currentPePrice = isFiniteNumber(obs?.currentPePrice)
    ? obs!.currentPePrice
    : null;
  const currentCombinedPremium = isFiniteNumber(obs?.combinedPremium)
    ? obs!.combinedPremium
    : null;

  const observationReference = isFiniteNumber(obs?.observationReference)
    ? obs!.observationReference
    : null;
  const nextPurchaseThreshold =
    !additionalPurchasesDisabled && isFiniteNumber(obs?.nextEntryThreshold)
      ? obs!.nextEntryThreshold
      : null;

  const weightedAvgCombinedEntry =
    entriesCount > 0 && isFiniteNumber(obs?.weightedAvgCombinedEntry)
      ? obs!.weightedAvgCombinedEntry
      : null;
  const exitTarget =
    entriesCount > 0 && isFiniteNumber(obs?.exitTarget) ? obs!.exitTarget : null;

  const distanceToNextPurchase =
    isFiniteNumber(currentCombinedPremium) && isFiniteNumber(nextPurchaseThreshold)
      ? currentCombinedPremium - nextPurchaseThreshold
      : null;
  const distanceToExitTarget =
    isFiniteNumber(currentCombinedPremium) && isFiniteNumber(exitTarget)
      ? exitTarget - currentCombinedPremium
      : null;

  const ceToken = obs?.ceContract?.token ?? null;
  const peToken = obs?.peContract?.token ?? null;

  const mappedPositions: StraddleMonitorPosition[] = (replaySession.positions || []).map(
    (pos) => {
      const leg =
        (ceToken && pos.token === ceToken) || pos.symbol.endsWith("CE")
          ? "CE"
          : (peToken && pos.token === peToken) || pos.symbol.endsWith("PE")
            ? "PE"
            : "OTHER";
      const isOpen = pos.status === "OPEN";
      return {
        id: pos.id,
        leg,
        symbol: pos.symbol,
        token: pos.token,
        quantity: pos.quantity,
        avgPrice: pos.entryPrice,
        currentPrice: isFiniteNumber(pos.currentPrice) ? pos.currentPrice : null,
        status: pos.status,
        unrealizedPnl: isOpen ? pos.pnl : 0,
        realizedPnl: pos.realizedPnl,
        totalPnl: isOpen ? pos.realizedPnl + pos.pnl : pos.realizedPnl,
      };
    },
  );

  const openPositionsCount = mappedPositions.filter((p) => p.status === "OPEN").length;
  const realizedPnl = isFiniteNumber(obs?.realizedPnl) ? obs!.realizedPnl : 0;
  const unrealizedPnl =
    openPositionsCount > 0 && isFiniteNumber(obs?.unrealizedPnl)
      ? obs!.unrealizedPnl
      : 0;
  const totalPnl = realizedPnl + unrealizedPnl;

  const lotSize = isFiniteNumber(obs?.lotSize) ? obs!.lotSize : null;
  const nextEligibleRow =
    !additionalPurchasesDisabled && progression.valid
      ? progression.rows[entriesCount] ?? null
      : null;
  const nextEligibleLotsPerLeg = nextEligibleRow
    ? nextEligibleRow.additionalLotsPerLeg
    : !additionalPurchasesDisabled &&
        entriesCount < progression.maxTotalEntries &&
        entriesCount > 0 &&
        entryHistory.length > 0
      ? entryHistory[entryHistory.length - 1]!.lotsPerLeg * quantityMultiplier
      : null;
  const nextEligibleQtyPerLeg =
    nextEligibleLotsPerLeg !== null && lotSize !== null
      ? nextEligibleLotsPerLeg * lotSize
      : null;

  const virtualTimestampMs = isFiniteNumber(obs?.virtualTimestampMs)
    ? obs!.virtualTimestampMs
    : replaySession.currentTime
      ? Number(replaySession.currentTime) * 1000
      : null;

  const isQuoteStaleOrMissing =
    obs?.lockedStrike !== null &&
    (currentCePrice === null || currentPePrice === null);

  const phase = resolveStraddlePhasePresentation({
    source: "REPLAY",
    strategyStatus: replaySession.isRunning ? "RUNNING" : "STOPPED",
    rawPhase,
    lockedStrike: obs?.lockedStrike ?? null,
    quoteFreshness: isQuoteStaleOrMissing ? "WAITING_FOR_QUOTES" : "VALID",
    doublingsUsed,
    maxDoublings,
    entriesCount,
    pendingExit: rawPhase === "EXITING",
    recoveryRequired: completionStatus === "RECOVERY_REQUIRED",
    degraded: false,
    completionStatus,
  });

  const explanation = buildStraddleExplanation({
    source: "REPLAY",
    strategyStatus: replaySession.isRunning ? "RUNNING" : "STOPPED",
    rawPhase,
    lockedStrike: obs?.lockedStrike ?? null,
    currentCombinedPremium,
    nextPurchaseThreshold,
    exitTarget,
    entriesCount,
    doublingsUsed,
    maxDoublings,
    pendingExit: rawPhase === "EXITING",
    recoveryRequired: completionStatus === "RECOVERY_REQUIRED",
    degraded: false,
    degradedReason: null,
    quoteFreshness: isQuoteStaleOrMissing ? "WAITING_FOR_QUOTES" : "VALID",
    quoteFreshnessReason: null,
    completionStatus,
    exitReason: obs?.exitReason ?? obs?.exitSummary?.exitReason ?? null,
    openPositionsCount,
  });

  const sessionKey = `replay:${replaySession.id}`;
  const chart = buildStraddleChartModel({
    sessionKey,
    isReplay: true,
    points: obs?.premiumSeries ?? [],
    entryHistory,
    exitSummary: obs?.exitSummary ?? null,
    initialObservationRef: obs?.initialCombinedPremium ?? null,
    nextPurchaseThreshold,
    additionalPurchasesDisabled,
    isCompleted,
    virtualCutoffMs: virtualTimestampMs,
    squareOffTimeSec: computeSquareOffEpochSec(obs?.replayDate, squareOffTime),
    hasLimitedHistory: false,
  });

  const pairedOrders = groupPairedOrders(obs?.orders ?? [], ceToken, peToken);

  const totalBuyOrders = (obs?.orders ?? []).filter((o) => o.side === "BUY").length;
  const totalSellOrders = (obs?.orders ?? []).filter((o) => o.side === "SELL").length;
  const outcome = classifyReplayOutcome({
    completionStatus,
    exitReason: obs?.exitReason ?? obs?.exitSummary?.exitReason ?? null,
    entriesCount,
  });

  const replaySummary: StraddleReplaySummaryModel = {
    replayDate: obs?.replayDate ?? "",
    selectedExpiry: obs?.selectedExpiry ?? replaySession.expiry ?? trade.expiry ?? "",
    historicalResolution:
      obs?.historicalResolution ?? "1m_CANDLE_OPEN_AND_COMPLETED_CLOSE",
    completionStatus,
    outcomeLabel: outcome.label,
    outcomeVariant: outcome.variant,
    lockedStrike: obs?.lockedStrike ?? null,
    lotSize,
    initialCombinedPremium: obs?.initialCombinedPremium ?? null,
    pairedPurchasesCount: entriesCount,
    totalBuyOrders,
    totalSellOrders,
    maxAccumulatedLotsPerLeg: currentLotsPerLeg,
    finalWeightedAverage: weightedAvgCombinedEntry,
    exitTargetAtCompletion: exitTarget,
    actualExitCombinedPremium: isFiniteNumber(obs?.exitSummary?.combinedPrice)
      ? obs!.exitSummary!.combinedPrice
      : null,
    exitTimestampMs: isFiniteNumber(obs?.exitSummary?.executedAtMs)
      ? obs!.exitSummary!.executedAtMs
      : null,
    exitReason: obs?.exitReason ?? obs?.exitSummary?.exitReason ?? null,
    grossRealizedPnl: realizedPnl,
    remainingOpenPositionsCount: openPositionsCount,
    delayedEodExit: Boolean(obs?.delayedEodExit),
    fetchError: obs?.fetchError ?? null,
    warnings: obs?.dataQuality?.warnings ?? [],
    dataQuality: obs?.dataQuality ?? null,
  };

  const totalEvents =
    obs?.dataQuality?.totalLogicalEvents ?? replaySession.totalCandles ?? 0;
  const currentIdx = replaySession.currentIndex ?? 0;
  const percent =
    totalEvents > 0
      ? Math.min(100, Math.round(((currentIdx + 1) / totalEvents) * 100))
      : 0;

  return {
    source: "REPLAY",
    sessionKey,
    strategyId: strategy.id,
    strategyName: strategy.name,
    strategyType: strategy.strategyType,
    underlying: strategy.symbol,
    selectedExpiry: obs?.selectedExpiry ?? replaySession.expiry ?? trade.expiry ?? "",
    executionMode: "MARKET REPLAY (ISOLATED)",
    strategyStatus: replaySession.isRunning ? "RUNNING" : "STOPPED",
    livePaperEnabled,
    phase,
    lockedStrike: obs?.lockedStrike ?? null,
    ceSymbol: obs?.ceContract?.symbol ?? null,
    peSymbol: obs?.peContract?.symbol ?? null,
    lotSize,
    currentTimestampMs: virtualTimestampMs,
    startTime,
    squareOffTime,
    currentCePrice,
    currentPePrice,
    currentCombinedPremium,
    quoteFreshness: isQuoteStaleOrMissing ? "MISSING_OPTION_CANDLE" : "HISTORICAL_1M",
    quoteFreshnessReason: isQuoteStaleOrMissing
      ? "Historical CE/PE option candle unavailable at current virtual timestamp."
      : null,
    isQuoteStaleOrMissing,
    unrealizedPnl,
    realizedPnl,
    totalPnl,
    initialCombinedPremium: obs?.initialCombinedPremium ?? null,
    firstEntryCombinedPremium:
      entryHistory.length > 0 ? entryHistory[0]!.combinedPremium : null,
    lastEntryCombinedPremium:
      entryHistory.length > 0
        ? entryHistory[entryHistory.length - 1]!.combinedPremium
        : null,
    observationReference,
    nextPurchaseThreshold,
    weightedAvgCombinedEntry,
    exitTarget,
    distanceToNextPurchase,
    distanceToExitTarget,
    additionalPurchasesDisabled,
    initialLots,
    quantityMultiplier,
    maxDoublings,
    entriesCount,
    maxTotalEntries: progression.valid ? progression.maxTotalEntries : maxDoublings + 1,
    doublingsUsed,
    currentLotsPerLeg,
    currentQtyPerLeg,
    maxLotsPerLeg: progression.valid ? progression.maxLotsPerLeg : 0,
    nextEligibleLotsPerLeg,
    nextEligibleQtyPerLeg,
    explanation,
    entryHistory,
    chart,
    positions: mappedPositions,
    pairedOrders,
    logs: replaySession.logs || [],
    pendingExit: rawPhase === "EXITING",
    recoveryRequired: completionStatus === "RECOVERY_REQUIRED",
    degraded: false,
    degradedReason: null,
    warnings: obs?.dataQuality?.warnings ?? [],
    replaySummary,
    replayProgress: {
      currentIndex: currentIdx,
      totalEvents,
      percent,
      speed: replaySession.speed,
      isRunning: replaySession.isRunning,
      isPaused: Boolean(replaySession.isPaused),
    },
  };
}

export function buildStraddleLiveViewModel(params: {
  strategy: {
    id: string;
    name: string;
    symbol: string;
    strategyType: string;
    mode: string;
    status: string;
    rules: any;
    trade: any;
    state?: Record<string, unknown> | null;
  };
  runtimeStatus?: {
    state?: Record<string, unknown> | null;
    straddleObservability?: StraddleLiveObservabilityPayload | null;
    straddleLivePaperEnabled?: boolean;
  } | null;
  positions: Array<{
    id: string;
    strategyId?: string | null;
    symbol: string;
    token: string;
    quantity: number;
    avgPrice: number;
    ltp: number | null;
    status: "OPEN" | "CLOSED";
    unrealizedPnl: number;
    realizedPnl: number;
    totalPnl: number;
  }>;
  orders: Array<{
    id: string;
    strategyId?: string | null;
    symbol: string;
    token: string;
    side: "BUY" | "SELL";
    quantity: number;
    price: number;
    createdAt: string;
    executionId?: string;
  }>;
  logs: Array<{ id: string; message: string; createdAt: string }>;
  livePremiumHistory: readonly StraddlePremiumPoint[];
  realtimeConnected: boolean;
}): StraddleMonitorViewModel {
  const {
    strategy,
    runtimeStatus,
    positions,
    orders,
    logs,
    livePremiumHistory,
    realtimeConnected,
  } = params;

  const rules = strategy.rules || {};
  const trade = strategy.trade || {};
  const persistedState = ((runtimeStatus?.state &&
    Object.keys(runtimeStatus.state).length > 0
      ? runtimeStatus.state
      : strategy.state) || {}) as Record<string, any>;
  const obs = runtimeStatus?.straddleObservability ?? null;
  const livePaperEnabled = Boolean(
    obs?.livePaperEnabled ?? runtimeStatus?.straddleLivePaperEnabled ?? false,
  );

  const initialLots = Number(trade.initialLots ?? 1);
  const quantityMultiplier = Number(trade.quantityMultiplier ?? 2);
  const maxDoublings = Number(trade.maxDoublings ?? 3);
  const singleEntryTarget = Number(rules.singleEntryTarget ?? 50);
  const averagedEntryTarget = Number(rules.averagedEntryTarget ?? 10);
  const entryDropPoints = Number(rules.entryDropPoints ?? 20);
  const startTime = String(rules.startTime || "09:20");
  const squareOffTime = String(rules.squareOffTime || "15:15");

  const progression = computeQuantityProgression(
    initialLots,
    quantityMultiplier,
    maxDoublings,
  );

  const rawEntries: StraddleRawEntryRecord[] = Array.isArray(persistedState.entries)
    ? persistedState.entries
    : [];
  const entryHistory = buildStraddleEntryHistory(rawEntries, {
    singleEntryTarget,
    averagedEntryTarget,
  });

  const entriesCount = obs?.entriesCount ?? entryHistory.length;
  const doublingsUsed = obs?.doublingsUsed ?? Math.max(0, entriesCount - 1);
  const currentLotsPerLeg =
    obs?.totalLotsPerLeg ??
    (entryHistory.length > 0
      ? entryHistory[entryHistory.length - 1]!.cumulativeLotsPerLeg
      : 0);
  const currentQtyPerLeg =
    obs?.totalQtyPerLeg ??
    (entryHistory.length > 0
      ? entryHistory[entryHistory.length - 1]!.cumulativeQtyPerLeg
      : 0);

  const rawPhase = String(obs?.phase ?? persistedState.phase ?? "IDLE");
  const isCompleted =
    rawPhase === "COMPLETED" || rawPhase === "LATE_START_BLOCKED";
  const additionalPurchasesDisabled =
    isCompleted || doublingsUsed >= maxDoublings;

  const ceContract = obs?.ceContract ?? persistedState.ceContract ?? null;
  const peContract = obs?.peContract ?? persistedState.peContract ?? null;
  const ceToken = ceContract?.token ?? null;
  const peToken = peContract?.token ?? null;

  const currentCePrice = isFiniteNumber(obs?.cePrice) ? obs!.cePrice : null;
  const currentPePrice = isFiniteNumber(obs?.pePrice) ? obs!.pePrice : null;
  const currentCombinedPremium = isFiniteNumber(obs?.combinedPremium)
    ? obs!.combinedPremium
    : currentCePrice !== null && currentPePrice !== null
      ? currentCePrice + currentPePrice
      : null;

  const initialCombinedPremium = isFiniteNumber(obs?.initialCombinedPremium)
    ? obs!.initialCombinedPremium
    : isFiniteNumber(persistedState.initialCombinedPremium)
      ? persistedState.initialCombinedPremium
      : null;

  const observationReference = isFiniteNumber(obs?.observationReference)
    ? obs!.observationReference
    : isFiniteNumber(persistedState.observationReference)
      ? persistedState.observationReference
      : null;

  const rawNextThreshold = isFiniteNumber(obs?.nextEntryThreshold)
    ? obs!.nextEntryThreshold
    : observationReference !== null
      ? observationReference - entryDropPoints
      : null;
  const nextPurchaseThreshold =
    !additionalPurchasesDisabled && isFiniteNumber(rawNextThreshold)
      ? rawNextThreshold
      : null;

  const latestEntryRow =
    entryHistory.length > 0 ? entryHistory[entryHistory.length - 1]! : null;
  const weightedAvgCombinedEntry =
    entriesCount > 0
      ? isFiniteNumber(obs?.weightedAvgCombinedEntry)
        ? obs!.weightedAvgCombinedEntry
        : latestEntryRow?.weightedAvgAfterEntry ?? null
      : null;
  const exitTarget =
    entriesCount > 0
      ? isFiniteNumber(obs?.exitTarget)
        ? obs!.exitTarget
        : latestEntryRow?.exitTargetAfterEntry ?? null
      : null;

  const distanceToNextPurchase =
    isFiniteNumber(currentCombinedPremium) && isFiniteNumber(nextPurchaseThreshold)
      ? currentCombinedPremium - nextPurchaseThreshold
      : null;
  const distanceToExitTarget =
    isFiniteNumber(currentCombinedPremium) && isFiniteNumber(exitTarget)
      ? exitTarget - currentCombinedPremium
      : null;

  const strategyPositions = positions.filter((p) => p.strategyId === strategy.id);
  const mappedPositions: StraddleMonitorPosition[] = strategyPositions.map((pos) => {
    const leg =
      (ceToken && pos.token === ceToken) || pos.symbol.endsWith("CE")
        ? "CE"
        : (peToken && pos.token === peToken) || pos.symbol.endsWith("PE")
          ? "PE"
          : "OTHER";
    const liveLegPrice =
      leg === "CE" && currentCePrice !== null
        ? currentCePrice
        : leg === "PE" && currentPePrice !== null
          ? currentPePrice
          : isFiniteNumber(pos.ltp)
            ? pos.ltp
            : null;
    const isOpen = pos.status === "OPEN";
    const computedUnrealized =
      isOpen && liveLegPrice !== null
        ? (liveLegPrice - pos.avgPrice) * pos.quantity
        : isOpen && isFiniteNumber(pos.unrealizedPnl)
          ? pos.unrealizedPnl
          : 0;

    return {
      id: pos.id,
      leg,
      symbol: pos.symbol,
      token: pos.token,
      quantity: pos.quantity,
      avgPrice: pos.avgPrice,
      currentPrice: liveLegPrice,
      status: pos.status,
      unrealizedPnl: isOpen ? computedUnrealized : 0,
      realizedPnl: isFiniteNumber(pos.realizedPnl) ? pos.realizedPnl : 0,
      totalPnl:
        (isFiniteNumber(pos.realizedPnl) ? pos.realizedPnl : 0) +
        (isOpen ? computedUnrealized : 0),
    };
  });

  const openPositions = mappedPositions.filter((p) => p.status === "OPEN");
  const exitSummary: StraddleRawExitSummary | null =
    obs?.exitSummary ?? persistedState.exitSummary ?? null;

  const realizedPnlFromPositions = mappedPositions.reduce(
    (sum, p) => sum + p.realizedPnl,
    0,
  );
  const realizedPnl =
    realizedPnlFromPositions !== 0
      ? realizedPnlFromPositions
      : isFiniteNumber(exitSummary?.totalRealizedPnl)
        ? exitSummary!.totalRealizedPnl
        : 0;
  const unrealizedPnl =
    openPositions.length > 0
      ? openPositions.reduce((sum, p) => sum + (p.unrealizedPnl ?? 0), 0)
      : 0;
  const totalPnl = realizedPnl + unrealizedPnl;

  const lotSize = isFiniteNumber(obs?.lotSize)
    ? obs!.lotSize
    : isFiniteNumber(persistedState.lotSize)
      ? persistedState.lotSize
      : null;

  const nextEligibleRow =
    !additionalPurchasesDisabled && progression.valid
      ? progression.rows[entriesCount] ?? null
      : null;
  const nextEligibleLotsPerLeg = nextEligibleRow
    ? nextEligibleRow.additionalLotsPerLeg
    : null;
  const nextEligibleQtyPerLeg =
    nextEligibleLotsPerLeg !== null && lotSize !== null
      ? nextEligibleLotsPerLeg * lotSize
      : null;

  const quoteFreshness = obs?.quoteFreshness ?? "WAITING_FOR_QUOTES";
  const quoteFreshnessReason = obs?.quoteFreshnessReason ?? null;
  const isQuoteStaleOrMissing =
    strategy.status === "RUNNING" &&
    (quoteFreshness !== "VALID" ||
      currentCePrice === null ||
      currentPePrice === null);

  const pendingExit = Boolean(obs?.pendingExit || rawPhase === "EXITING");
  const recoveryRequired = Boolean(obs?.recoveryRequired);
  const degraded = Boolean(obs?.degraded);
  const degradedReason = obs?.degradedReason ?? null;

  const phase = resolveStraddlePhasePresentation({
    source: "LIVE",
    strategyStatus: strategy.status,
    rawPhase,
    lockedStrike: obs?.lockedStrike ?? persistedState.lockedStrike ?? null,
    quoteFreshness,
    doublingsUsed,
    maxDoublings,
    entriesCount,
    pendingExit,
    recoveryRequired,
    degraded,
  });

  const explanation = buildStraddleExplanation({
    source: "LIVE",
    strategyStatus: strategy.status,
    rawPhase,
    lockedStrike: obs?.lockedStrike ?? persistedState.lockedStrike ?? null,
    currentCombinedPremium,
    nextPurchaseThreshold,
    exitTarget,
    entriesCount,
    doublingsUsed,
    maxDoublings,
    pendingExit,
    recoveryRequired,
    degraded,
    degradedReason,
    quoteFreshness,
    quoteFreshnessReason,
    exitReason: exitSummary?.exitReason ?? persistedState.exitReason ?? null,
    openPositionsCount: openPositions.length,
  });

  const strategyOrders: StraddleReplayOrder[] = orders
    .filter((o) => o.strategyId === strategy.id)
    .map((o) => ({
      id: o.id,
      executionId:
        o.executionId ||
        `${o.side}_${Math.floor(new Date(o.createdAt).getTime() / 1000)}`,
      token: o.token,
      symbol: o.symbol,
      side: o.side,
      quantity: o.quantity,
      price: o.price,
      timestampMs: new Date(o.createdAt).getTime(),
    }));

  const pairedOrders = groupPairedOrders(strategyOrders, ceToken, peToken);

  const sessionKey = `live:${strategy.id}`;
  const chart = buildStraddleChartModel({
    sessionKey,
    isReplay: false,
    points: livePremiumHistory,
    entryHistory,
    exitSummary,
    initialObservationRef: initialCombinedPremium,
    nextPurchaseThreshold,
    additionalPurchasesDisabled,
    isCompleted,
    virtualCutoffMs: null,
    squareOffTimeSec: computeSquareOffEpochSec(
      persistedState.tradingDate,
      squareOffTime,
    ),
    hasLimitedHistory: true,
  });

  const warnings: string[] = [];
  if (!realtimeConnected && strategy.status === "RUNNING") {
    warnings.push("Realtime WebSocket disconnected; falling back to REST polling.");
  }
  if (degraded && degradedReason) {
    warnings.push(degradedReason);
  }

  const latestLiveTimestampMs =
    livePremiumHistory.length > 0
      ? livePremiumHistory[livePremiumHistory.length - 1]!.timestampMs
      : exitSummary?.executedAtMs ??
        (entryHistory.length > 0
          ? entryHistory[entryHistory.length - 1]!.executedAtMs
          : null);

  return {
    source: "LIVE",
    sessionKey,
    strategyId: strategy.id,
    strategyName: strategy.name,
    strategyType: strategy.strategyType,
    underlying: strategy.symbol,
    selectedExpiry: obs?.selectedExpiry ?? persistedState.selectedExpiry ?? trade.expiry ?? "",
    executionMode: strategy.mode,
    strategyStatus: strategy.status,
    livePaperEnabled,
    phase,
    lockedStrike: obs?.lockedStrike ?? persistedState.lockedStrike ?? null,
    ceSymbol: ceContract?.symbol ?? null,
    peSymbol: peContract?.symbol ?? null,
    lotSize,
    currentTimestampMs: latestLiveTimestampMs,
    startTime,
    squareOffTime,
    currentCePrice,
    currentPePrice,
    currentCombinedPremium,
    quoteFreshness,
    quoteFreshnessReason,
    isQuoteStaleOrMissing,
    unrealizedPnl,
    realizedPnl,
    totalPnl,
    initialCombinedPremium,
    firstEntryCombinedPremium:
      entryHistory.length > 0 ? entryHistory[0]!.combinedPremium : null,
    lastEntryCombinedPremium:
      entryHistory.length > 0
        ? entryHistory[entryHistory.length - 1]!.combinedPremium
        : null,
    observationReference,
    nextPurchaseThreshold,
    weightedAvgCombinedEntry,
    exitTarget,
    distanceToNextPurchase,
    distanceToExitTarget,
    additionalPurchasesDisabled,
    initialLots,
    quantityMultiplier,
    maxDoublings,
    entriesCount,
    maxTotalEntries: progression.valid ? progression.maxTotalEntries : maxDoublings + 1,
    doublingsUsed,
    currentLotsPerLeg,
    currentQtyPerLeg,
    maxLotsPerLeg: progression.valid ? progression.maxLotsPerLeg : 0,
    nextEligibleLotsPerLeg,
    nextEligibleQtyPerLeg,
    explanation,
    entryHistory,
    chart,
    positions: mappedPositions,
    pairedOrders,
    logs,
    pendingExit,
    recoveryRequired,
    degraded,
    degradedReason,
    warnings,
    replaySummary: null,
    replayProgress: null,
  };
}
