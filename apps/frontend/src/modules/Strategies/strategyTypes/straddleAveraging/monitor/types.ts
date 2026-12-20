export type StraddleMonitorSource = "LIVE" | "REPLAY";

export type StraddleBadgeVariant =
  | "success"
  | "warning"
  | "danger"
  | "info"
  | "neutral";

export interface StraddleRawEntryRecord {
  entryNumber: number;
  executionId: string;
  executedAtMs: number;
  lotsPerLeg: number;
  qtyPerLeg: number;
  cePrice: number;
  pePrice: number;
  /** Backend StraddleEntryRecord field name. */
  combinedPrice: number;
  ceOrderId?: string | null;
  peOrderId?: string | null;
}

export interface StraddleRawExitSummary {
  executionId: string;
  exitReason: string;
  executedAtMs: number;
  cePrice: number;
  pePrice: number;
  combinedPrice: number;
  qtyPerLeg: number;
  ceOrderId?: string;
  peOrderId?: string;
  ceRealizedPnl?: number;
  peRealizedPnl?: number;
  totalRealizedPnl?: number;
}

export interface StraddlePremiumPoint {
  timestampMs: number;
  cePrice: number;
  pePrice: number;
  combinedPremium: number;
  underlyingPrice?: number | null;
}

export interface StraddleReplayOrder {
  id: string;
  executionId: string;
  token: string;
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  price: number;
  timestampMs: number;
}

export interface StraddleReplayDataQuality {
  resolution: "1m_CANDLE_OPEN_AND_COMPLETED_CLOSE";
  totalLogicalEvents: number;
  evaluatedEvents: number;
  missingOptionEvents: number;
  duplicateCandlesRemoved: number;
  outOfOrderCandlesDetected: boolean;
  invalidCandlesDropped: number;
  warnings: string[];
}

export type StraddleReplayCompletionStatus =
  | "RUNNING"
  | "COMPLETED"
  | "STOPPED_MANUALLY"
  | "INCOMPLETE_MISSING_DATA"
  | "HISTORICAL_DATA_FETCH_FAILED"
  | "BLOCKED_LATE_INITIALIZATION"
  | "RECOVERY_REQUIRED";

export interface StraddleReplayObservabilityPayload {
  replayDate: string;
  selectedExpiry: string;
  historicalResolution: "1m_CANDLE_OPEN_AND_COMPLETED_CLOSE";
  virtualTimestampMs: number | null;
  speed: number;
  completionStatus: StraddleReplayCompletionStatus;
  delayedEodExit: boolean;
  phase: string;
  lockedStrike: number | null;
  lotSize: number | null;
  ceContract: { token: string; symbol: string } | null;
  peContract: { token: string; symbol: string } | null;
  currentCePrice: number | null;
  currentPePrice: number | null;
  combinedPremium: number | null;
  initialCombinedPremium: number | null;
  observationReference: number | null;
  nextEntryThreshold: number | null;
  entriesCount: number;
  doublingsUsed: number;
  totalLotsPerLeg: number;
  totalQtyPerLeg: number;
  weightedAvgCombinedEntry: number | null;
  exitTarget: number | null;
  entries: StraddleRawEntryRecord[];
  exitSummary: StraddleRawExitSummary | null;
  orders: StraddleReplayOrder[];
  premiumSeries: StraddlePremiumPoint[];
  realizedPnl: number;
  unrealizedPnl: number;
  exitReason: string | null;
  fetchError?: string | null;
  dataQuality: StraddleReplayDataQuality;
}

export interface StraddleLiveObservabilityPayload {
  strategyId: string;
  active: boolean;
  livePaperEnabled?: boolean;
  phase: string;
  lockedStrike: number | null;
  lotSize: number | null;
  selectedExpiry: string | null;
  ceContract: { token: string; symbol: string } | null;
  peContract: { token: string; symbol: string } | null;
  cePrice: number | null;
  pePrice: number | null;
  combinedPremium: number | null;
  initialCombinedPremium: number | null;
  observationReference: number | null;
  nextEntryThreshold: number | null;
  entriesCount: number;
  doublingsUsed: number;
  totalLotsPerLeg: number;
  totalQtyPerLeg: number;
  weightedAvgCombinedEntry: number | null;
  exitTarget: number | null;
  exitSummary?: StraddleRawExitSummary | null;
  quoteFreshness: string;
  quoteFreshnessReason: string;
  subscribedTokens: string[];
  queueDepth: number;
  processingLagMs: number;
  degraded: boolean;
  degradedReason: string | null;
  pendingExit: boolean;
  recoveryRequired: boolean;
}

export interface StraddleEntryHistoryRow {
  entryNumber: number;
  executionId: string;
  executedAtMs: number;
  cePrice: number;
  pePrice: number;
  combinedPremium: number;
  lotsPerLeg: number;
  qtyPerLeg: number;
  cumulativeLotsPerLeg: number;
  cumulativeQtyPerLeg: number;
  weightedAvgAfterEntry: number;
  exitTargetAfterEntry: number;
}

export interface StraddleChartSeriesPoint {
  timeSec: number;
  value: number;
}

export interface StraddleChartMarker {
  timeSec: number;
  position: "aboveBar" | "belowBar" | "inBar";
  shape: "arrowUp" | "arrowDown" | "circle" | "square";
  text: string;
  color: string;
}

export interface StraddleChartModel {
  sessionKey: string;
  isReplay: boolean;
  combinedPoints: StraddleChartSeriesPoint[];
  cePoints: StraddleChartSeriesPoint[];
  pePoints: StraddleChartSeriesPoint[];
  weightedAvgStepPoints: StraddleChartSeriesPoint[];
  exitTargetStepPoints: StraddleChartSeriesPoint[];
  initialObservationRef: number | null;
  nextPurchaseThreshold: number | null;
  markers: StraddleChartMarker[];
  squareOffTimeSec: number | null;
  hasLimitedHistory: boolean;
}

export interface StraddleMonitorPosition {
  id: string;
  leg: "CE" | "PE" | "OTHER";
  symbol: string;
  token: string;
  quantity: number;
  avgPrice: number;
  currentPrice: number | null;
  status: "OPEN" | "CLOSED";
  unrealizedPnl: number | null;
  realizedPnl: number;
  totalPnl: number;
}

export interface StraddlePairedOrderGroup {
  executionId: string;
  kind: "BUY_PAIR" | "EXIT_PAIR";
  timestampMs: number;
  ceOrder: { symbol: string; side: string; quantity: number; price: number } | null;
  peOrder: { symbol: string; side: string; quantity: number; price: number } | null;
  combinedPrice: number | null;
  qtyPerLeg: number | null;
}

export interface StraddlePhasePresentation {
  rawPhase: string;
  label: string;
  variant: StraddleBadgeVariant;
}

export interface StraddleReplaySummaryModel {
  replayDate: string;
  selectedExpiry: string;
  historicalResolution: string;
  completionStatus: StraddleReplayCompletionStatus;
  outcomeLabel: string;
  outcomeVariant: StraddleBadgeVariant;
  lockedStrike: number | null;
  lotSize: number | null;
  initialCombinedPremium: number | null;
  pairedPurchasesCount: number;
  totalBuyOrders: number;
  totalSellOrders: number;
  maxAccumulatedLotsPerLeg: number;
  finalWeightedAverage: number | null;
  exitTargetAtCompletion: number | null;
  actualExitCombinedPremium: number | null;
  exitTimestampMs: number | null;
  exitReason: string | null;
  grossRealizedPnl: number;
  remainingOpenPositionsCount: number;
  delayedEodExit: boolean;
  fetchError?: string | null;
  warnings: string[];
  dataQuality: StraddleReplayDataQuality | null;
}

export interface StraddleMonitorViewModel {
  source: StraddleMonitorSource;
  sessionKey: string;
  strategyId: string;
  strategyName: string;
  strategyType: string;
  underlying: string;
  selectedExpiry: string;
  executionMode: string;
  strategyStatus: string;
  livePaperEnabled: boolean;

  phase: StraddlePhasePresentation;
  lockedStrike: number | null;
  ceSymbol: string | null;
  peSymbol: string | null;
  lotSize: number | null;
  currentTimestampMs: number | null;
  startTime: string;
  squareOffTime: string;

  // Quotes & freshness
  currentCePrice: number | null;
  currentPePrice: number | null;
  currentCombinedPremium: number | null;
  quoteFreshness: string;
  quoteFreshnessReason: string | null;
  isQuoteStaleOrMissing: boolean;

  // P&L (gross, never includes fees)
  unrealizedPnl: number | null;
  realizedPnl: number;
  totalPnl: number;

  // Trading levels
  initialCombinedPremium: number | null;
  firstEntryCombinedPremium: number | null;
  lastEntryCombinedPremium: number | null;
  observationReference: number | null;
  nextPurchaseThreshold: number | null;
  weightedAvgCombinedEntry: number | null;
  exitTarget: number | null;
  distanceToNextPurchase: number | null;
  distanceToExitTarget: number | null;
  additionalPurchasesDisabled: boolean;

  // Progression
  initialLots: number;
  quantityMultiplier: number;
  maxDoublings: number;
  entriesCount: number;
  maxTotalEntries: number;
  doublingsUsed: number;
  currentLotsPerLeg: number;
  currentQtyPerLeg: number;
  maxLotsPerLeg: number;
  nextEligibleLotsPerLeg: number | null;
  nextEligibleQtyPerLeg: number | null;

  // Human-readable explanation (presentation only)
  explanation: string;

  // Detailed tables & chart
  entryHistory: StraddleEntryHistoryRow[];
  chart: StraddleChartModel;
  positions: StraddleMonitorPosition[];
  pairedOrders: StraddlePairedOrderGroup[];
  logs: Array<{ id: string; message: string; createdAt: string }>;

  // Health / alerts
  pendingExit: boolean;
  recoveryRequired: boolean;
  degraded: boolean;
  degradedReason: string | null;
  warnings: string[];

  // Replay-only metadata
  replaySummary: StraddleReplaySummaryModel | null;
  replayProgress: {
    currentIndex: number;
    totalEvents: number;
    percent: number;
    speed: number;
    isRunning: boolean;
    isPaused: boolean;
  } | null;
}
