import type {
  ReplayCandle,
  ReplaySession,
} from "../../../../market-replay/replay.types.js";
import { HistoricalFetchError } from "../../../../market-replay/historical-fetch.js";
import { validateStraddleAveragingConfig } from "./config.js";
import {
  deriveStraddleMetrics,
  getIstTradingDate,
  isAtOrAfterSquareOff,
  parseTimeToMinutes,
  selectAtmStraddleContracts,
} from "./engine.js";
import type { StraddleMarketSnapshot } from "./environment.js";
import { StraddleAveragingHandler } from "./handler.js";
import {
  ReplayStraddleExecutionEnvironment,
  type ReplayCompletionStatus,
  type ReplayFaultHooks,
  type ReplayStraddleOrder,
} from "./replay-environment.js";
import {
  createInitialStraddleState,
} from "./engine.js";
import type {
  OptionContractCandidate,
  StraddleAveragingConfig,
  StraddleAveragingState,
  StraddleUnderlyingSymbol,
} from "./types.js";

export interface ReplayDataQualityReport {
  resolution: "1m_CANDLE_OPEN_AND_COMPLETED_CLOSE";
  totalLogicalEvents: number;
  evaluatedEvents: number;
  missingOptionEvents: number;
  duplicateCandlesRemoved: number;
  outOfOrderCandlesDetected: boolean;
  invalidCandlesDropped: number;
  warnings: string[];
}

export interface StraddleReplayPremiumPoint {
  timestampMs: number;
  cePrice: number;
  pePrice: number;
  combinedPremium: number;
  underlyingPrice: number | null;
}

export interface StraddleReplayObservability {
  replayDate: string;
  selectedExpiry: string;
  historicalResolution: "1m_CANDLE_OPEN_AND_COMPLETED_CLOSE";
  virtualTimestampMs: number | null;
  speed: number;
  completionStatus: ReplayCompletionStatus;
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
  entries: StraddleAveragingState["entries"];
  exitSummary: StraddleAveragingState["exitSummary"];
  orders: ReplayStraddleOrder[];
  premiumSeries: StraddleReplayPremiumPoint[];
  realizedPnl: number;
  unrealizedPnl: number;
  exitReason: string | null;
  fetchError: string | null;
  dataQuality: ReplayDataQualityReport;
}

export interface RunStraddleReplayOptions {
  session: ReplaySession;
  config: StraddleAveragingConfig;
  replayDate: string; // YYYY-MM-DD in IST
  selectedExpiry: string;
  underlyingCandles: ReplayCandle[];
  getOptionContracts: (params: {
    symbol: StraddleUnderlyingSymbol;
    expiry: string;
  }) => Promise<OptionContractCandidate[]>;
  fetchOptionCandles: (params: {
    token: string;
    exchange: string;
    date: string;
  }) => Promise<ReplayCandle[]>;
  /** Set false in unit tests for instant deterministic runs without wall-clock sleep. */
  enablePlaybackDelay?: boolean;
  /** Optional hook called between logical events (e.g. for mid-session speed/pause tests). */
  onAfterEvent?: (eventIndex: number, session: ReplaySession) => void | Promise<void>;
  faultHooks?: ReplayFaultHooks;
}

interface NormalizedCandleSet {
  byStartSec: Map<number, ReplayCandle>;
  sortedStartSecs: number[];
  duplicateCount: number;
  outOfOrder: boolean;
  invalidCount: number;
}

function isValidOhlc(c: ReplayCandle): boolean {
  return (
    Number.isFinite(c.time) &&
    c.time > 0 &&
    Number.isFinite(c.open) &&
    c.open > 0 &&
    Number.isFinite(c.high) &&
    c.high > 0 &&
    Number.isFinite(c.low) &&
    c.low > 0 &&
    Number.isFinite(c.close) &&
    c.close > 0 &&
    c.high >= c.low
  );
}

export function normalizeAndValidateCandles(
  raw: readonly ReplayCandle[],
): NormalizedCandleSet {
  let prevTime = -Infinity;
  let outOfOrder = false;
  let invalidCount = 0;
  let duplicateCount = 0;
  const byStartSec = new Map<number, ReplayCandle>();

  for (const c of raw) {
    if (!isValidOhlc(c)) {
      invalidCount++;
      continue;
    }
    if (c.time < prevTime) {
      outOfOrder = true;
    }
    prevTime = c.time;

    if (byStartSec.has(c.time)) {
      duplicateCount++;
      continue; // Keep first valid candle deterministically
    }
    byStartSec.set(c.time, c);
  }

  const sortedStartSecs = Array.from(byStartSec.keys()).sort((a, b) => a - b);
  return {
    byStartSec,
    sortedStartSecs,
    duplicateCount,
    outOfOrder,
    invalidCount,
  };
}

function istTimeToEpochSec(dateStr: string, hhmm: string): number {
  const mins = parseTimeToMinutes(hhmm);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  const iso = `${dateStr}T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00+05:30`;
  return Math.floor(new Date(iso).getTime() / 1000);
}

interface LogicalReplayEvent {
  kind: "INIT_OPEN" | "BAR_CLOSE";
  /** Virtual execution timestamp in epoch seconds. */
  virtualTimeSec: number;
  /** Underlying candle start sec whose price is available at virtualTimeSec. */
  candleStartSec: number;
}

/**
 * Builds the deterministic ordered sequence of logical replay events:
 * 1. `09:20:00 IST` (`INIT_OPEN`): uses 09:20 candle OPEN prices (never close).
 * 2. Completed 1-minute bars (`BAR_CLOSE`): candle starting at `t` becomes
 *    available at `t + 60` using its CLOSE price (strictly non-lookahead).
 * 3. Guarantees an explicit virtual square-off event at `squareOffTime` even if
 *    no underlying candle exists for `squareOffTime - 60`.
 */
export function buildStraddleReplayTimeline(params: {
  replayDate: string;
  startTime: string;
  squareOffTime: string;
  underlyingStartSecs: readonly number[];
}): LogicalReplayEvent[] {
  const startSec = istTimeToEpochSec(params.replayDate, params.startTime);
  const squareOffSec = istTimeToEpochSec(params.replayDate, params.squareOffTime);

  const events: LogicalReplayEvent[] = [];
  const seenBarCloseAtSec = new Set<number>();

  // 1. Initialization event at 09:20:00 IST
  events.push({
    kind: "INIT_OPEN",
    virtualTimeSec: startSec,
    candleStartSec: startSec,
  });

  // 2. Completed 1-minute candle closes starting from the 09:20 bar (available at 09:21:00)
  for (const candleStart of params.underlyingStartSecs) {
    if (candleStart < startSec) continue;
    const availableAtSec = candleStart + 60;
    if (seenBarCloseAtSec.has(availableAtSec)) continue;
    seenBarCloseAtSec.add(availableAtSec);
    events.push({
      kind: "BAR_CLOSE",
      virtualTimeSec: availableAtSec,
      candleStartSec: candleStart,
    });
  }

  // 3. Guarantee an explicit square-off event even if the preceding 1m candle is missing
  if (!seenBarCloseAtSec.has(squareOffSec)) {
    events.push({
      kind: "BAR_CLOSE",
      virtualTimeSec: squareOffSec,
      candleStartSec: squareOffSec - 60,
    });
  }

  // Stable deterministic ordering by virtualTimeSec (INIT_OPEN before BAR_CLOSE if equal)
  events.sort((a, b) => {
    if (a.virtualTimeSec !== b.virtualTimeSec) {
      return a.virtualTimeSec - b.virtualTimeSec;
    }
    return a.kind === "INIT_OPEN" ? -1 : 1;
  });

  return events;
}

/**
 * Runs a deterministic, fully isolated STRADDLE_AVERAGING replay session.
 * Uses the exact same StraddleAveragingHandler and pure engine as live paper
 * trading, with zero PostgreSQL writes and zero live coordinator interaction.
 */
export async function runStraddleReplaySession(
  options: RunStraddleReplayOptions,
): Promise<StraddleReplayObservability> {
  const { session, replayDate, selectedExpiry } = options;
  const config = validateStraddleAveragingConfig({
    ...options.config,
    trade: {
      ...options.config.trade,
      expiry: selectedExpiry,
    },
  });

  const generation = (session.generation ?? 0) + 1;
  session.generation = generation;
  session.expiry = selectedExpiry;

  const warnings: string[] = [];
  const underlying = normalizeAndValidateCandles(options.underlyingCandles);
  if (underlying.outOfOrder) {
    warnings.push("Underlying historical candles were out of order and were deterministically sorted.");
  }
  if (underlying.duplicateCount > 0) {
    warnings.push(`Removed ${underlying.duplicateCount} duplicate underlying candle(s).`);
  }
  if (underlying.invalidCount > 0) {
    warnings.push(`Dropped ${underlying.invalidCount} invalid underlying OHLC candle(s).`);
  }

  const startSec = istTimeToEpochSec(replayDate, config.rules.startTime);
  const squareOffSec = istTimeToEpochSec(replayDate, config.rules.squareOffTime);

  const timeline = buildStraddleReplayTimeline({
    replayDate,
    startTime: config.rules.startTime,
    squareOffTime: config.rules.squareOffTime,
    underlyingStartSecs: underlying.sortedStartSecs,
  });

  const dataQuality: ReplayDataQualityReport = {
    resolution: "1m_CANDLE_OPEN_AND_COMPLETED_CLOSE",
    totalLogicalEvents: timeline.length,
    evaluatedEvents: 0,
    missingOptionEvents: 0,
    duplicateCandlesRemoved: underlying.duplicateCount,
    outOfOrderCandlesDetected: underlying.outOfOrder,
    invalidCandlesDropped: underlying.invalidCount,
    warnings,
  };

  let ceCandlesMap = new Map<number, ReplayCandle>();
  let peCandlesMap = new Map<number, ReplayCandle>();
  let optionCandlesLoadedForTokens: string | null = null;

  let currentEvent: LogicalReplayEvent | null = null;
  let lastCePrice: number | null = null;
  let lastPePrice: number | null = null;
  let delayedEodExit = false;
  let completionStatus: ReplayCompletionStatus = "RUNNING";
  let fetchError: string | null = null;
  let cancelledDuringFetch = false;
  const premiumSeries: StraddleReplayPremiumPoint[] = [];

  const ensureOptionCandlesLoaded = async (
    state: StraddleAveragingState,
  ): Promise<void> => {
    if (!state.ceContract || !state.peContract) return;
    const key = `${state.ceContract.token}:${state.peContract.token}`;
    if (optionCandlesLoadedForTokens === key) return;

    const assertStillActive = () => {
      if (!session.isRunning || session.generation !== generation) {
        cancelledDuringFetch = true;
        throw new HistoricalFetchError({
          kind: "CANCELLED",
          message: "Replay session stopped or replaced during historical option candle fetch",
          retryable: false,
        });
      }
    };

    try {
      assertStillActive();

      // Fetch CE and PE historical option candles SEQUENTIALLY (never Promise.all)
      // so provider burst rate limits are never triggered.
      const rawCe = await options.fetchOptionCandles({
        token: state.ceContract.token,
        exchange: config.trade.exchange,
        date: replayDate,
      });

      assertStillActive();

      const rawPe = await options.fetchOptionCandles({
        token: state.peContract.token,
        exchange: config.trade.exchange,
        date: replayDate,
      });

      assertStillActive();

      const normCe = normalizeAndValidateCandles(rawCe);
      const normPe = normalizeAndValidateCandles(rawPe);
      ceCandlesMap = normCe.byStartSec;
      peCandlesMap = normPe.byStartSec;
      // Mark loaded ONLY after both CE and PE completed without error
      optionCandlesLoadedForTokens = key;

      if (!session.optionCandles) {
        session.optionCandles = new Map();
      }
      session.optionCandles.set(
        state.ceContract.token,
        normCe.sortedStartSecs.map((t) => normCe.byStartSec.get(t)!),
      );
      session.optionCandles.set(
        state.peContract.token,
        normPe.sortedStartSecs.map((t) => normPe.byStartSec.get(t)!),
      );

      if (normCe.invalidCount > 0 || normPe.invalidCount > 0) {
        warnings.push(
          `Dropped invalid option candles (CE=${normCe.invalidCount}, PE=${normPe.invalidCount}).`,
        );
      }
      if (normCe.duplicateCount > 0 || normPe.duplicateCount > 0) {
        dataQuality.duplicateCandlesRemoved +=
          normCe.duplicateCount + normPe.duplicateCount;
      }
    } catch (err: any) {
      if (
        (err instanceof HistoricalFetchError && err.kind === "CANCELLED") ||
        !session.isRunning ||
        session.generation !== generation
      ) {
        cancelledDuringFetch = true;
        throw err;
      }
      fetchError = err?.message || "Failed to fetch historical option candles from provider";
      warnings.push(`Historical option candle fetch failed: ${fetchError}`);
      throw err;
    }
  };

  const getSnapshotForCurrentEvent = async (
    state: StraddleAveragingState,
  ): Promise<StraddleMarketSnapshot> => {
    const ev = currentEvent!;
    const timestampMs = ev.virtualTimeSec * 1000;

    if (state.ceContract && state.peContract) {
      await ensureOptionCandlesLoaded(state);
    }

    const uCandle = underlying.byStartSec.get(ev.candleStartSec);
    const ceCandle = ceCandlesMap.get(ev.candleStartSec);
    const peCandle = peCandlesMap.get(ev.candleStartSec);

    if (ev.kind === "INIT_OPEN") {
      return {
        timestampMs,
        underlyingPrice: uCandle ? uCandle.open : null,
        cePrice: ceCandle ? ceCandle.open : null,
        pePrice: peCandle ? peCandle.open : null,
      };
    }

    // BAR_CLOSE: strictly completed 1-minute candle close (candle started at ev.candleStartSec, completed at ev.virtualTimeSec)
    const ceClose = ceCandle ? ceCandle.close : null;
    const peClose = peCandle ? peCandle.close : null;

    if (
      (state.phase === "OBSERVING" || state.phase === "POSITION_OPEN") &&
      (ceClose === null || peClose === null)
    ) {
      dataQuality.missingOptionEvents++;
      warnings.push(
        `Missing historical option candle for bar ${new Date(ev.candleStartSec * 1000).toISOString()} (CE=${ceClose !== null}, PE=${peClose !== null}); skipped evaluation without fabricating prices.`,
      );
    }

    return {
      timestampMs,
      underlyingPrice: uCandle ? uCandle.close : null,
      cePrice: ceClose,
      pePrice: peClose,
    };
  };

  const initialState = createInitialStraddleState(replayDate);

  const env = new ReplayStraddleExecutionEnvironment({
    session,
    sessionGeneration: generation,
    config,
    initialState,
    getMarketSnapshot: getSnapshotForCurrentEvent,
    getOptionContracts: async (params) => {
      const contracts = await options.getOptionContracts(params);
      // Pre-verify expiry availability without substituting another expiry
      const matching = contracts.filter((c) => c.expiry === selectedExpiry);
      if (matching.length === 0) {
        throw new Error(
          `Historical option contracts unavailable for ${params.symbol} expiry ${selectedExpiry} on ${replayDate}`,
        );
      }
      return matching;
    },
    faultHooks: options.faultHooks,
  });

  const handler = new StraddleAveragingHandler();

  const buildObservability = (): StraddleReplayObservability => {
    const st = env.getStateSnapshot();
    const metrics = deriveStraddleMetrics(st, config.rules);
    const nextEntryThreshold =
      st.observationReference !== null
        ? st.observationReference - config.rules.entryDropPoints
        : null;

    let realizedPnl = 0;
    let unrealizedPnl = 0;
    for (const pos of session.positions) {
      if (pos.status === "CLOSED") {
        realizedPnl += pos.realizedPnl;
      } else {
        unrealizedPnl += pos.pnl;
      }
    }

    return {
      replayDate,
      selectedExpiry,
      historicalResolution: "1m_CANDLE_OPEN_AND_COMPLETED_CLOSE",
      virtualTimestampMs: session.currentTime ? Number(session.currentTime) * 1000 : null,
      speed: session.speed,
      completionStatus,
      delayedEodExit,
      phase: st.phase,
      lockedStrike: st.lockedStrike,
      lotSize: st.lotSize,
      ceContract: st.ceContract
        ? { token: st.ceContract.token, symbol: st.ceContract.symbol }
        : null,
      peContract: st.peContract
        ? { token: st.peContract.token, symbol: st.peContract.symbol }
        : null,
      currentCePrice: lastCePrice,
      currentPePrice: lastPePrice,
      combinedPremium:
        lastCePrice !== null && lastPePrice !== null
          ? lastCePrice + lastPePrice
          : null,
      initialCombinedPremium: st.initialCombinedPremium,
      observationReference: st.observationReference,
      nextEntryThreshold,
      entriesCount: metrics.entriesCount,
      doublingsUsed: metrics.doublingsUsed,
      totalLotsPerLeg: metrics.totalLotsPerLeg,
      totalQtyPerLeg: metrics.totalQtyPerLeg,
      weightedAvgCombinedEntry: metrics.weightedAvgCombinedEntry,
      exitTarget: metrics.exitTarget,
      entries: st.entries,
      exitSummary: st.exitSummary,
      orders: structuredClone(env.orders),
      premiumSeries: premiumSeries.slice(),
      realizedPnl,
      unrealizedPnl,
      exitReason: st.exitReason,
      fetchError,
      dataQuality: structuredClone(dataQuality),
    };
  };

  // Validate 09:20 underlying candle presence up front
  const initUnderlyingCandle = underlying.byStartSec.get(startSec);
  if (!initUnderlyingCandle) {
    warnings.push(
      `Missing 09:20 IST underlying candle for ${config.symbol} on ${replayDate}. Cannot initialize ATM straddle.`,
    );
  }

  for (let i = 0; i < timeline.length; i++) {
    if (!session.isRunning || session.generation !== generation) {
      completionStatus = "STOPPED_MANUALLY";
      break;
    }

    // Pause / step control
    while (
      session.isRunning &&
      session.generation === generation &&
      session.isPaused &&
      !session.shouldStep
    ) {
      await new Promise((r) => setTimeout(r, 10));
    }

    if (!session.isRunning || session.generation !== generation) {
      completionStatus = "STOPPED_MANUALLY";
      break;
    }

    if (session.shouldStep) {
      session.shouldStep = false;
    }

    const ev = timeline[i]!;
    currentEvent = ev;
    session.currentTime = ev.virtualTimeSec;
    session.currentIndex = i;
    session.totalCandles = timeline.length;

    const uCandle = underlying.byStartSec.get(ev.candleStartSec);
    if (uCandle) {
      session.currentUnderlyingPrice =
        ev.kind === "INIT_OPEN" ? uCandle.open : uCandle.close;
    }

    const res = await handler.processEvent({
      userId: session.userId,
      strategyId: session.strategyId,
      config,
      env,
    });

    if (cancelledDuringFetch || !session.isRunning || session.generation !== generation) {
      completionStatus = "STOPPED_MANUALLY";
      break;
    }

    if (fetchError !== null) {
      // Never misclassify a historical provider fetch error as LATE_START_BLOCKED.
      completionStatus = "HISTORICAL_DATA_FETCH_FAILED";
      session.straddleReplay = buildObservability() as unknown as Record<string, unknown>;
      break;
    }

    dataQuality.evaluatedEvents++;

    // Track latest valid historical CE/PE prices for observability & unrealized PnL
    const ceC = ceCandlesMap.get(ev.candleStartSec);
    const peC = peCandlesMap.get(ev.candleStartSec);
    const ceVal = ev.kind === "INIT_OPEN" ? (ceC?.open ?? null) : (ceC?.close ?? null);
    const peVal = ev.kind === "INIT_OPEN" ? (peC?.open ?? null) : (peC?.close ?? null);
    if (ceVal !== null && peVal !== null) {
      lastCePrice = ceVal;
      lastPePrice = peVal;
      const combined = ceVal + peVal;
      session.currentTradePrice = combined;
      env.updateUnrealizedPnl(ceVal, peVal);
      premiumSeries.push({
        timestampMs: ev.virtualTimeSec * 1000,
        cePrice: ceVal,
        pePrice: peVal,
        combinedPremium: combined,
        underlyingPrice: session.currentUnderlyingPrice ?? null,
      });
    }

    if (
      res.action === "EXITED_PAIR" &&
      res.exitResult?.exitReason === "EOD_SQUARE_OFF" &&
      ev.virtualTimeSec > squareOffSec
    ) {
      delayedEodExit = true;
      warnings.push(
        `EOD square-off executed delayed at ${new Date(ev.virtualTimeSec * 1000).toISOString()} due to missing quotes at ${config.rules.squareOffTime} IST.`,
      );
    }

    if (res.action === "RECOVERY_REQUIRED") {
      completionStatus = "RECOVERY_REQUIRED";
    } else if (res.action === "BLOCKED_LATE_INITIALIZATION") {
      completionStatus = "BLOCKED_LATE_INITIALIZATION";
    } else if (res.state.phase === "COMPLETED") {
      completionStatus = "COMPLETED";
    }

    session.straddleReplay = buildObservability() as unknown as Record<string, unknown>;

    if (options.onAfterEvent) {
      await options.onAfterEvent(i, session);
    }

    if (
      res.state.phase === "COMPLETED" ||
      res.state.phase === "LATE_START_BLOCKED" ||
      res.action === "RECOVERY_REQUIRED"
    ) {
      break;
    }

    if (options.enablePlaybackDelay !== false && session.speed > 0) {
      const delayMs = 1000 / session.speed;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }

  // Finalize completion status if loop ended naturally without completing
  const finalState = env.getStateSnapshot();
  if (completionStatus === "RUNNING") {
    if (!session.isRunning || session.generation !== generation) {
      completionStatus = "STOPPED_MANUALLY";
    } else if (finalState.phase === "COMPLETED") {
      completionStatus = "COMPLETED";
    } else if (
      finalState.phase === "POSITION_OPEN" ||
      session.positions.some((p) => p.status === "OPEN")
    ) {
      completionStatus = "INCOMPLETE_MISSING_DATA";
      warnings.push(
        "Replay ended with unresolved open positions due to missing historical exit prices. No exit fill was fabricated.",
      );
    } else {
      completionStatus = "INCOMPLETE_MISSING_DATA";
    }
  }

  if (session.generation === generation) {
    session.isRunning = false;
    session.straddleReplay = buildObservability() as unknown as Record<string, unknown>;
  }

  return buildObservability();
}

export function isValidStraddleReplayDate(dateStr: string): boolean {
  const ts = new Date(`${dateStr}T09:20:00+05:30`).getTime();
  return Number.isFinite(ts) && getIstTradingDate(ts) === dateStr;
}
