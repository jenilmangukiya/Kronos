import type { FastifyInstance } from "fastify";

import { AppError } from "../../../../../errors/app-error.js";
import {
  PaperTradingService,
  type PaperTradingTx,
} from "../../../../paper-trading/service.js";
import { realtimeService } from "../../../../realtime/realtime.service.js";
import {
  PRISMA_INT32_MAX,
  validateStraddleAveragingConfig,
} from "./config.js";
import {
  PRICE_COMPARISON_EPSILON,
  applyDayCompletedWithoutTrades,
  applyPairedBuyConfirmed,
  applyPairedExitConfirmed,
  calculateCombinedPremium,
  calculateEntryQuantity,
  deriveStraddleMetrics,
  evaluateStraddleTick,
  getIstTradingDate,
  hasUnresolvedOpenPositions,
  validateQuantityProgressionForLotSize,
} from "./engine.js";
import {
  formatStraddleEntryLog,
  formatStraddleExitLog,
} from "./log-formatters.js";
import {
  STRADDLE_AVERAGING_STRATEGY_TYPE,
  type StraddleAveragingConfig,
  type StraddleAveragingPhase,
  type StraddleAveragingState,
  type StraddleEntryRecord,
  type StraddleExitSummary,
} from "./types.js";

export type StrategyNotificationScope =
  | "logs"
  | "orders"
  | "positions"
  | "strategy"
  | "runtime";

export interface PairedExecutionDependencies {
  db: FastifyInstance["db"];
  publishStrategyDataChanged?: (
    strategyId: string,
    scopes: StrategyNotificationScope[],
  ) => void;
  acquireStrategyLock?: (tx: PaperTradingTx, strategyId: string) => Promise<void>;
}

export interface ExecutePairedBuyInput {
  userId: string;
  strategyId: string;
  executionId: string;
  tradingDate: string;
  expectedEntryNumber: number;
  cePrice: number;
  pePrice: number;
  timestampMs: number;
  expectedLotsPerLeg?: number;
  expectedCeQty?: number;
  expectedPeQty?: number;
  expectedCeToken?: string;
  expectedPeToken?: string;
}

export interface ExecutePairedBuyResult {
  idempotentReplay: boolean;
  executionId: string;
  entryNumber: number;
  lotsPerLeg: number;
  qtyPerLeg: number;
  cePrice: number;
  pePrice: number;
  combinedPrice: number;
  ceOrderId: string | null;
  peOrderId: string | null;
  cePositionId: string | null;
  pePositionId: string | null;
  ceAvgPrice: number | null;
  peAvgPrice: number | null;
  /** Cumulative qty/leg as of this entry (historical on idempotent replay). */
  totalQtyPerLeg: number;
  /** Latest persisted strategy state at the time of response. */
  state: StraddleAveragingState;
}

export interface ExecutePairedExitInput {
  userId: string;
  strategyId: string;
  executionId: string;
  tradingDate: string;
  exitReason: "TARGET" | "EOD_SQUARE_OFF" | "MANUAL";
  cePrice: number;
  pePrice: number;
  timestampMs: number;
  authorizedByUser?: boolean;
}

export interface ExecutePairedExitResult {
  idempotentReplay: boolean;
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
  strategyStatus: "STOPPED";
  state: StraddleAveragingState;
}

export interface CompleteNoEntryDayInput {
  userId: string;
  strategyId: string;
  tradingDate: string;
  timestampMs: number;
}

export interface CompleteNoEntryDayResult {
  idempotentReplay: boolean;
  tradingDate: string;
  strategyStatus: "STOPPED";
  state: StraddleAveragingState;
}

const VALID_PHASES = new Set<StraddleAveragingPhase>([
  "WAITING_FOR_START",
  "INITIALIZING",
  "OBSERVING",
  "POSITION_OPEN",
  "EXITING",
  "COMPLETED",
  "LATE_START_BLOCKED",
]);

export function buildPairedBuyExecutionId(
  strategyId: string,
  tradingDate: string,
  entryNumber: number,
): string {
  return `${strategyId}:${tradingDate}:BUY:${entryNumber}`;
}

export function buildPairedExitExecutionId(
  strategyId: string,
  tradingDate: string,
  exitReason: "TARGET" | "EOD_SQUARE_OFF" | "MANUAL",
): string {
  return `${strategyId}:${tradingDate}:EXIT:${exitReason}`;
}

function pricesMatch(a: number, b: number): boolean {
  return Math.abs(a - b) <= PRICE_COMPARISON_EPSILON;
}

function assertValidTimestampMs(timestampMs: number): void {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) {
    throw new AppError(
      "Execution timestampMs must be a finite number",
      400,
      "INVALID_EXECUTION_INPUT",
    );
  }
}

function assertValidPositivePrice(price: number, label: string): void {
  if (typeof price !== "number" || !Number.isFinite(price) || price <= 0) {
    throw new AppError(
      `${label} must be a finite positive number`,
      400,
      "INVALID_EXECUTION_PRICE",
    );
  }
}

function parsePersistedStraddleState(raw: unknown): StraddleAveragingState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new AppError(
      "Persisted strategy state is missing or malformed",
      409,
      "RECOVERY_REQUIRED",
    );
  }

  const candidate = raw as Partial<StraddleAveragingState>;
  if (!candidate.phase || !VALID_PHASES.has(candidate.phase)) {
    throw new AppError(
      `Persisted strategy state has invalid phase: ${String(candidate.phase)}`,
      409,
      "RECOVERY_REQUIRED",
    );
  }

  if (!Array.isArray(candidate.entries)) {
    throw new AppError(
      "Persisted strategy state is missing entries array",
      409,
      "RECOVERY_REQUIRED",
    );
  }

  return {
    tradingDate: candidate.tradingDate ?? null,
    phase: candidate.phase,
    lockedStrike: candidate.lockedStrike ?? null,
    selectedExpiry: candidate.selectedExpiry ?? null,
    ceContract: candidate.ceContract ?? null,
    peContract: candidate.peContract ?? null,
    lotSize: candidate.lotSize ?? null,
    initialCombinedPremium: candidate.initialCombinedPremium ?? null,
    observationReference: candidate.observationReference ?? null,
    entries: candidate.entries as StraddleEntryRecord[],
    cePositionId: candidate.cePositionId ?? null,
    pePositionId: candidate.pePositionId ?? null,
    exitExecutionId: candidate.exitExecutionId ?? null,
    exitReason: candidate.exitReason ?? null,
    exitSummary: candidate.exitSummary ?? null,
    completedAtMs: candidate.completedAtMs ?? null,
    lateStartWarning: candidate.lateStartWarning ?? null,
  };
}

async function defaultAcquireStrategyLock(
  tx: PaperTradingTx,
  strategyId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "strategies" WHERE id = ${strategyId} FOR UPDATE`;
}

export class StraddlePairedExecutionService {
  private readonly db: FastifyInstance["db"];
  private readonly paperTradingService: PaperTradingService;
  private readonly publishNotification: (
    strategyId: string,
    scopes: StrategyNotificationScope[],
  ) => void;
  private readonly acquireLock: (
    tx: PaperTradingTx,
    strategyId: string,
  ) => Promise<void>;

  constructor(deps: PairedExecutionDependencies) {
    this.db = deps.db;
    this.paperTradingService = new PaperTradingService(deps.db);
    this.publishNotification =
      deps.publishStrategyDataChanged ??
      ((strategyId, scopes) => {
        realtimeService.publishStrategyDataChanged(strategyId, scopes);
      });
    this.acquireLock = deps.acquireStrategyLock ?? defaultAcquireStrategyLock;
  }

  /**
   * Atomically executes a paired CE + PE purchase inside a single database
   * transaction with row-level strategy locking and durable idempotency.
   */
  async executePairedBuy(
    input: ExecutePairedBuyInput,
  ): Promise<ExecutePairedBuyResult> {
    assertValidTimestampMs(input.timestampMs);
    assertValidPositivePrice(input.cePrice, "CE price");
    assertValidPositivePrice(input.pePrice, "PE price");

    const executionId = input.executionId?.trim();
    if (!executionId) {
      throw new AppError(
        "executionId is required",
        400,
        "INVALID_EXECUTION_INPUT",
      );
    }

    if (
      input.expectedCeQty !== undefined &&
      input.expectedPeQty !== undefined &&
      input.expectedCeQty !== input.expectedPeQty
    ) {
      throw new AppError(
        `Mismatched expected CE (${input.expectedCeQty}) and PE (${input.expectedPeQty}) quantities`,
        400,
        "MISMATCHED_LEG_QUANTITIES",
      );
    }

    const result = await this.db.$transaction(async (tx) => {
      await this.acquireLock(tx, input.strategyId);

      const strategy = await this.loadAndValidateStrategy(
        tx,
        input.userId,
        input.strategyId,
      );
      const config = this.parseStrategyConfig(strategy);
      const state = parsePersistedStraddleState(strategy.state);

      const openPositions = await tx.paperPosition.findMany({
        where: {
          userId: input.userId,
          strategyId: strategy.id,
          status: "OPEN",
        },
      });

      // 1. Durable idempotency check for already-committed executionId.
      const existingEntry = state.entries.find(
        (entry) => entry.executionId === executionId,
      );
      if (existingEntry) {
        this.assertNoBuyIdempotencyConflict(existingEntry, state, input);

        // Compute immutable historical cumulative qty and averages up through this entry
        // so retrying Entry 1 after Entry 2 or after cycle completion returns Entry 1's
        // exact historical figures while `state` reflects the latest persisted state.
        const entriesUpToThis = state.entries.filter(
          (e) => e.entryNumber <= existingEntry.entryNumber,
        );
        const historicalTotalQty = entriesUpToThis.reduce(
          (acc, e) => acc + e.qtyPerLeg,
          0,
        );
        const historicalCeAvg =
          entriesUpToThis.reduce((acc, e) => acc + e.cePrice * e.qtyPerLeg, 0) /
          historicalTotalQty;
        const historicalPeAvg =
          entriesUpToThis.reduce((acc, e) => acc + e.pePrice * e.qtyPerLeg, 0) /
          historicalTotalQty;

        return {
          idempotentReplay: true,
          executionId,
          entryNumber: existingEntry.entryNumber,
          lotsPerLeg: existingEntry.lotsPerLeg,
          qtyPerLeg: existingEntry.qtyPerLeg,
          cePrice: existingEntry.cePrice,
          pePrice: existingEntry.pePrice,
          combinedPrice: existingEntry.combinedPrice,
          ceOrderId: existingEntry.ceOrderId ?? null,
          peOrderId: existingEntry.peOrderId ?? null,
          cePositionId: state.cePositionId,
          pePositionId: state.pePositionId,
          ceAvgPrice: historicalCeAvg,
          peAvgPrice: historicalPeAvg,
          totalQtyPerLeg: historicalTotalQty,
          state,
        } satisfies ExecutePairedBuyResult;
      }

      // 2. Previous-day unresolved positions check.
      const eventDate = getIstTradingDate(input.timestampMs);
      if (
        state.tradingDate !== null &&
        state.tradingDate < eventDate &&
        (hasUnresolvedOpenPositions(state) || openPositions.length > 0)
      ) {
        throw new AppError(
          `Unresolved open positions from previous trading date ${state.tradingDate} require recovery`,
          409,
          "RECOVERY_REQUIRED",
        );
      }

      // 3. Completed cycle check (with consistency check against stray open positions).
      if (state.phase === "COMPLETED") {
        if (openPositions.length > 0) {
          throw new AppError(
            "Strategy is marked COMPLETED but still has open positions",
            409,
            "RECOVERY_REQUIRED",
          );
        }
        throw new AppError(
          "Completed strategy cannot execute further purchases",
          409,
          "STRATEGY_CYCLE_COMPLETED",
        );
      }

      // 4. Trading date & stale request checks.
      if (state.tradingDate !== input.tradingDate || input.tradingDate !== eventDate) {
        throw new AppError(
          `Execution tradingDate (${input.tradingDate}) does not match active state tradingDate (${state.tradingDate}) or event IST date (${eventDate})`,
          409,
          "STALE_EXECUTION_REQUEST",
        );
      }

      if (strategy.status !== "RUNNING") {
        throw new AppError(
          `Strategy must be RUNNING to execute paired buy (current: ${strategy.status})`,
          409,
          "STRATEGY_NOT_RUNNING",
        );
      }

      if (state.phase !== "OBSERVING" && state.phase !== "POSITION_OPEN") {
        throw new AppError(
          `Strategy phase ${state.phase} is not eligible for paired buy`,
          409,
          "INVALID_STRATEGY_PHASE",
        );
      }

      if (
        !state.ceContract ||
        !state.peContract ||
        state.lockedStrike === null ||
        state.lotSize === null ||
        state.observationReference === null
      ) {
        throw new AppError(
          "Strategy contracts, lotSize, or observationReference are not locked",
          409,
          "RECOVERY_REQUIRED",
        );
      }

      if (state.ceContract.token === state.peContract.token) {
        throw new AppError(
          "Locked CE and PE contract tokens must be distinct",
          409,
          "RECOVERY_REQUIRED",
        );
      }

      if (
        (input.expectedCeToken && input.expectedCeToken !== state.ceContract.token) ||
        (input.expectedPeToken && input.expectedPeToken !== state.peContract.token)
      ) {
        throw new AppError(
          "Supplied contract tokens do not match locked strategy contracts",
          409,
          "CONTRACT_MISMATCH",
        );
      }

      // 5. Verify DB open positions strictly match persisted state.
      this.assertOpenPositionsMatchState(state, openPositions);

      // 6. Validate entry number & deterministic executionId.
      const expectedEntryNumber = state.entries.length + 1;
      if (input.expectedEntryNumber !== expectedEntryNumber) {
        throw new AppError(
          `Stale buy decision: expected entry #${input.expectedEntryNumber}, current next entry is #${expectedEntryNumber}`,
          409,
          "STALE_EXECUTION_REQUEST",
        );
      }

      const canonicalId = buildPairedBuyExecutionId(
        strategy.id,
        state.tradingDate,
        expectedEntryNumber,
      );
      if (executionId !== canonicalId) {
        throw new AppError(
          `Invalid executionId "${executionId}"; expected "${canonicalId}"`,
          400,
          "INVALID_EXECUTION_ID",
        );
      }

      // 7. Validate full configured quantity progression with actual lotSize against Prisma INT32_MAX.
      try {
        validateQuantityProgressionForLotSize({
          initialLots: config.trade.initialLots,
          quantityMultiplier: config.trade.quantityMultiplier,
          maxDoublings: config.trade.maxDoublings,
          lotSize: state.lotSize,
          maxSafeQuantity: PRISMA_INT32_MAX,
        });
      } catch (err: any) {
        throw new AppError(
          err?.message || "Configured quantity progression exceeds PostgreSQL INT4 limits",
          400,
          "QUANTITY_LIMIT_EXCEEDED",
        );
      }

      // 8. Validate expected progression against optional caller assertions.
      const expectedQty = calculateEntryQuantity({
        initialLots: config.trade.initialLots,
        quantityMultiplier: config.trade.quantityMultiplier,
        entriesCount: state.entries.length,
        lotSize: state.lotSize,
      });

      if (
        input.expectedLotsPerLeg !== undefined &&
        input.expectedLotsPerLeg !== expectedQty.lotsPerLeg
      ) {
        throw new AppError(
          `Expected lotsPerLeg (${input.expectedLotsPerLeg}) does not match progression (${expectedQty.lotsPerLeg})`,
          400,
          "INVALID_ENTRY_PROGRESSION",
        );
      }

      if (
        (input.expectedCeQty !== undefined && input.expectedCeQty !== expectedQty.qtyPerLeg) ||
        (input.expectedPeQty !== undefined && input.expectedPeQty !== expectedQty.qtyPerLeg)
      ) {
        throw new AppError(
          `Expected leg quantity does not match progression (${expectedQty.qtyPerLeg})`,
          400,
          "INVALID_ENTRY_PROGRESSION",
        );
      }

      // 9. Re-validate decision against latest state & supplied price snapshot via pure engine.
      const decision = evaluateStraddleTick(state, config, {
        timestampMs: input.timestampMs,
        cePrice: input.cePrice,
        pePrice: input.pePrice,
      });

      if (decision.type === "RECOVERY_REQUIRED") {
        throw new AppError(decision.reason, 409, "RECOVERY_REQUIRED");
      }

      if (decision.type !== "BUY_PAIR") {
        throw new AppError(
          `Buy decision no longer eligible against latest state: ${decision.type} (${decision.reason})`,
          409,
          "STALE_EXECUTION_REQUEST",
        );
      }

      if (
        decision.entryNumber !== expectedEntryNumber ||
        decision.lotsPerLeg !== expectedQty.lotsPerLeg ||
        decision.qtyPerLeg !== expectedQty.qtyPerLeg
      ) {
        throw new AppError(
          "Engine buy decision does not match expected entry progression",
          409,
          "STALE_EXECUTION_REQUEST",
        );
      }

      // 10. Execute CE and PE purchases on the same transaction client.
      const executedAt = new Date(input.timestampMs);
      const ceResult = await this.paperTradingService.createOrderWithTx(
        tx,
        input.userId,
        {
          strategyId: strategy.id,
          brokerAccountId: strategy.brokerAccountId!,
          instrumentType: "OPTION",
          token: state.ceContract.token,
          symbol: state.ceContract.symbol,
          exchangeType: config.trade.exchangeType,
          exchange: config.trade.exchange,
          side: "BUY",
          quantity: decision.qtyPerLeg,
          price: input.cePrice,
        },
        input.cePrice,
        executedAt,
      );

      const peResult = await this.paperTradingService.createOrderWithTx(
        tx,
        input.userId,
        {
          strategyId: strategy.id,
          brokerAccountId: strategy.brokerAccountId!,
          instrumentType: "OPTION",
          token: state.peContract.token,
          symbol: state.peContract.symbol,
          exchangeType: config.trade.exchangeType,
          exchange: config.trade.exchange,
          side: "BUY",
          quantity: decision.qtyPerLeg,
          price: input.pePrice,
        },
        input.pePrice,
        executedAt,
      );

      if (ceResult.position.quantity !== peResult.position.quantity) {
        throw new AppError(
          `Post-buy leg quantity mismatch: CE=${ceResult.position.quantity}, PE=${peResult.position.quantity}`,
          409,
          "RECOVERY_REQUIRED",
        );
      }

      // 11. Apply pure engine confirmation transition using actual fill details.
      const updatedStateBase = applyPairedBuyConfirmed(
        state,
        {
          executionId,
          cePrice: ceResult.order.price,
          pePrice: peResult.order.price,
          ceQty: ceResult.order.quantity,
          peQty: peResult.order.quantity,
          lotsPerLeg: decision.lotsPerLeg,
          cePositionId: ceResult.position.id,
          pePositionId: peResult.position.id,
          executedAtMs: input.timestampMs,
        },
        config,
      );

      // Attach order IDs to the newly appended entry record for durable idempotent replay.
      const updatedEntries = updatedStateBase.entries.map((entry) =>
        entry.executionId === executionId
          ? {
              ...entry,
              ceOrderId: ceResult.order.id,
              peOrderId: peResult.order.id,
            }
          : entry,
      );

      const nextState: StraddleAveragingState = {
        ...updatedStateBase,
        entries: updatedEntries,
      };

      const metrics = deriveStraddleMetrics(nextState, config.rules);

      // 12. Persist updated strategy state and execution log in the same transaction.
      await tx.strategy.update({
        where: { id: strategy.id },
        data: {
          state: nextState as any,
          lastTriggeredAt: new Date(input.timestampMs),
        },
      });

      const combinedPrice = calculateCombinedPremium(
        ceResult.order.price,
        peResult.order.price,
      );

      await tx.strategyLog.create({
        data: {
          strategyId: strategy.id,
          message: formatStraddleEntryLog({
            entryNumber: decision.entryNumber,
            lotsPerLeg: decision.lotsPerLeg,
            qtyPerLeg: decision.qtyPerLeg,
            cePrice: ceResult.order.price,
            pePrice: peResult.order.price,
            combinedPrice,
            previousReference: state.observationReference,
            entryDropPoints: config.rules.entryDropPoints,
            maxDoublings: config.trade.maxDoublings,
            metrics,
          }),
          meta: {
            executionId,
            entryNumber: decision.entryNumber,
            lotsPerLeg: decision.lotsPerLeg,
            qtyPerLeg: decision.qtyPerLeg,
            ceOrderId: ceResult.order.id,
            peOrderId: peResult.order.id,
            cePositionId: ceResult.position.id,
            pePositionId: peResult.position.id,
            cePrice: ceResult.order.price,
            pePrice: peResult.order.price,
            combinedPrice,
            weightedAvgCombinedEntry: metrics.weightedAvgCombinedEntry,
            exitTarget: metrics.exitTarget,
          },
        },
      });

      return {
        idempotentReplay: false,
        executionId,
        entryNumber: decision.entryNumber,
        lotsPerLeg: decision.lotsPerLeg,
        qtyPerLeg: decision.qtyPerLeg,
        cePrice: ceResult.order.price,
        pePrice: peResult.order.price,
        combinedPrice,
        ceOrderId: ceResult.order.id,
        peOrderId: peResult.order.id,
        cePositionId: ceResult.position.id,
        pePositionId: peResult.position.id,
        ceAvgPrice: ceResult.position.avgPrice,
        peAvgPrice: peResult.position.avgPrice,
        totalQtyPerLeg: metrics.totalQtyPerLeg,
        state: nextState,
      } satisfies ExecutePairedBuyResult;
    });

    if (!result.idempotentReplay) {
      this.safeNotify(input.strategyId, [
        "logs",
        "orders",
        "positions",
        "strategy",
        "runtime",
      ]);
    }

    return result;
  }

  /**
   * Atomically exits both open CE and PE positions inside a single database
   * transaction, marks the strategy COMPLETED and STOPPED, and enforces durable
   * idempotency across concurrent exit requests.
   */
  async executePairedExit(
    input: ExecutePairedExitInput,
  ): Promise<ExecutePairedExitResult> {
    assertValidTimestampMs(input.timestampMs);
    assertValidPositivePrice(input.cePrice, "CE exit price");
    assertValidPositivePrice(input.pePrice, "PE exit price");

    const executionId = input.executionId?.trim();
    if (!executionId) {
      throw new AppError(
        "executionId is required",
        400,
        "INVALID_EXECUTION_INPUT",
      );
    }

    if (input.exitReason === "MANUAL" && input.authorizedByUser !== true) {
      throw new AppError(
        "Manual paired exit requires explicit user authorization",
        403,
        "MANUAL_EXIT_NOT_AUTHORIZED",
      );
    }

    const result = await this.db.$transaction(async (tx) => {
      await this.acquireLock(tx, input.strategyId);

      const strategy = await this.loadAndValidateStrategy(
        tx,
        input.userId,
        input.strategyId,
      );
      const config = this.parseStrategyConfig(strategy);
      const state = parsePersistedStraddleState(strategy.state);

      const openPositions = await tx.paperPosition.findMany({
        where: {
          userId: input.userId,
          strategyId: strategy.id,
          status: "OPEN",
        },
      });

      // 1. Durable idempotency check for already-completed cycle.
      if (state.phase === "COMPLETED") {
        if (openPositions.length > 0) {
          throw new AppError(
            "Strategy is marked COMPLETED but still has open positions",
            409,
            "RECOVERY_REQUIRED",
          );
        }

        if (state.exitExecutionId === executionId) {
          const summary = state.exitSummary;
          if (summary) {
            if (
              summary.exitReason !== input.exitReason ||
              summary.executedAtMs !== input.timestampMs ||
              !pricesMatch(summary.cePrice, input.cePrice) ||
              !pricesMatch(summary.pePrice, input.pePrice)
            ) {
              throw new AppError(
                `Conflicting payload for already-committed exit executionId "${executionId}"`,
                409,
                "EXECUTION_ID_CONFLICT",
              );
            }

            return {
              idempotentReplay: true,
              executionId,
              exitReason: summary.exitReason,
              qtyPerLeg: summary.qtyPerLeg,
              cePrice: summary.cePrice,
              pePrice: summary.pePrice,
              combinedPrice: summary.combinedPrice,
              ceOrderId: summary.ceOrderId,
              peOrderId: summary.peOrderId,
              ceRealizedPnl: summary.ceRealizedPnl,
              peRealizedPnl: summary.peRealizedPnl,
              totalRealizedPnl: summary.totalRealizedPnl,
              strategyStatus: "STOPPED",
              state,
            } satisfies ExecutePairedExitResult;
          }

          return {
            idempotentReplay: true,
            executionId,
            exitReason: (state.exitReason as "TARGET" | "EOD_SQUARE_OFF" | "MANUAL") ?? input.exitReason,
            qtyPerLeg: state.entries.reduce((acc, e) => acc + e.qtyPerLeg, 0),
            cePrice: input.cePrice,
            pePrice: input.pePrice,
            combinedPrice: calculateCombinedPremium(input.cePrice, input.pePrice),
            ceOrderId: "",
            peOrderId: "",
            ceRealizedPnl: 0,
            peRealizedPnl: 0,
            totalRealizedPnl: 0,
            strategyStatus: "STOPPED",
            state,
          } satisfies ExecutePairedExitResult;
        }

        // Concurrent exit with a different exitReason (e.g. TARGET committed before MANUAL)
        throw new AppError(
          `Strategy cycle already completed (exitExecutionId=${state.exitExecutionId ?? "none"})`,
          409,
          "STRATEGY_CYCLE_COMPLETED",
        );
      }

      // 2. Validate tradingDate matches active state.
      if (state.tradingDate !== input.tradingDate) {
        throw new AppError(
          `Exit tradingDate (${input.tradingDate}) does not match active state tradingDate (${state.tradingDate})`,
          409,
          "STALE_EXECUTION_REQUEST",
        );
      }

      if (state.phase !== "POSITION_OPEN" && state.phase !== "EXITING") {
        throw new AppError(
          `Cannot execute paired exit from phase ${state.phase}`,
          409,
          "INVALID_STRATEGY_PHASE",
        );
      }

      if (!state.ceContract || !state.peContract || state.entries.length === 0) {
        throw new AppError(
          "Cannot execute paired exit: missing locked contracts or entry history",
          409,
          "RECOVERY_REQUIRED",
        );
      }

      const canonicalExitId = buildPairedExitExecutionId(
        strategy.id,
        state.tradingDate,
        input.exitReason,
      );
      if (executionId !== canonicalExitId) {
        throw new AppError(
          `Invalid exit executionId "${executionId}"; expected "${canonicalExitId}"`,
          400,
          "INVALID_EXECUTION_ID",
        );
      }

      // 3. Validate both open positions exist, match locked contracts, and have equal expected qty.
      const { cePos, pePos, expectedTotalQty } =
        this.assertOpenPositionsMatchState(state, openPositions);

      if (!cePos || !pePos) {
        throw new AppError(
          "Both CE and PE open positions are required for paired exit",
          409,
          "RECOVERY_REQUIRED",
        );
      }

      // 4. For automatic exit reasons, verify against pure engine using explicit price snapshot.
      if (input.exitReason === "TARGET" || input.exitReason === "EOD_SQUARE_OFF") {
        const decision = evaluateStraddleTick(state, config, {
          timestampMs: input.timestampMs,
          cePrice: input.cePrice,
          pePrice: input.pePrice,
        });

        if (decision.type === "RECOVERY_REQUIRED") {
          throw new AppError(decision.reason, 409, "RECOVERY_REQUIRED");
        }

        if (decision.type !== "EXIT_PAIR" || decision.reason !== input.exitReason) {
          throw new AppError(
            `Exit reason ${input.exitReason} is not eligible against latest state (engine returned ${decision.type})`,
            409,
            "STALE_EXECUTION_REQUEST",
          );
        }
      }

      // 5. Close both positions atomically on the same transaction client.
      const closedAt = new Date(input.timestampMs);
      const ceExit = await this.paperTradingService.exitPositionWithTx(
        tx,
        input.userId,
        cePos.id,
        input.cePrice,
        closedAt,
      );
      const peExit = await this.paperTradingService.exitPositionWithTx(
        tx,
        input.userId,
        pePos.id,
        input.pePrice,
        closedAt,
      );

      // 6. Apply pure engine confirmation transition.
      const completedBase = applyPairedExitConfirmed(state, {
        executionId,
        cePrice: ceExit.order.price,
        pePrice: peExit.order.price,
        ceQty: ceExit.order.quantity,
        peQty: peExit.order.quantity,
        exitReason: input.exitReason,
        executedAtMs: input.timestampMs,
      });

      const combinedPrice = calculateCombinedPremium(
        ceExit.order.price,
        peExit.order.price,
      );
      const totalRealizedPnl = ceExit.realizedPnl + peExit.realizedPnl;

      const exitSummary: StraddleExitSummary = {
        executionId,
        exitReason: input.exitReason,
        qtyPerLeg: expectedTotalQty,
        cePrice: ceExit.order.price,
        pePrice: peExit.order.price,
        combinedPrice,
        ceOrderId: ceExit.order.id,
        peOrderId: peExit.order.id,
        ceRealizedPnl: ceExit.realizedPnl,
        peRealizedPnl: peExit.realizedPnl,
        totalRealizedPnl,
        executedAtMs: input.timestampMs,
      };

      const nextState: StraddleAveragingState = {
        ...completedBase,
        exitSummary,
      };

      // 7. Persist completed state AND STOPPED status in the same transaction.
      await tx.strategy.update({
        where: { id: strategy.id },
        data: {
          status: "STOPPED",
          state: nextState as any,
        },
      });

      const preExitMetrics = deriveStraddleMetrics(state, config.rules);

      await tx.strategyLog.create({
        data: {
          strategyId: strategy.id,
          message: formatStraddleExitLog({
            exitReason: input.exitReason,
            totalLotsPerLeg: preExitMetrics.totalLotsPerLeg,
            qtyPerLeg: expectedTotalQty,
            cePrice: ceExit.order.price,
            pePrice: peExit.order.price,
            combinedPrice,
            weightedAvgCombinedEntry: preExitMetrics.weightedAvgCombinedEntry,
            exitTarget: preExitMetrics.exitTarget,
            squareOffTime: config.rules.squareOffTime,
            ceRealizedPnl: ceExit.realizedPnl,
            peRealizedPnl: peExit.realizedPnl,
            totalRealizedPnl,
          }),
          meta: {
            ...exitSummary,
          },
        },
      });

      return {
        idempotentReplay: false,
        executionId,
        exitReason: input.exitReason,
        qtyPerLeg: expectedTotalQty,
        cePrice: ceExit.order.price,
        pePrice: peExit.order.price,
        combinedPrice,
        ceOrderId: ceExit.order.id,
        peOrderId: peExit.order.id,
        ceRealizedPnl: ceExit.realizedPnl,
        peRealizedPnl: peExit.realizedPnl,
        totalRealizedPnl,
        strategyStatus: "STOPPED",
        state: nextState,
      } satisfies ExecutePairedExitResult;
    });

    if (!result.idempotentReplay) {
      this.safeNotify(input.strategyId, [
        "logs",
        "orders",
        "positions",
        "strategy",
        "runtime",
      ]);
    }

    return result;
  }

  /**
   * Atomically completes a trading day at square-off when no entries occurred.
   * Creates no paper orders, sets strategy status to STOPPED, and is idempotent.
   */
  async completeNoEntryDay(
    input: CompleteNoEntryDayInput,
  ): Promise<CompleteNoEntryDayResult> {
    assertValidTimestampMs(input.timestampMs);

    const result = await this.db.$transaction(async (tx) => {
      await this.acquireLock(tx, input.strategyId);

      const strategy = await this.loadAndValidateStrategy(
        tx,
        input.userId,
        input.strategyId,
      );
      const config = this.parseStrategyConfig(strategy);
      const state = parsePersistedStraddleState(strategy.state);

      const openPositions = await tx.paperPosition.findMany({
        where: {
          userId: input.userId,
          strategyId: strategy.id,
          status: "OPEN",
        },
      });

      // Safe idempotent replay if already completed without entries for this date.
      if (
        state.phase === "COMPLETED" &&
        state.exitReason === "NO_ENTRY_EOD" &&
        state.tradingDate === input.tradingDate
      ) {
        if (openPositions.length > 0) {
          throw new AppError(
            "Strategy is marked COMPLETED without trades but has open positions",
            409,
            "RECOVERY_REQUIRED",
          );
        }

        return {
          idempotentReplay: true,
          tradingDate: input.tradingDate,
          strategyStatus: "STOPPED",
          state,
        } satisfies CompleteNoEntryDayResult;
      }

      const eventDate = getIstTradingDate(input.timestampMs);
      if (
        state.tradingDate !== null &&
        state.tradingDate < eventDate &&
        (hasUnresolvedOpenPositions(state) || openPositions.length > 0)
      ) {
        throw new AppError(
          `Unresolved open positions from previous trading date ${state.tradingDate} require recovery`,
          409,
          "RECOVERY_REQUIRED",
        );
      }

      if (openPositions.length > 0 || state.entries.length > 0) {
        throw new AppError(
          "Cannot complete day without trades while open positions or entries exist",
          409,
          "RECOVERY_REQUIRED",
        );
      }

      if (state.tradingDate !== input.tradingDate || input.tradingDate !== eventDate) {
        throw new AppError(
          `Completion tradingDate (${input.tradingDate}) does not match state tradingDate (${state.tradingDate}) or event date (${eventDate})`,
          409,
          "STALE_EXECUTION_REQUEST",
        );
      }

      const decision = evaluateStraddleTick(state, config, {
        timestampMs: input.timestampMs,
      });

      if (decision.type !== "COMPLETE_DAY") {
        throw new AppError(
          `No-entry completion not eligible: engine returned ${decision.type} (${decision.reason})`,
          409,
          "STALE_EXECUTION_REQUEST",
        );
      }

      const nextState = applyDayCompletedWithoutTrades(state, input.timestampMs);

      await tx.strategy.update({
        where: { id: strategy.id },
        data: {
          status: "STOPPED",
          state: nextState as any,
        },
      });

      await tx.strategyLog.create({
        data: {
          strategyId: strategy.id,
          message: `[EOD] Trading day ${input.tradingDate} completed with no entries; strategy stopped.`,
          meta: {
            tradingDate: input.tradingDate,
            exitReason: "NO_ENTRY_EOD",
            completedAtMs: input.timestampMs,
          },
        },
      });

      return {
        idempotentReplay: false,
        tradingDate: input.tradingDate,
        strategyStatus: "STOPPED",
        state: nextState,
      } satisfies CompleteNoEntryDayResult;
    });

    if (!result.idempotentReplay) {
      this.safeNotify(input.strategyId, ["logs", "strategy", "runtime"]);
    }

    return result;
  }

  private async loadAndValidateStrategy(
    tx: PaperTradingTx,
    userId: string,
    strategyId: string,
  ) {
    const strategy = await tx.strategy.findUnique({
      where: { id: strategyId },
    });

    if (!strategy || strategy.userId !== userId) {
      throw new AppError("Strategy not found", 404, "STRATEGY_NOT_FOUND");
    }

    if (strategy.strategyType !== STRADDLE_AVERAGING_STRATEGY_TYPE) {
      throw new AppError(
        `Strategy type ${strategy.strategyType} is not ${STRADDLE_AVERAGING_STRATEGY_TYPE}`,
        400,
        "INVALID_STRATEGY_TYPE",
      );
    }

    if (strategy.mode !== "PAPER") {
      throw new AppError(
        "StraddlePairedExecutionService supports PAPER mode only; LIVE mode is rejected",
        400,
        "LIVE_MODE_NOT_SUPPORTED",
      );
    }

    if (!strategy.brokerAccountId) {
      throw new AppError(
        "Broker account is required for paired execution",
        400,
        "STRATEGY_BROKER_ACCOUNT_REQUIRED",
      );
    }

    return strategy;
  }

  private parseStrategyConfig(strategy: {
    name: string;
    symbol: string;
    instrumentType: string;
    rules: unknown;
    trade: unknown;
    risk: unknown;
  }): StraddleAveragingConfig {
    return validateStraddleAveragingConfig({
      name: strategy.name,
      symbol: strategy.symbol,
      instrumentType: strategy.instrumentType,
      rules: strategy.rules,
      trade: strategy.trade,
      risk: strategy.risk ?? {},
    });
  }

  private assertNoBuyIdempotencyConflict(
    existing: StraddleEntryRecord,
    state: StraddleAveragingState,
    input: ExecutePairedBuyInput,
  ): void {
    if (
      state.tradingDate !== input.tradingDate ||
      existing.entryNumber !== input.expectedEntryNumber ||
      existing.executedAtMs !== input.timestampMs ||
      !pricesMatch(existing.cePrice, input.cePrice) ||
      !pricesMatch(existing.pePrice, input.pePrice) ||
      (input.expectedLotsPerLeg !== undefined &&
        existing.lotsPerLeg !== input.expectedLotsPerLeg) ||
      (input.expectedCeQty !== undefined &&
        existing.qtyPerLeg !== input.expectedCeQty) ||
      (input.expectedPeQty !== undefined &&
        existing.qtyPerLeg !== input.expectedPeQty) ||
      (input.expectedCeToken !== undefined &&
        state.ceContract?.token !== input.expectedCeToken) ||
      (input.expectedPeToken !== undefined &&
        state.peContract?.token !== input.expectedPeToken)
    ) {
      throw new AppError(
        `Conflicting payload for already-committed buy executionId "${existing.executionId}"`,
        409,
        "EXECUTION_ID_CONFLICT",
      );
    }
  }

  private assertOpenPositionsMatchState<
    T extends {
      id: string;
      userId: string;
      strategyId: string | null;
      token: string;
      side: "LONG" | "SHORT";
      quantity: number;
      avgPrice: number;
    },
  >(
    state: StraddleAveragingState,
    openPositions: T[],
  ): { cePos: T | null; pePos: T | null; expectedTotalQty: number } {
    const expectedTotalQty = state.entries.reduce(
      (acc, e) => acc + e.qtyPerLeg,
      0,
    );

    if (expectedTotalQty === 0) {
      if (openPositions.length > 0) {
        throw new AppError(
          `Found ${openPositions.length} open position(s) while strategy state has 0 entries`,
          409,
          "RECOVERY_REQUIRED",
        );
      }
      return { cePos: null, pePos: null, expectedTotalQty: 0 };
    }

    const ceMatches = openPositions.filter(
      (p) => p.token === state.ceContract?.token,
    );
    const peMatches = openPositions.filter(
      (p) => p.token === state.peContract?.token,
    );

    if (ceMatches.length > 1 || peMatches.length > 1) {
      throw new AppError(
        `Duplicate open positions detected for locked contracts (CE=${ceMatches.length}, PE=${peMatches.length})`,
        409,
        "RECOVERY_REQUIRED",
      );
    }

    if (openPositions.length !== 2) {
      throw new AppError(
        `Expected 2 open positions (CE and PE), found ${openPositions.length}`,
        409,
        "RECOVERY_REQUIRED",
      );
    }

    const cePos = ceMatches[0];
    const pePos = peMatches[0];

    if (!cePos || !pePos) {
      throw new AppError(
        "Open position tokens do not match locked CE and PE contracts",
        409,
        "RECOVERY_REQUIRED",
      );
    }

    if (cePos.side !== "LONG" || pePos.side !== "LONG") {
      throw new AppError(
        `Invalid open position direction: CE=${cePos.side}, PE=${pePos.side} (expected LONG)`,
        409,
        "RECOVERY_REQUIRED",
      );
    }

    if (cePos.quantity !== pePos.quantity) {
      throw new AppError(
        `Open CE (${cePos.quantity}) and PE (${pePos.quantity}) quantities differ`,
        409,
        "RECOVERY_REQUIRED",
      );
    }

    if (cePos.quantity !== expectedTotalQty) {
      throw new AppError(
        `Open position quantity (${cePos.quantity}) does not match persisted entry history (${expectedTotalQty})`,
        409,
        "RECOVERY_REQUIRED",
      );
    }

    // Verify per-leg DB avgPrice matches persisted entry history within float64 tolerance.
    const expectedCeAvg =
      state.entries.reduce((acc, e) => acc + e.cePrice * e.qtyPerLeg, 0) /
      expectedTotalQty;
    const expectedPeAvg =
      state.entries.reduce((acc, e) => acc + e.pePrice * e.qtyPerLeg, 0) /
      expectedTotalQty;

    if (
      !Number.isFinite(cePos.avgPrice) ||
      !Number.isFinite(pePos.avgPrice) ||
      Math.abs(cePos.avgPrice - expectedCeAvg) > 1e-6 ||
      Math.abs(pePos.avgPrice - expectedPeAvg) > 1e-6
    ) {
      throw new AppError(
        `Open position avgPrice (CE=${cePos.avgPrice}, PE=${pePos.avgPrice}) does not match entry history (CE=${expectedCeAvg}, PE=${expectedPeAvg})`,
        409,
        "RECOVERY_REQUIRED",
      );
    }

    return { cePos, pePos, expectedTotalQty };
  }

  private safeNotify(
    strategyId: string,
    scopes: StrategyNotificationScope[],
  ): void {
    try {
      this.publishNotification(strategyId, scopes);
    } catch {
      // Post-commit notification failure must never fail or retry a committed trade.
    }
  }
}
