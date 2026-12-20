import type { FastifyInstance } from "fastify";

import { AppError } from "../../../../../errors/app-error.js";
import { liveMarketDataService } from "../../../../market-data/live/live-market-data.service.js";
import { liveTickStore, type LiveTickStore } from "../../../../market-data/live/live-tick.store.js";
import type { AngelSubscribeToken, AngelTick } from "../../../../market-data/live/types.js";
import { angelInstrumentProvider } from "../../../../market-data/providers/angel-instrument.provider.js";
import { isStraddleAveragingLivePaperEnabled } from "./activation.js";
import { validateStraddleAveragingConfig } from "./config.js";
import {
  deriveStraddleMetrics,
  getIstDateParts,
  getIstTradingDate,
  isAtOrAfterSquareOff,
  isBeforeStrategyStart,
  parseTimeToMinutes,
} from "./engine.js";
import type { StraddleMarketSnapshot } from "./environment.js";
import { StraddleAveragingHandler, type StraddleHandlerResult } from "./handler.js";
import { PaperStraddleExecutionEnvironment } from "./paper-environment.js";
import {
  StraddlePairedExecutionService,
  buildPairedExitExecutionId,
  type ExecutePairedExitResult,
} from "./paired-execution.service.js";
import {
  DEFAULT_MAX_LEG_SKEW_MS,
  DEFAULT_MAX_QUOTE_AGE_MS,
  validatePairedOptionQuotes,
  validateSingleQuote,
  type CapturedQuote,
  type QuoteFreshnessStatus,
} from "./quote-validator.js";
import {
  STRADDLE_AVERAGING_STRATEGY_TYPE,
  type OptionContractCandidate,
  type StraddleAveragingConfig,
  type StraddleAveragingState,
  type StraddleUnderlyingSymbol,
} from "./types.js";

export const DEFAULT_MAX_QUEUE_DEPTH = 100 as const;
export const DEFAULT_MAX_EVENT_LAG_MS = 5_000 as const;

export type QueuedEventKind = "TICK" | "TIMER" | "MANUAL_EXIT";

export interface StraddleQueuedEvent {
  readonly strategyId: string;
  readonly seq: number;
  readonly kind: QueuedEventKind;
  readonly eventTimestampMs: number;
  readonly triggerToken: string | null;
  readonly capturedUnderlyingQuote: CapturedQuote | null;
  readonly capturedCeQuote: CapturedQuote | null;
  readonly capturedPeQuote: CapturedQuote | null;
  readonly combinedPremium: number | null;
  readonly manualExitResolver?: {
    resolve: (result: ExecutePairedExitResult) => void;
    reject: (err: unknown) => void;
  };
}

export interface StraddleRuntimeObservability {
  strategyId: string;
  active: boolean;
  livePaperEnabled: boolean;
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
  exitSummary: StraddleAveragingState["exitSummary"];
  quoteFreshness: QuoteFreshnessStatus;
  quoteFreshnessReason: string;
  subscribedTokens: string[];
  queueDepth: number;
  processingLagMs: number;
  degraded: boolean;
  degradedReason: string | null;
  pendingExit: boolean;
  recoveryRequired: boolean;
}

export interface MarketDataSubscriptionAdapter {
  start(
    app: FastifyInstance,
    userId: string,
    brokerAccountId: string,
  ): Promise<unknown>;
  subscribe(
    userId: string,
    brokerAccountId: string,
    tokens: AngelSubscribeToken[],
  ): unknown;
  unsubscribe(
    userId: string,
    brokerAccountId: string,
    tokens: AngelSubscribeToken[],
  ): unknown;
  /** Physical re-subscribe without incrementing logical refcounts. */
  resubscribe?(
    userId: string,
    brokerAccountId: string,
    tokens: AngelSubscribeToken[],
  ): unknown;
  /** Subscribe to broker WebSocket reconnection events. */
  onReconnect?(
    listener: (
      brokerAccountId: string,
      reconnectedAtMs: number,
    ) => void | Promise<void>,
  ): () => void;
  getStatus?(
    userId: string,
    brokerAccountId: string,
  ): { connected: boolean };
}

export interface StraddleLiveCoordinatorOptions {
  tickStore?: LiveTickStore;
  marketData?: MarketDataSubscriptionAdapter;
  getOptionContracts?: (params: {
    symbol: StraddleUnderlyingSymbol;
    expiry: string;
  }) => Promise<OptionContractCandidate[]>;
  now?: () => number;
  maxQuoteAgeMs?: number;
  maxLegSkewMs?: number;
  maxQueueDepth?: number;
  maxEventLagMs?: number;
  isLivePaperEnabled?: () => boolean;
}

interface StrategyRuntimeEntry {
  app: FastifyInstance;
  userId: string;
  strategyId: string;
  brokerAccountId: string;
  generation: number;
  config: StraddleAveragingConfig;
  cachedState: StraddleAveragingState;
  ownedSubscriptions: Set<string>; // "${exchangeType}:${token}"
  queue: StraddleQueuedEvent[];
  nextSeq: number;
  draining: boolean;
  degraded: boolean;
  degradedReason: string | null;
  lastProcessingLagMs: number;
  lastQuoteFreshness: QuoteFreshnessStatus;
  lastQuoteFreshnessReason: string;
  lastCePrice: number | null;
  lastPePrice: number | null;
  lastCombinedPremium: number | null;
  pendingExit: boolean;
  pendingExitLogged: boolean;
  recoveryRequired: boolean;
  minAcceptedQuoteTimestampMs: number | null;
  disposed: boolean;
  pairedExecutionService: StraddlePairedExecutionService;
}

function toCapturedQuote(
  tick: AngelTick | null,
  exchange: string,
): CapturedQuote | null {
  if (!tick) return null;
  return {
    token: tick.token,
    exchange,
    ltp: tick.ltp,
    exchangeTimestamp: tick.exchangeTimestamp,
    receivedAt: tick.receivedAt ?? 0,
    sequenceNumber: tick.sequenceNumber,
  };
}

function getStartWindowEpochMs(timestampMs: number, startTime: string): number {
  const parts = getIstDateParts(timestampMs);
  const startMinutes = parseTimeToMinutes(startTime);
  const hours = Math.floor(startMinutes / 60);
  const mins = startMinutes % 60;
  const iso = `${parts.tradingDate}T${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}:00+05:30`;
  return new Date(iso).getTime();
}

export class StraddleLiveCoordinator {
  private readonly entries = new Map<string, StrategyRuntimeEntry>();
  private readonly generations = new Map<string, number>();
  private readonly handler = new StraddleAveragingHandler();
  private readonly tickStore: LiveTickStore;
  private readonly marketData: MarketDataSubscriptionAdapter;
  private readonly contractsProvider: (params: {
    symbol: StraddleUnderlyingSymbol;
    expiry: string;
  }) => Promise<OptionContractCandidate[]>;
  private readonly now: () => number;
  private readonly maxQuoteAgeMs: number;
  private readonly maxLegSkewMs: number;
  private readonly maxQueueDepth: number;
  private readonly maxEventLagMs: number;
  private readonly isLivePaperEnabled: () => boolean;
  private unsubscribeTickStore: (() => void) | null = null;
  private unsubscribeReconnect: (() => void) | null = null;

  constructor(options: StraddleLiveCoordinatorOptions = {}) {
    this.tickStore = options.tickStore ?? liveTickStore;
    this.marketData = options.marketData ?? liveMarketDataService;
    this.contractsProvider =
      options.getOptionContracts ??
      (async (params) => {
        const rows = await angelInstrumentProvider.getOptionContracts(params);
        return rows.map((r) => ({
          ...r,
          optionType: r.optionType as "CE" | "PE",
        }));
      });
    this.now = options.now ?? (() => Date.now());
    this.maxQuoteAgeMs = options.maxQuoteAgeMs ?? DEFAULT_MAX_QUOTE_AGE_MS;
    this.maxLegSkewMs = options.maxLegSkewMs ?? DEFAULT_MAX_LEG_SKEW_MS;
    this.maxQueueDepth = options.maxQueueDepth ?? DEFAULT_MAX_QUEUE_DEPTH;
    this.maxEventLagMs = options.maxEventLagMs ?? DEFAULT_MAX_EVENT_LAG_MS;
    this.isLivePaperEnabled =
      options.isLivePaperEnabled ?? (() => isStraddleAveragingLivePaperEnabled());
  }

  private ensureMarketDataListeners(): void {
    if (!this.unsubscribeTickStore) {
      this.unsubscribeTickStore = this.tickStore.onTick(
        (brokerAccountId, tick) => {
          this.handleIncomingTick(brokerAccountId, tick);
        },
      );
    }
    if (!this.unsubscribeReconnect && this.marketData.onReconnect) {
      this.unsubscribeReconnect = this.marketData.onReconnect(
        (brokerAccountId, reconnectedAtMs) =>
          this.handleBrokerReconnect(brokerAccountId, reconnectedAtMs),
      );
    }
  }

  getRegistrationGeneration(strategyId: string): number {
    return this.entries.get(strategyId)?.generation ?? 0;
  }

  /**
   * Registers a RUNNING STRADDLE_AVERAGING strategy for event-driven tick
   * processing and dynamic subscriptions. Idempotent on repeated start.
   */
  async registerStrategy(params: {
    app: FastifyInstance;
    userId: string;
    strategyId: string;
    brokerAccountId: string;
    config: StraddleAveragingConfig;
    initialState: StraddleAveragingState;
    minAcceptedQuoteTimestampMs?: number | null;
    pairedExecutionService?: StraddlePairedExecutionService;
  }): Promise<void> {
    if (this.entries.has(params.strategyId)) {
      // Idempotent: never create duplicate queues or duplicate subscriptions.
      return;
    }

    this.ensureMarketDataListeners();

    const nextGen = (this.generations.get(params.strategyId) ?? 0) + 1;
    this.generations.set(params.strategyId, nextGen);

    const entry: StrategyRuntimeEntry = {
      app: params.app,
      userId: params.userId,
      strategyId: params.strategyId,
      brokerAccountId: params.brokerAccountId,
      generation: nextGen,
      config: params.config,
      cachedState: params.initialState,
      ownedSubscriptions: new Set<string>(),
      queue: [],
      nextSeq: 1,
      draining: false,
      degraded: false,
      degradedReason: null,
      lastProcessingLagMs: 0,
      lastQuoteFreshness: "WAITING_FOR_QUOTES",
      lastQuoteFreshnessReason: "Awaiting fresh market quotes",
      lastCePrice: null,
      lastPePrice: null,
      lastCombinedPremium: null,
      pendingExit: false,
      pendingExitLogged: false,
      recoveryRequired: false,
      minAcceptedQuoteTimestampMs: params.minAcceptedQuoteTimestampMs ?? null,
      disposed: false,
      pairedExecutionService:
        params.pairedExecutionService ??
        new StraddlePairedExecutionService({ db: params.app.db }),
    };

    this.entries.set(params.strategyId, entry);

    // Ensure underlying subscription is active, plus locked CE/PE if already initialized.
    await this.syncSubscriptions(entry);
  }

  /**
   * Unregisters a strategy and releases only the market-data subscriptions
   * owned by this strategy (preserving shared subscriptions of other consumers).
   * If `expectedGeneration` is supplied, only unregisters if the active entry
   * still matches that generation (preventing a stale reset from removing a
   * concurrently started runtime).
   */
  unregisterStrategy(strategyId: string, expectedGeneration?: number): void {
    const entry = this.entries.get(strategyId);
    if (!entry) return;
    if (
      expectedGeneration !== undefined &&
      expectedGeneration > 0 &&
      entry.generation !== expectedGeneration
    ) {
      return;
    }

    entry.disposed = true;
    this.entries.delete(strategyId);
    this.releaseAllOwnedSubscriptions(entry);

    // Reject any pending manual exit promises cleanly.
    for (const ev of entry.queue) {
      if (ev.manualExitResolver) {
        ev.manualExitResolver.reject(
          new AppError(
            "Strategy unregistered before manual exit completed",
            409,
            "STRATEGY_UNREGISTERED",
          ),
        );
      }
    }
    entry.queue.length = 0;
  }

  /**
   * Called on WebSocket reconnection for a broker account:
   * - Invalidates stale cached quotes and drops queued pre-disconnection TICK snapshots.
   * - Restores physical subscriptions without incrementing logical ownership refcounts
   *   (AngelWebSocketClient already restores physical subscriptions on reconnect; if
   *   `marketData.resubscribe` is provided, calls it without incrementing refcounts).
   * - Never re-initializes an already-initialized strategy.
   */
  async handleBrokerReconnect(
    brokerAccountId: string,
    reconnectedAtMs: number = this.now(),
  ): Promise<void> {
    for (const entry of this.entries.values()) {
      if (entry.brokerAccountId !== brokerAccountId || entry.disposed) {
        continue;
      }

      entry.minAcceptedQuoteTimestampMs = reconnectedAtMs;
      entry.lastQuoteFreshness = "WAITING_FOR_QUOTES";
      entry.lastQuoteFreshnessReason =
        "Broker reconnected; awaiting fresh post-reconnect quotes";
      entry.lastCePrice = null;
      entry.lastPePrice = null;
      entry.lastCombinedPremium = null;

      // Discard queued pre-disconnection TICK snapshots so they cannot trigger
      // unsafe new purchases after reconnection (preserve MANUAL_EXIT & TIMER).
      entry.queue = entry.queue.filter(
        (ev) => ev.kind !== "TICK" || ev.eventTimestampMs >= reconnectedAtMs,
      );

      // Restore physical subscriptions WITHOUT calling marketData.subscribe()
      // (which would inflate logical subscription refcounts).
      const toRestore = this.parseOwnedSubscriptionGroups(
        entry.ownedSubscriptions,
      );
      if (toRestore.length > 0 && this.marketData.resubscribe) {
        try {
          this.marketData.resubscribe(
            entry.userId,
            entry.brokerAccountId,
            toRestore,
          );
        } catch (err: any) {
          entry.app.log?.warn?.(
            `[StraddleLiveCoordinator] Failed to restore physical subscriptions on reconnect for ${entry.strategyId}: ${err?.message}`,
          );
        }
      }
    }
  }

  /**
   * Backend restart recovery: inspects persisted RUNNING STRADDLE_AVERAGING
   * PAPER strategies, restores subscriptions from persisted locked contracts,
   * preserves all entry history/positions, and requires fresh post-restart quotes.
   */
  async recoverRunningStrategies(
    app: FastifyInstance,
    recoveredAtMs: number = this.now(),
  ): Promise<number> {
    if (!this.isLivePaperEnabled()) {
      return 0;
    }

    const running = await app.db.strategy.findMany({
      where: {
        strategyType: STRADDLE_AVERAGING_STRATEGY_TYPE,
        status: "RUNNING",
        mode: "PAPER",
      },
    });

    let recoveredCount = 0;
    for (const row of running) {
      if (!row.brokerAccountId) continue;

      try {
        const config = validateStraddleAveragingConfig({
          name: row.name,
          symbol: row.symbol,
          instrumentType: row.instrumentType,
          rules: row.rules,
          trade: row.trade,
          risk: row.risk ?? {},
        });

        const state = (row.state || {}) as unknown as StraddleAveragingState;

        // Already completed or blocked strategies do not need live monitoring.
        if (
          state.phase === "COMPLETED" ||
          state.phase === "LATE_START_BLOCKED"
        ) {
          continue;
        }

        await this.marketData.start(app, row.userId, row.brokerAccountId);
        await this.registerStrategy({
          app,
          userId: row.userId,
          strategyId: row.id,
          brokerAccountId: row.brokerAccountId,
          config,
          initialState: state,
          // Wait for fresh post-restart quotes; never trade on stale cached ticks.
          minAcceptedQuoteTimestampMs: recoveredAtMs,
        });
        recoveredCount++;
      } catch (err: any) {
        app.log?.error?.(
          err,
          `[StraddleLiveCoordinator] Failed to recover strategy ${row.id}: ${err?.message}`,
        );
      }
    }

    return recoveredCount;
  }

  /**
   * Driven by the existing 1-second timer in StrategyRunnerService.
   * ONLY enqueues time-boundary events (09:20 initialization/window expiry,
   * EOD square-off / no-entry completion, previous-day recovery).
   * Never polls for ordinary entry/target ticks.
   */
  onTimerTick(nowMs: number = this.now()): void {
    for (const entry of this.entries.values()) {
      if (entry.disposed) continue;

      const state = entry.cachedState;
      if (
        state.phase === "COMPLETED" ||
        state.phase === "LATE_START_BLOCKED"
      ) {
        continue;
      }

      const eventDate = getIstTradingDate(nowMs);
      const isPreviousDay =
        state.tradingDate !== null && state.tradingDate < eventDate;
      const needsInitCheck =
        (state.phase === "WAITING_FOR_START" || state.phase === "INITIALIZING") &&
        !isBeforeStrategyStart(nowMs, entry.config.rules.startTime);
      const needsEodCheck = isAtOrAfterSquareOff(
        nowMs,
        entry.config.rules.squareOffTime,
      );

      if (!isPreviousDay && !needsInitCheck && !needsEodCheck) {
        continue;
      }

      // Avoid queueing duplicate TIMER events if one is already pending.
      if (entry.queue.some((ev) => ev.kind === "TIMER")) {
        continue;
      }

      this.enqueueCapturedEvent(entry, "TIMER", null, nowMs);
    }
  }

  /**
   * Coordinates an authorized manual paired exit through the strategy's
   * sequential event queue + StraddlePairedExecutionService.
   */
  async executeManualPairedExit(params: {
    app: FastifyInstance;
    userId: string;
    strategyId: string;
    timestampMs?: number;
  }): Promise<ExecutePairedExitResult> {
    const nowMs = params.timestampMs ?? this.now();
    const entry = this.entries.get(params.strategyId);

    // If strategy is active in coordinator, serialize through its ordered queue
    // so it never races with in-flight tick or timer evaluations.
    if (entry && !entry.disposed) {
      return new Promise<ExecutePairedExitResult>((resolve, reject) => {
        const underlyingTick = this.tickStore.getTick(
          entry.brokerAccountId,
          entry.config.rules.underlyingToken,
        );
        const ceTick = entry.cachedState.ceContract
          ? this.tickStore.getTick(
              entry.brokerAccountId,
              entry.cachedState.ceContract.token,
            )
          : null;
        const peTick = entry.cachedState.peContract
          ? this.tickStore.getTick(
              entry.brokerAccountId,
              entry.cachedState.peContract.token,
            )
          : null;

        const ceQuote = toCapturedQuote(ceTick, entry.config.trade.exchange);
        const peQuote = toCapturedQuote(peTick, entry.config.trade.exchange);

        const event: StraddleQueuedEvent = {
          strategyId: entry.strategyId,
          seq: entry.nextSeq++,
          kind: "MANUAL_EXIT",
          eventTimestampMs: nowMs,
          triggerToken: null,
          capturedUnderlyingQuote: toCapturedQuote(
            underlyingTick,
            entry.config.rules.underlyingExchange,
          ),
          capturedCeQuote: ceQuote,
          capturedPeQuote: peQuote,
          combinedPremium:
            ceQuote && peQuote && ceQuote.ltp > 0 && peQuote.ltp > 0
              ? ceQuote.ltp + peQuote.ltp
              : null,
          manualExitResolver: { resolve, reject },
        };

        entry.queue.push(event);
        void this.drainQueue(entry);
      });
    }

    // Fallback when strategy is not currently registered in memory (e.g. STOPPED
    // with open positions): still require fresh valid quotes and atomic paired exit.
    const row = await params.app.db.strategy.findUnique({
      where: { id: params.strategyId },
    });
    if (!row || row.userId !== params.userId) {
      throw new AppError("Strategy not found", 404, "STRATEGY_NOT_FOUND");
    }
    if (!row.brokerAccountId) {
      throw new AppError(
        "Broker account missing for manual paired exit",
        400,
        "STRATEGY_BROKER_ACCOUNT_REQUIRED",
      );
    }

    const state = (row.state || {}) as unknown as StraddleAveragingState;
    if (!state.ceContract || !state.peContract || !state.tradingDate) {
      throw new AppError(
        "Cannot execute manual paired exit: locked contracts or tradingDate missing",
        409,
        "RECOVERY_REQUIRED",
      );
    }

    const ceQuote = toCapturedQuote(
      this.tickStore.getTick(row.brokerAccountId, state.ceContract.token),
      "NFO",
    );
    const peQuote = toCapturedQuote(
      this.tickStore.getTick(row.brokerAccountId, state.peContract.token),
      "NFO",
    );

    const validation = validatePairedOptionQuotes({
      ceQuote,
      peQuote,
      expectedCeToken: state.ceContract.token,
      expectedPeToken: state.peContract.token,
      expectedExchange: "NFO",
      evaluationTimestampMs: nowMs,
      config: {
        maxQuoteAgeMs: this.maxQuoteAgeMs,
        maxLegSkewMs: this.maxLegSkewMs,
      },
    });

    if (!validation.valid || !validation.cePrice || !validation.pePrice) {
      throw new AppError(
        `Manual paired exit could not complete: ${validation.reason}`,
        409,
        "STRADDLE_EXIT_QUOTES_UNAVAILABLE",
      );
    }

    const pairedSvc = new StraddlePairedExecutionService({ db: params.app.db });
    return pairedSvc.executePairedExit({
      userId: params.userId,
      strategyId: params.strategyId,
      executionId: buildPairedExitExecutionId(
        params.strategyId,
        state.tradingDate,
        "MANUAL",
      ),
      tradingDate: state.tradingDate,
      exitReason: "MANUAL",
      authorizedByUser: true,
      cePrice: validation.cePrice,
      pePrice: validation.pePrice,
      timestampMs: nowMs,
    });
  }

  /**
   * Returns rich runtime observability for a strategy without writing to Postgres.
   */
  getObservabilitySnapshot(
    strategyId: string,
  ): StraddleRuntimeObservability | null {
    const entry = this.entries.get(strategyId);
    if (!entry) return null;

    const state = entry.cachedState;
    const metrics = deriveStraddleMetrics(state, entry.config.rules);
    const nextEntryThreshold =
      state.observationReference !== null
        ? state.observationReference - entry.config.rules.entryDropPoints
        : null;

    return {
      strategyId,
      active: !entry.disposed,
      livePaperEnabled: this.isLivePaperEnabled(),
      phase: state.phase,
      lockedStrike: state.lockedStrike,
      lotSize: state.lotSize,
      selectedExpiry: state.selectedExpiry,
      ceContract: state.ceContract
        ? { token: state.ceContract.token, symbol: state.ceContract.symbol }
        : null,
      peContract: state.peContract
        ? { token: state.peContract.token, symbol: state.peContract.symbol }
        : null,
      cePrice: entry.lastCePrice,
      pePrice: entry.lastPePrice,
      combinedPremium: entry.lastCombinedPremium,
      initialCombinedPremium: state.initialCombinedPremium,
      observationReference: state.observationReference,
      nextEntryThreshold,
      entriesCount: metrics.entriesCount,
      doublingsUsed: metrics.doublingsUsed,
      totalLotsPerLeg: metrics.totalLotsPerLeg,
      totalQtyPerLeg: metrics.totalQtyPerLeg,
      weightedAvgCombinedEntry: metrics.weightedAvgCombinedEntry,
      exitTarget: metrics.exitTarget,
      exitSummary: state.exitSummary,
      quoteFreshness: entry.lastQuoteFreshness,
      quoteFreshnessReason: entry.lastQuoteFreshnessReason,
      subscribedTokens: Array.from(entry.ownedSubscriptions),
      queueDepth: entry.queue.length,
      processingLagMs: entry.lastProcessingLagMs,
      degraded: entry.degraded,
      degradedReason: entry.degradedReason,
      pendingExit: entry.pendingExit,
      recoveryRequired: entry.recoveryRequired,
    };
  }

  /**
   * Waits for all currently queued events for a strategy to finish draining
   * (useful for deterministic testing and graceful shutdown).
   */
  async flushStrategy(strategyId: string): Promise<void> {
    const entry = this.entries.get(strategyId);
    if (!entry) return;
    while (entry.draining || entry.queue.length > 0) {
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  shutdown(): void {
    for (const strategyId of Array.from(this.entries.keys())) {
      this.unregisterStrategy(strategyId);
    }
    if (this.unsubscribeTickStore) {
      this.unsubscribeTickStore();
      this.unsubscribeTickStore = null;
    }
    if (this.unsubscribeReconnect) {
      this.unsubscribeReconnect();
      this.unsubscribeReconnect = null;
    }
  }

  private handleIncomingTick(brokerAccountId: string, tick: AngelTick): void {
    const nowMs = tick.receivedAt ?? this.now();

    for (const entry of this.entries.values()) {
      if (entry.disposed || entry.brokerAccountId !== brokerAccountId) {
        continue;
      }

      const state = entry.cachedState;
      if (
        state.phase === "COMPLETED" ||
        state.phase === "LATE_START_BLOCKED"
      ) {
        continue;
      }

      const isUnderlying = tick.token === entry.config.rules.underlyingToken;
      const isCe = state.ceContract?.token === tick.token;
      const isPe = state.peContract?.token === tick.token;

      // Ignore unrelated instrument ticks completely.
      if (!isUnderlying && !isCe && !isPe) {
        continue;
      }

      // After initialization, only CE/PE ticks trigger evaluation (underlying
      // price changes must never change locked contracts or trigger noise).
      if (
        (state.phase === "OBSERVING" || state.phase === "POSITION_OPEN") &&
        isUnderlying &&
        !isCe &&
        !isPe
      ) {
        continue;
      }

      this.enqueueCapturedEvent(entry, "TICK", tick.token, nowMs);
    }
  }

  private enqueueCapturedEvent(
    entry: StrategyRuntimeEntry,
    kind: "TICK" | "TIMER",
    triggerToken: string | null,
    eventTimestampMs: number,
  ): void {
    // Capture immutable quotes at event receipt time — never substitute later quotes.
    const underlyingTick = this.tickStore.getTick(
      entry.brokerAccountId,
      entry.config.rules.underlyingToken,
    );
    const ceTick = entry.cachedState.ceContract
      ? this.tickStore.getTick(
          entry.brokerAccountId,
          entry.cachedState.ceContract.token,
        )
      : null;
    const peTick = entry.cachedState.peContract
      ? this.tickStore.getTick(
          entry.brokerAccountId,
          entry.cachedState.peContract.token,
        )
      : null;

    const capturedUnderlyingQuote = toCapturedQuote(
      underlyingTick,
      entry.config.rules.underlyingExchange,
    );
    const capturedCeQuote = toCapturedQuote(ceTick, entry.config.trade.exchange);
    const capturedPeQuote = toCapturedQuote(peTick, entry.config.trade.exchange);

    const combinedPremium =
      capturedCeQuote &&
      capturedPeQuote &&
      capturedCeQuote.ltp > 0 &&
      capturedPeQuote.ltp > 0
        ? capturedCeQuote.ltp + capturedPeQuote.ltp
        : null;

    const event: StraddleQueuedEvent = {
      strategyId: entry.strategyId,
      seq: entry.nextSeq++,
      kind,
      eventTimestampMs,
      triggerToken,
      capturedUnderlyingQuote,
      capturedCeQuote,
      capturedPeQuote,
      combinedPremium,
    };

    entry.queue.push(event);

    if (entry.queue.length >= this.maxQueueDepth) {
      entry.degraded = true;
      entry.degradedReason = `Event queue depth (${entry.queue.length}) reached overload threshold (${this.maxQueueDepth}); new entries paused`;
    }

    void this.drainQueue(entry);
  }

  private async drainQueue(entry: StrategyRuntimeEntry): Promise<void> {
    if (entry.draining) {
      return;
    }

    entry.draining = true;
    try {
      while (!entry.disposed && entry.queue.length > 0) {
        const event = entry.queue.shift()!;
        await this.processSingleQueuedEvent(entry, event);
      }
    } finally {
      entry.draining = false;
    }
  }

  private async processSingleQueuedEvent(
    entry: StrategyRuntimeEntry,
    event: StraddleQueuedEvent,
  ): Promise<void> {
    const processingNowMs = this.now();
    const lagMs = Math.max(0, processingNowMs - event.eventTimestampMs);
    entry.lastProcessingLagMs = lagMs;

    const overloaded =
      entry.queue.length >= this.maxQueueDepth || lagMs > this.maxEventLagMs;
    if (overloaded) {
      entry.degraded = true;
      entry.degradedReason =
        lagMs > this.maxEventLagMs
          ? `Event processing lag (${lagMs}ms) exceeded ${this.maxEventLagMs}ms; blocking unsafe new entries`
          : `Event queue depth (${entry.queue.length}) exceeded ${this.maxQueueDepth}; blocking unsafe new entries`;
    } else if (entry.degraded) {
      entry.degraded = false;
      entry.degradedReason = null;
    }

    if (event.kind === "MANUAL_EXIT" && event.manualExitResolver) {
      await this.processManualExitEvent(entry, event);
      return;
    }

    // Short-circuit queued events for completed or blocked cycles.
    if (
      entry.cachedState.phase === "COMPLETED" ||
      entry.cachedState.phase === "LATE_START_BLOCKED"
    ) {
      return;
    }

    // Build an immutable market snapshot from the captured event quotes ONLY.
    const snapshot = this.buildValidatedSnapshotForEvent(entry, event);

    // If overloaded/lagged on a TICK before square-off, prevent unsafe new BUY_PAIR
    // by suppressing entry evaluation when not yet at target or square-off.
    const env = new PaperStraddleExecutionEnvironment({
      db: entry.app.db,
      userId: entry.userId,
      strategyId: entry.strategyId,
      getMarketSnapshot: async () => snapshot,
      getOptionContracts: (p) => this.contractsProvider(p),
      pairedExecutionService: entry.pairedExecutionService,
    });

    // Wrap executePairedBuy to enforce overload protection against stale-price buys.
    const guardedEnv = overloaded
      ? {
          ...env,
          isReplay: env.isReplay,
          loadState: () => env.loadState(),
          getMarketSnapshot: (s: StraddleAveragingState) =>
            env.getMarketSnapshot(s),
          getOptionContracts: (p: {
            symbol: StraddleUnderlyingSymbol;
            expiry: string;
          }) => env.getOptionContracts(p),
          lockContracts: (i: any) => env.lockContracts(i),
          confirmInitialization: (i: any) => env.confirmInitialization(i),
          blockLateInitialization: (i: any) => env.blockLateInitialization(i),
          executePairedBuy: async () => {
            throw new AppError(
              entry.degradedReason ||
                "Blocked new paired buy due to degraded queue lag/overload",
              503,
              "STRADDLE_QUEUE_DEGRADED",
            );
          },
          executePairedExit: (i: any) => env.executePairedExit(i),
          completeNoEntryDay: (i: any) => env.completeNoEntryDay(i),
          addLog: (m: string, meta?: Record<string, unknown>) =>
            env.addLog(m, meta),
        }
      : env;

    let result: StraddleHandlerResult;
    try {
      result = await this.handler.processEvent({
        userId: entry.userId,
        strategyId: entry.strategyId,
        config: entry.config,
        env: guardedEnv,
      });
    } catch (err: any) {
      entry.app.log?.error?.(
        err,
        `[StraddleLiveCoordinator] Event #${event.seq} failed for ${entry.strategyId}: ${err?.message}`,
      );
      return;
    }

    entry.cachedState = result.state;

    // Dynamically subscribe to locked CE/PE tokens as soon as contracts are locked.
    if (
      result.state.ceContract &&
      result.state.peContract &&
      (result.action === "INITIALIZING" || result.action === "INITIALIZED")
    ) {
      await this.syncSubscriptions(entry);
    }

    if (result.action === "RECOVERY_REQUIRED") {
      entry.recoveryRequired = true;
    }

    // Track pending EOD exit when at/after square-off with open positions and missing quotes.
    if (
      isAtOrAfterSquareOff(
        event.eventTimestampMs,
        entry.config.rules.squareOffTime,
      ) &&
      result.state.phase === "POSITION_OPEN"
    ) {
      entry.pendingExit = true;
      if (!entry.pendingExitLogged) {
        entry.pendingExitLogged = true;
        await env.addLog(
          `[EOD PENDING] Square-off reached at ${entry.config.rules.squareOffTime} IST but valid CE/PE quotes are unavailable (${entry.lastQuoteFreshnessReason}). Retaining open positions and retrying on valid quotes.`,
          { timestampMs: event.eventTimestampMs },
        );
      }
    }

    // Release subscriptions & unregister on completed or blocked cycle.
    if (
      result.state.phase === "COMPLETED" ||
      result.state.phase === "LATE_START_BLOCKED"
    ) {
      entry.pendingExit = false;
      this.unregisterStrategy(entry.strategyId);
    }
  }

  private async processManualExitEvent(
    entry: StrategyRuntimeEntry,
    event: StraddleQueuedEvent,
  ): Promise<void> {
    const resolver = event.manualExitResolver!;
    try {
      const env = new PaperStraddleExecutionEnvironment({
        db: entry.app.db,
        userId: entry.userId,
        strategyId: entry.strategyId,
        getMarketSnapshot: async () => ({
          timestampMs: event.eventTimestampMs,
        }),
        getOptionContracts: (p) => this.contractsProvider(p),
        pairedExecutionService: entry.pairedExecutionService,
      });

      const latestState = await env.loadState();
      entry.cachedState = latestState;

      if (
        !latestState.ceContract ||
        !latestState.peContract ||
        !latestState.tradingDate
      ) {
        throw new AppError(
          "Cannot execute manual paired exit: locked contracts or tradingDate missing",
          409,
          "RECOVERY_REQUIRED",
        );
      }

      const validation = validatePairedOptionQuotes({
        ceQuote: event.capturedCeQuote,
        peQuote: event.capturedPeQuote,
        expectedCeToken: latestState.ceContract.token,
        expectedPeToken: latestState.peContract.token,
        expectedExchange: entry.config.trade.exchange,
        evaluationTimestampMs: event.eventTimestampMs,
        config: {
          maxQuoteAgeMs: this.maxQuoteAgeMs,
          maxLegSkewMs: this.maxLegSkewMs,
          minAcceptedTimestampMs: entry.minAcceptedQuoteTimestampMs,
        },
      });

      entry.lastQuoteFreshness = validation.status;
      entry.lastQuoteFreshnessReason = validation.reason;

      if (!validation.valid || !validation.cePrice || !validation.pePrice) {
        throw new AppError(
          `Manual paired exit could not complete: ${validation.reason}`,
          409,
          "STRADDLE_EXIT_QUOTES_UNAVAILABLE",
        );
      }

      const exitResult = await entry.pairedExecutionService.executePairedExit({
        userId: entry.userId,
        strategyId: entry.strategyId,
        executionId: buildPairedExitExecutionId(
          entry.strategyId,
          latestState.tradingDate,
          "MANUAL",
        ),
        tradingDate: latestState.tradingDate,
        exitReason: "MANUAL",
        authorizedByUser: true,
        cePrice: validation.cePrice,
        pePrice: validation.pePrice,
        timestampMs: event.eventTimestampMs,
      });

      entry.cachedState = exitResult.state;
      entry.pendingExit = false;
      this.unregisterStrategy(entry.strategyId);
      resolver.resolve(exitResult);
    } catch (err) {
      resolver.reject(err);
    }
  }

  private buildValidatedSnapshotForEvent(
    entry: StrategyRuntimeEntry,
    event: StraddleQueuedEvent,
  ): StraddleMarketSnapshot {
    const state = entry.cachedState;
    const isInitializing =
      state.phase === "WAITING_FOR_START" || state.phase === "INITIALIZING";

    // During 09:20 initialization, reject stale pre-start quotes (< 09:20:00 IST).
    let minTs = entry.minAcceptedQuoteTimestampMs;
    if (isInitializing && !isBeforeStrategyStart(event.eventTimestampMs, entry.config.rules.startTime)) {
      const startWindowMs = getStartWindowEpochMs(
        event.eventTimestampMs,
        entry.config.rules.startTime,
      );
      minTs = minTs !== null ? Math.max(minTs, startWindowMs) : startWindowMs;
    }

    const underlyingCheck = validateSingleQuote({
      quote: event.capturedUnderlyingQuote,
      expectedToken: entry.config.rules.underlyingToken,
      expectedExchange: entry.config.rules.underlyingExchange,
      evaluationTimestampMs: event.eventTimestampMs,
      config: {
        maxQuoteAgeMs: this.maxQuoteAgeMs,
        minAcceptedTimestampMs: minTs,
      },
    });

    let cePrice: number | null = null;
    let pePrice: number | null = null;

    if (state.ceContract && state.peContract) {
      const pairCheck = validatePairedOptionQuotes({
        ceQuote: event.capturedCeQuote,
        peQuote: event.capturedPeQuote,
        expectedCeToken: state.ceContract.token,
        expectedPeToken: state.peContract.token,
        expectedExchange: entry.config.trade.exchange,
        evaluationTimestampMs: event.eventTimestampMs,
        config: {
          maxQuoteAgeMs: this.maxQuoteAgeMs,
          maxLegSkewMs: this.maxLegSkewMs,
          minAcceptedTimestampMs: minTs,
        },
      });

      entry.lastQuoteFreshness = pairCheck.status;
      entry.lastQuoteFreshnessReason = pairCheck.reason;

      if (pairCheck.valid) {
        cePrice = pairCheck.cePrice;
        pePrice = pairCheck.pePrice;
        entry.lastCePrice = cePrice;
        entry.lastPePrice = pePrice;
        entry.lastCombinedPremium = pairCheck.combinedPremium;
      }
    } else {
      entry.lastQuoteFreshness = underlyingCheck.status;
      entry.lastQuoteFreshnessReason = underlyingCheck.reason;
    }

    return {
      timestampMs: event.eventTimestampMs,
      underlyingPrice: underlyingCheck.valid
        ? event.capturedUnderlyingQuote!.ltp
        : null,
      cePrice,
      pePrice,
    };
  }

  private async syncSubscriptions(entry: StrategyRuntimeEntry): Promise<void> {
    const desired = new Set<string>();
    desired.add(
      `${entry.config.rules.underlyingExchangeType}:${entry.config.rules.underlyingToken}`,
    );

    if (entry.cachedState.ceContract?.token) {
      desired.add(
        `${entry.config.trade.exchangeType}:${entry.cachedState.ceContract.token}`,
      );
    }
    if (entry.cachedState.peContract?.token) {
      desired.add(
        `${entry.config.trade.exchangeType}:${entry.cachedState.peContract.token}`,
      );
    }

    const toSubscribe = new Set<string>();
    for (const key of desired) {
      if (!entry.ownedSubscriptions.has(key)) {
        toSubscribe.add(key);
      }
    }

    if (toSubscribe.size === 0) return;

    const groups = this.parseOwnedSubscriptionGroups(toSubscribe);
    this.marketData.subscribe(entry.userId, entry.brokerAccountId, groups);

    for (const key of toSubscribe) {
      entry.ownedSubscriptions.add(key);
    }
  }

  private releaseAllOwnedSubscriptions(entry: StrategyRuntimeEntry): void {
    if (entry.ownedSubscriptions.size === 0) return;
    const groups = this.parseOwnedSubscriptionGroups(entry.ownedSubscriptions);
    entry.ownedSubscriptions.clear();
    try {
      this.marketData.unsubscribe(entry.userId, entry.brokerAccountId, groups);
    } catch {
      // Safe best-effort unsubscribe when broker WS is already closed.
    }
  }

  private parseOwnedSubscriptionGroups(
    keys: Set<string>,
  ): AngelSubscribeToken[] {
    const byExchange = new Map<number, string[]>();
    for (const key of keys) {
      const [exStr, token] = key.split(":");
      if (!exStr || !token) continue;
      const ex = Number(exStr);
      const list = byExchange.get(ex) ?? [];
      list.push(token);
      byExchange.set(ex, list);
    }
    return Array.from(byExchange.entries()).map(([exchangeType, tokens]) => ({
      exchangeType: exchangeType as AngelSubscribeToken["exchangeType"],
      tokens,
    }));
  }
}

export const straddleLiveCoordinator = new StraddleLiveCoordinator();
