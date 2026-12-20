import { AppError } from "../../../../../errors/app-error.js";
import type {
  ReplayLog,
  ReplayPosition,
  ReplaySession,
} from "../../../../market-replay/replay.types.js";
import { PaperTradingService } from "../../../../paper-trading/service.js";
import { PRISMA_INT32_MAX, validateStraddleAveragingConfig } from "./config.js";
import {
  PRICE_COMPARISON_EPSILON,
  applyContractsLocked,
  applyDayCompletedWithoutTrades,
  applyInitializationBlocked,
  applyInitializationConfirmed,
  applyPairedBuyConfirmed,
  applyPairedExitConfirmed,
  calculateCombinedPremium,
  calculateEntryQuantity,
  deriveStraddleMetrics,
  evaluateStraddleTick,
  getIstTradingDate,
  validateQuantityProgressionForLotSize,
} from "./engine.js";
import type {
  BlockLateInitializationInput,
  ConfirmInitializationInput,
  LockContractsInput,
  StraddleExecutionEnvironment,
  StraddleMarketSnapshot,
} from "./environment.js";
import {
  formatStraddleEntryLog,
  formatStraddleExitLog,
  formatStraddleInitLog,
} from "./log-formatters.js";
import type {
  CompleteNoEntryDayInput,
  CompleteNoEntryDayResult,
  ExecutePairedBuyInput,
  ExecutePairedBuyResult,
  ExecutePairedExitInput,
  ExecutePairedExitResult,
} from "./paired-execution.service.js";
import type {
  OptionContractCandidate,
  StraddleAveragingConfig,
  StraddleAveragingState,
  StraddleEntryRecord,
  StraddleExitSummary,
  StraddleUnderlyingSymbol,
} from "./types.js";

export interface ReplayStraddleOrder {
  id: string;
  executionId: string;
  token: string;
  symbol: string;
  side: "BUY" | "SELL";
  quantity: number;
  price: number;
  timestampMs: number;
}

export type ReplayCompletionStatus =
  | "RUNNING"
  | "COMPLETED"
  | "STOPPED_MANUALLY"
  | "INCOMPLETE_MISSING_DATA"
  | "HISTORICAL_DATA_FETCH_FAILED"
  | "BLOCKED_LATE_INITIALIZATION"
  | "RECOVERY_REQUIRED";

export interface ReplayFaultHooks {
  failOnBuyLeg?: "CE" | "PE" | "STATE";
  failOnExitLeg?: "CE" | "PE" | "STATE";
  asyncDelayMs?: number;
}

export interface ReplayStraddleEnvironmentOptions {
  session: ReplaySession;
  sessionGeneration: number;
  config: StraddleAveragingConfig;
  initialState: StraddleAveragingState;
  getMarketSnapshot: (
    state: StraddleAveragingState,
  ) => Promise<StraddleMarketSnapshot>;
  getOptionContracts: (params: {
    symbol: StraddleUnderlyingSymbol;
    expiry: string;
  }) => Promise<OptionContractCandidate[]>;
  faultHooks?: ReplayFaultHooks;
}

function formatIstTime(timestampMs: number): string {
  return new Date(timestampMs).toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function pricesMatch(a: number, b: number): boolean {
  return Math.abs(a - b) <= PRICE_COMPARISON_EPSILON;
}

/**
 * Isolated in-memory replay adapter implementing StraddleExecutionEnvironment.
 *
 * Guarantees:
 * - Zero PostgreSQL reads/writes (never touches PaperOrder, PaperPosition, Strategy, or StrategyLog tables).
 * - Zero live market-data or StraddleLiveCoordinator interaction.
 * - Atomic in-memory staged mutations for paired buy and paired exit (all-or-nothing rollback).
 * - Session-scoped execution idempotency with conflict detection.
 * - Session-generation guard preventing stale async tasks from mutating a stopped/replaced session.
 */
export class ReplayStraddleExecutionEnvironment
  implements StraddleExecutionEnvironment
{
  readonly isReplay = true;

  private state: StraddleAveragingState;
  private readonly session: ReplaySession;
  private readonly sessionGeneration: number;
  private readonly config: StraddleAveragingConfig;
  private readonly snapshotProvider: (
    state: StraddleAveragingState,
  ) => Promise<StraddleMarketSnapshot>;
  private readonly contractsProvider: (params: {
    symbol: StraddleUnderlyingSymbol;
    expiry: string;
  }) => Promise<OptionContractCandidate[]>;
  private readonly faultHooks: ReplayFaultHooks;

  readonly orders: ReplayStraddleOrder[] = [];
  private seq = 1;

  constructor(options: ReplayStraddleEnvironmentOptions) {
    this.session = options.session;
    this.sessionGeneration = options.sessionGeneration;
    this.config = validateStraddleAveragingConfig(options.config);
    this.state = structuredClone(options.initialState);
    this.snapshotProvider = options.getMarketSnapshot;
    this.contractsProvider = options.getOptionContracts;
    this.faultHooks = options.faultHooks ?? {};
  }

  private assertSessionActive(): void {
    if (
      !this.session.isRunning ||
      (this.session.generation !== undefined &&
        this.session.generation !== this.sessionGeneration)
    ) {
      throw new AppError(
        "Replay session was stopped or replaced",
        409,
        "REPLAY_SESSION_STOPPED",
      );
    }
  }

  private async maybeDelay(): Promise<void> {
    if (this.faultHooks.asyncDelayMs && this.faultHooks.asyncDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.faultHooks.asyncDelayMs));
    }
  }

  private nextId(prefix: string): string {
    return `${prefix}_${this.session.id}_${this.seq++}`;
  }

  getStateSnapshot(): StraddleAveragingState {
    return structuredClone(this.state);
  }

  async loadState(): Promise<StraddleAveragingState> {
    return structuredClone(this.state);
  }

  async getMarketSnapshot(
    state: StraddleAveragingState,
  ): Promise<StraddleMarketSnapshot> {
    return this.snapshotProvider(state);
  }

  async getOptionContracts(params: {
    symbol: StraddleUnderlyingSymbol;
    expiry: string;
  }): Promise<OptionContractCandidate[]> {
    return this.contractsProvider(params);
  }

  async lockContracts(
    input: LockContractsInput,
  ): Promise<StraddleAveragingState> {
    await this.maybeDelay();
    this.assertSessionActive();

    if (
      this.state.tradingDate === input.tradingDate &&
      this.state.lockedStrike !== null &&
      this.state.ceContract !== null &&
      this.state.peContract !== null &&
      (this.state.phase === "INITIALIZING" || this.state.phase === "OBSERVING")
    ) {
      return structuredClone(this.state);
    }

    const nextState = applyContractsLocked(this.state, input);
    this.state = nextState;

    await this.addLog(
      `[INIT] Locked ATM strike ${input.contracts.strike} (${input.contracts.ce.symbol} / ${input.contracts.pe.symbol}, lotSize=${input.contracts.lotSize})`,
      {
        tradingDate: input.tradingDate,
        strike: input.contracts.strike,
        expiry: input.contracts.expiry,
        lotSize: input.contracts.lotSize,
      },
      input.timestampMs,
    );

    return structuredClone(this.state);
  }

  async confirmInitialization(
    input: ConfirmInitializationInput,
  ): Promise<StraddleAveragingState> {
    await this.maybeDelay();
    this.assertSessionActive();

    if (
      this.state.tradingDate === input.tradingDate &&
      (this.state.phase === "OBSERVING" || this.state.phase === "POSITION_OPEN")
    ) {
      return structuredClone(this.state);
    }

    const nextState = applyInitializationConfirmed(this.state, input);
    this.state = nextState;

    await this.addLog(
      formatStraddleInitLog({
        startTime: this.config.rules.startTime,
        cePrice: input.cePrice,
        pePrice: input.pePrice,
        combinedPremium: nextState.initialCombinedPremium!,
        entryDropPoints: this.config.rules.entryDropPoints,
      }),
      {
        tradingDate: input.tradingDate,
        cePrice: input.cePrice,
        pePrice: input.pePrice,
        initialCombinedPremium: nextState.initialCombinedPremium,
      },
      input.timestampMs,
    );

    return structuredClone(this.state);
  }

  async blockLateInitialization(
    input: BlockLateInitializationInput,
  ): Promise<StraddleAveragingState> {
    await this.maybeDelay();
    this.assertSessionActive();

    const nextState = applyInitializationBlocked(this.state, input);
    this.state = nextState;

    await this.addLog(`[INIT BLOCKED] ${input.reason}`, {
      timestampMs: input.timestampMs,
    }, input.timestampMs);

    return structuredClone(this.state);
  }

  async executePairedBuy(
    input: ExecutePairedBuyInput,
  ): Promise<ExecutePairedBuyResult> {
    await this.maybeDelay();
    this.assertSessionActive();

    const scopedExecId = `${this.session.id}:${input.executionId}`;

    // 1. Session-scoped idempotency check
    const existingEntry = this.state.entries.find(
      (e) => e.executionId === scopedExecId || e.executionId === input.executionId,
    );
    if (existingEntry) {
      if (
        this.state.tradingDate !== input.tradingDate ||
        existingEntry.entryNumber !== input.expectedEntryNumber ||
        existingEntry.executedAtMs !== input.timestampMs ||
        !pricesMatch(existingEntry.cePrice, input.cePrice) ||
        !pricesMatch(existingEntry.pePrice, input.pePrice)
      ) {
        throw new AppError(
          `Conflicting replay payload for committed executionId "${input.executionId}"`,
          409,
          "EXECUTION_ID_CONFLICT",
        );
      }

      const upTo = this.state.entries.filter(
        (e) => e.entryNumber <= existingEntry.entryNumber,
      );
      const historicalQty = upTo.reduce((acc, e) => acc + e.qtyPerLeg, 0);
      const historicalCeAvg =
        upTo.reduce((acc, e) => acc + e.cePrice * e.qtyPerLeg, 0) / historicalQty;
      const historicalPeAvg =
        upTo.reduce((acc, e) => acc + e.pePrice * e.qtyPerLeg, 0) / historicalQty;

      return {
        idempotentReplay: true,
        executionId: existingEntry.executionId,
        entryNumber: existingEntry.entryNumber,
        lotsPerLeg: existingEntry.lotsPerLeg,
        qtyPerLeg: existingEntry.qtyPerLeg,
        cePrice: existingEntry.cePrice,
        pePrice: existingEntry.pePrice,
        combinedPrice: existingEntry.combinedPrice,
        ceOrderId: existingEntry.ceOrderId ?? null,
        peOrderId: existingEntry.peOrderId ?? null,
        cePositionId: this.state.cePositionId,
        pePositionId: this.state.pePositionId,
        ceAvgPrice: historicalCeAvg,
        peAvgPrice: historicalPeAvg,
        totalQtyPerLeg: historicalQty,
        state: structuredClone(this.state),
      };
    }

    if (
      !this.state.ceContract ||
      !this.state.peContract ||
      this.state.lotSize === null ||
      this.state.tradingDate === null
    ) {
      throw new AppError(
        "Cannot execute replay paired buy before contracts are locked",
        409,
        "RECOVERY_REQUIRED",
      );
    }

    validateQuantityProgressionForLotSize({
      initialLots: this.config.trade.initialLots,
      quantityMultiplier: this.config.trade.quantityMultiplier,
      maxDoublings: this.config.trade.maxDoublings,
      lotSize: this.state.lotSize,
      maxSafeQuantity: PRISMA_INT32_MAX,
    });

    const decision = evaluateStraddleTick(this.state, this.config, {
      timestampMs: input.timestampMs,
      cePrice: input.cePrice,
      pePrice: input.pePrice,
    });

    if (decision.type !== "BUY_PAIR") {
      throw new AppError(
        `Replay buy decision not eligible: ${decision.type} (${decision.reason})`,
        409,
        "STALE_EXECUTION_REQUEST",
      );
    }

    const expected = calculateEntryQuantity({
      initialLots: this.config.trade.initialLots,
      quantityMultiplier: this.config.trade.quantityMultiplier,
      entriesCount: this.state.entries.length,
      lotSize: this.state.lotSize,
    });

    // Stage all mutations on clones for atomic all-or-nothing commit
    const stagedPositions = structuredClone(this.session.positions);
    const stagedOrders = structuredClone(this.orders);

    if (this.faultHooks.failOnBuyLeg === "CE") {
      throw new Error("Simulated replay CE buy failure");
    }

    const ceOrder: ReplayStraddleOrder = {
      id: this.nextId("rord"),
      executionId: scopedExecId,
      token: this.state.ceContract.token,
      symbol: this.state.ceContract.symbol,
      side: "BUY",
      quantity: expected.qtyPerLeg,
      price: input.cePrice,
      timestampMs: input.timestampMs,
    };
    stagedOrders.push(ceOrder);
    const cePos = this.upsertStagedLongPosition(
      stagedPositions,
      this.state.ceContract.token,
      this.state.ceContract.symbol,
      expected.qtyPerLeg,
      input.cePrice,
      input.timestampMs,
    );

    if (this.faultHooks.failOnBuyLeg === "PE") {
      throw new Error("Simulated replay PE buy failure");
    }

    const peOrder: ReplayStraddleOrder = {
      id: this.nextId("rord"),
      executionId: scopedExecId,
      token: this.state.peContract.token,
      symbol: this.state.peContract.symbol,
      side: "BUY",
      quantity: expected.qtyPerLeg,
      price: input.pePrice,
      timestampMs: input.timestampMs,
    };
    stagedOrders.push(peOrder);
    const pePos = this.upsertStagedLongPosition(
      stagedPositions,
      this.state.peContract.token,
      this.state.peContract.symbol,
      expected.qtyPerLeg,
      input.pePrice,
      input.timestampMs,
    );

    if (this.faultHooks.failOnBuyLeg === "STATE") {
      throw new Error("Simulated replay state persistence failure");
    }

    const updatedBase = applyPairedBuyConfirmed(
      this.state,
      {
        executionId: scopedExecId,
        cePrice: input.cePrice,
        pePrice: input.pePrice,
        ceQty: expected.qtyPerLeg,
        peQty: expected.qtyPerLeg,
        lotsPerLeg: expected.lotsPerLeg,
        cePositionId: cePos.id,
        pePositionId: pePos.id,
        executedAtMs: input.timestampMs,
      },
      this.config,
    );

    const nextState: StraddleAveragingState = {
      ...updatedBase,
      entries: updatedBase.entries.map((entry: StraddleEntryRecord) =>
        entry.executionId === scopedExecId
          ? { ...entry, ceOrderId: ceOrder.id, peOrderId: peOrder.id }
          : entry,
      ),
    };

    // Re-check session is still active right before atomic commit
    this.assertSessionActive();

    const previousReference = this.state.observationReference;

    // Commit staged mutations atomically
    this.session.positions = stagedPositions;
    this.orders.length = 0;
    this.orders.push(...stagedOrders);
    this.state = nextState;

    const combinedPrice = calculateCombinedPremium(input.cePrice, input.pePrice);
    const metrics = deriveStraddleMetrics(nextState, this.config.rules);

    await this.addLog(
      formatStraddleEntryLog({
        entryNumber: decision.entryNumber,
        lotsPerLeg: expected.lotsPerLeg,
        qtyPerLeg: expected.qtyPerLeg,
        cePrice: input.cePrice,
        pePrice: input.pePrice,
        combinedPrice,
        previousReference,
        entryDropPoints: this.config.rules.entryDropPoints,
        maxDoublings: this.config.trade.maxDoublings,
        metrics,
      }),
      {
        executionId: scopedExecId,
        entryNumber: decision.entryNumber,
        lotsPerLeg: expected.lotsPerLeg,
        qtyPerLeg: expected.qtyPerLeg,
        combinedPrice,
        weightedAvgCombinedEntry: metrics.weightedAvgCombinedEntry,
        exitTarget: metrics.exitTarget,
      },
      input.timestampMs,
    );

    return {
      idempotentReplay: false,
      executionId: scopedExecId,
      entryNumber: decision.entryNumber,
      lotsPerLeg: expected.lotsPerLeg,
      qtyPerLeg: expected.qtyPerLeg,
      cePrice: input.cePrice,
      pePrice: input.pePrice,
      combinedPrice,
      ceOrderId: ceOrder.id,
      peOrderId: peOrder.id,
      cePositionId: cePos.id,
      pePositionId: pePos.id,
      ceAvgPrice: cePos.avgPrice,
      peAvgPrice: pePos.avgPrice,
      totalQtyPerLeg: metrics.totalQtyPerLeg,
      state: structuredClone(this.state),
    };
  }

  async executePairedExit(
    input: ExecutePairedExitInput,
  ): Promise<ExecutePairedExitResult> {
    await this.maybeDelay();
    this.assertSessionActive();

    const scopedExecId = `${this.session.id}:${input.executionId}`;

    if (this.state.phase === "COMPLETED") {
      if (this.state.exitExecutionId === scopedExecId && this.state.exitSummary) {
        const s = this.state.exitSummary;
        if (
          s.exitReason !== input.exitReason ||
          s.executedAtMs !== input.timestampMs ||
          !pricesMatch(s.cePrice, input.cePrice) ||
          !pricesMatch(s.pePrice, input.pePrice)
        ) {
          throw new AppError(
            `Conflicting replay payload for committed exit "${input.executionId}"`,
            409,
            "EXECUTION_ID_CONFLICT",
          );
        }
        return {
          idempotentReplay: true,
          executionId: s.executionId,
          exitReason: s.exitReason,
          qtyPerLeg: s.qtyPerLeg,
          cePrice: s.cePrice,
          pePrice: s.pePrice,
          combinedPrice: s.combinedPrice,
          ceOrderId: s.ceOrderId,
          peOrderId: s.peOrderId,
          ceRealizedPnl: s.ceRealizedPnl,
          peRealizedPnl: s.peRealizedPnl,
          totalRealizedPnl: s.totalRealizedPnl,
          strategyStatus: "STOPPED",
          state: structuredClone(this.state),
        };
      }
      throw new AppError(
        "Replay cycle already completed",
        409,
        "STRATEGY_CYCLE_COMPLETED",
      );
    }

    if (!this.state.ceContract || !this.state.peContract || this.state.entries.length === 0) {
      throw new AppError(
        "Cannot execute replay paired exit without locked contracts and entries",
        409,
        "RECOVERY_REQUIRED",
      );
    }

    const expectedTotalQty = this.state.entries.reduce(
      (acc, e) => acc + e.qtyPerLeg,
      0,
    );

    const stagedPositions = structuredClone(this.session.positions);
    const stagedOrders = structuredClone(this.orders);

    const cePos = stagedPositions.find(
      (p) => p.token === this.state.ceContract!.token && p.status === "OPEN",
    );
    const pePos = stagedPositions.find(
      (p) => p.token === this.state.peContract!.token && p.status === "OPEN",
    );

    if (!cePos || !pePos || cePos.quantity !== pePos.quantity || cePos.quantity !== expectedTotalQty) {
      throw new AppError(
        "Replay open positions do not match locked contracts or entry history",
        409,
        "RECOVERY_REQUIRED",
      );
    }

    if (this.faultHooks.failOnExitLeg === "CE") {
      throw new Error("Simulated replay CE exit failure");
    }

    const ceOrder: ReplayStraddleOrder = {
      id: this.nextId("rord"),
      executionId: scopedExecId,
      token: cePos.token,
      symbol: cePos.symbol,
      side: "SELL",
      quantity: cePos.quantity,
      price: input.cePrice,
      timestampMs: input.timestampMs,
    };
    stagedOrders.push(ceOrder);
    const cePnl = PaperTradingService.calculateRealizedPnl(
      "LONG",
      cePos.avgPrice,
      input.cePrice,
      cePos.quantity,
    );
    cePos.status = "CLOSED";
    cePos.currentPrice = input.cePrice;
    cePos.realizedPnl = cePnl;
    cePos.pnl = cePnl;
    cePos.closedAt = new Date(input.timestampMs);
    cePos.closedAtMarketTime = Math.floor(input.timestampMs / 1000);

    if (this.faultHooks.failOnExitLeg === "PE") {
      throw new Error("Simulated replay PE exit failure");
    }

    const peOrder: ReplayStraddleOrder = {
      id: this.nextId("rord"),
      executionId: scopedExecId,
      token: pePos.token,
      symbol: pePos.symbol,
      side: "SELL",
      quantity: pePos.quantity,
      price: input.pePrice,
      timestampMs: input.timestampMs,
    };
    stagedOrders.push(peOrder);
    const pePnl = PaperTradingService.calculateRealizedPnl(
      "LONG",
      pePos.avgPrice,
      input.pePrice,
      pePos.quantity,
    );
    pePos.status = "CLOSED";
    pePos.currentPrice = input.pePrice;
    pePos.realizedPnl = pePnl;
    pePos.pnl = pePnl;
    pePos.closedAt = new Date(input.timestampMs);
    pePos.closedAtMarketTime = Math.floor(input.timestampMs / 1000);

    if (this.faultHooks.failOnExitLeg === "STATE") {
      throw new Error("Simulated replay exit state persistence failure");
    }

    const completedBase = applyPairedExitConfirmed(this.state, {
      executionId: scopedExecId,
      cePrice: input.cePrice,
      pePrice: input.pePrice,
      ceQty: expectedTotalQty,
      peQty: expectedTotalQty,
      exitReason: input.exitReason,
      executedAtMs: input.timestampMs,
    });

    const combinedPrice = calculateCombinedPremium(input.cePrice, input.pePrice);
    const totalRealizedPnl = cePnl + pePnl;

    const exitSummary: StraddleExitSummary = {
      executionId: scopedExecId,
      exitReason: input.exitReason,
      qtyPerLeg: expectedTotalQty,
      cePrice: input.cePrice,
      pePrice: input.pePrice,
      combinedPrice,
      ceOrderId: ceOrder.id,
      peOrderId: peOrder.id,
      ceRealizedPnl: cePnl,
      peRealizedPnl: pePnl,
      totalRealizedPnl,
      executedAtMs: input.timestampMs,
    };

    const nextState: StraddleAveragingState = {
      ...completedBase,
      exitSummary,
    };

    this.assertSessionActive();

    // Commit atomically
    this.session.positions = stagedPositions;
    this.orders.length = 0;
    this.orders.push(...stagedOrders);
    const preExitMetrics = deriveStraddleMetrics(this.state, this.config.rules);
    this.state = nextState;

    // Update session-level replay summary stats (1 cycle trade = combined PnL)
    this.session.totalTrades = (this.session.totalTrades ?? 0) + 1;
    if (totalRealizedPnl > 0) {
      this.session.winningTrades = (this.session.winningTrades ?? 0) + 1;
    } else {
      this.session.losingTrades = (this.session.losingTrades ?? 0) + 1;
    }
    this.session.totalPnl = (this.session.totalPnl ?? 0) + totalRealizedPnl;
    this.session.maxProfit = Math.max(this.session.maxProfit ?? 0, totalRealizedPnl);
    this.session.maxLoss = Math.min(this.session.maxLoss ?? 0, totalRealizedPnl);

    await this.addLog(
      formatStraddleExitLog({
        exitReason: input.exitReason,
        totalLotsPerLeg: preExitMetrics.totalLotsPerLeg,
        qtyPerLeg: expectedTotalQty,
        cePrice: input.cePrice,
        pePrice: input.pePrice,
        combinedPrice,
        weightedAvgCombinedEntry: preExitMetrics.weightedAvgCombinedEntry,
        exitTarget: preExitMetrics.exitTarget,
        squareOffTime: this.config.rules.squareOffTime,
        ceRealizedPnl: cePnl,
        peRealizedPnl: pePnl,
        totalRealizedPnl,
      }),
      { ...exitSummary },
      input.timestampMs,
    );

    return {
      idempotentReplay: false,
      executionId: scopedExecId,
      exitReason: input.exitReason,
      qtyPerLeg: expectedTotalQty,
      cePrice: input.cePrice,
      pePrice: input.pePrice,
      combinedPrice,
      ceOrderId: ceOrder.id,
      peOrderId: peOrder.id,
      ceRealizedPnl: cePnl,
      peRealizedPnl: pePnl,
      totalRealizedPnl,
      strategyStatus: "STOPPED",
      state: structuredClone(this.state),
    };
  }

  async completeNoEntryDay(
    input: CompleteNoEntryDayInput,
  ): Promise<CompleteNoEntryDayResult> {
    await this.maybeDelay();
    this.assertSessionActive();

    if (
      this.state.phase === "COMPLETED" &&
      this.state.exitReason === "NO_ENTRY_EOD" &&
      this.state.tradingDate === input.tradingDate
    ) {
      return {
        idempotentReplay: true,
        tradingDate: input.tradingDate,
        strategyStatus: "STOPPED",
        state: structuredClone(this.state),
      };
    }

    const openPositions = this.session.positions.filter((p) => p.status === "OPEN");
    if (openPositions.length > 0 || this.state.entries.length > 0) {
      throw new AppError(
        "Cannot complete replay day without trades while open positions exist",
        409,
        "RECOVERY_REQUIRED",
      );
    }

    const nextState = applyDayCompletedWithoutTrades(this.state, input.timestampMs);
    this.state = nextState;

    await this.addLog(
      `[EOD] Trading day ${input.tradingDate} completed with no entries.`,
      { tradingDate: input.tradingDate, exitReason: "NO_ENTRY_EOD" },
      input.timestampMs,
    );

    return {
      idempotentReplay: false,
      tradingDate: input.tradingDate,
      strategyStatus: "STOPPED",
      state: structuredClone(this.state),
    };
  }

  async addLog(
    message: string,
    meta?: Record<string, unknown>,
    timestampMs?: number,
  ): Promise<void> {
    const tsMs =
      timestampMs ??
      (this.session.currentTime ? Number(this.session.currentTime) * 1000 : null);
    const prefix = tsMs ? `[${formatIstTime(tsMs)}] ` : "";
    const logEntry: ReplayLog = {
      id: this.nextId("rlog"),
      message: `${prefix}${message}`,
      meta: meta ?? {},
      createdAt: tsMs ? new Date(tsMs) : new Date(0),
    };
    this.session.logs.push(logEntry);
  }

  /**
   * Updates unrealized P&L on open replay positions using current historical
   * CE & PE close prices without mutating persisted DB records.
   */
  updateUnrealizedPnl(cePrice: number | null, pePrice: number | null): void {
    for (const pos of this.session.positions) {
      if (pos.status !== "OPEN") continue;
      const ltp =
        pos.token === this.state.ceContract?.token
          ? cePrice
          : pos.token === this.state.peContract?.token
            ? pePrice
            : null;
      if (ltp !== null && Number.isFinite(ltp) && ltp > 0) {
        pos.currentPrice = ltp;
        pos.pnl = (ltp - pos.avgPrice) * pos.quantity;
      }
    }
  }

  private upsertStagedLongPosition(
    stagedPositions: ReplayPosition[],
    token: string,
    symbol: string,
    qty: number,
    price: number,
    timestampMs: number,
  ): ReplayPosition {
    const existing = stagedPositions.find(
      (p) => p.token === token && p.status === "OPEN",
    );
    if (!existing) {
      const created: ReplayPosition = {
        id: this.nextId("rpos"),
        symbol,
        token,
        quantity: qty,
        avgPrice: price,
        entryPrice: price,
        currentPrice: price,
        status: "OPEN",
        side: "LONG",
        realizedPnl: 0,
        pnl: 0,
        openedAt: new Date(timestampMs),
        closedAt: null,
        openedAtMarketTime: Math.floor(timestampMs / 1000),
      };
      stagedPositions.push(created);
      return created;
    }

    const newAvg = PaperTradingService.calculateWeightedAveragePrice(
      existing.avgPrice,
      existing.quantity,
      price,
      qty,
    );
    existing.quantity += qty;
    existing.avgPrice = newAvg;
    existing.entryPrice = newAvg;
    existing.currentPrice = price;
    existing.pnl = (price - newAvg) * existing.quantity;
    return existing;
  }
}
