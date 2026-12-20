import type { FastifyInstance } from "fastify";

import { AppError } from "../../../../../errors/app-error.js";
import type { PaperTradingTx } from "../../../../paper-trading/service.js";
import { realtimeService } from "../../../../realtime/realtime.service.js";
import {
  applyContractsLocked,
  applyInitializationBlocked,
  applyInitializationConfirmed,
  createInitialStraddleState,
  getIstTradingDate,
} from "./engine.js";
import type {
  BlockLateInitializationInput,
  ConfirmInitializationInput,
  LockContractsInput,
  StraddleExecutionEnvironment,
  StraddleMarketSnapshot,
} from "./environment.js";
import {
  StraddlePairedExecutionService,
  type CompleteNoEntryDayInput,
  type CompleteNoEntryDayResult,
  type ExecutePairedBuyInput,
  type ExecutePairedBuyResult,
  type ExecutePairedExitInput,
  type ExecutePairedExitResult,
  type StrategyNotificationScope,
} from "./paired-execution.service.js";
import { formatStraddleInitLog } from "./log-formatters.js";
import type {
  OptionContractCandidate,
  StraddleAveragingPhase,
  StraddleAveragingState,
  StraddleEntryRecord,
  StraddleUnderlyingSymbol,
} from "./types.js";

const VALID_PHASES = new Set<StraddleAveragingPhase>([
  "WAITING_FOR_START",
  "INITIALIZING",
  "OBSERVING",
  "POSITION_OPEN",
  "EXITING",
  "COMPLETED",
  "LATE_START_BLOCKED",
]);

function parseOrInitState(raw: unknown): StraddleAveragingState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createInitialStraddleState(null);
  }
  const obj = raw as Partial<StraddleAveragingState>;
  if (!obj.phase) {
    return createInitialStraddleState(obj.tradingDate ?? null);
  }
  if (!VALID_PHASES.has(obj.phase)) {
    throw new AppError(
      `Persisted strategy state has invalid phase: ${String(obj.phase)}`,
      409,
      "RECOVERY_REQUIRED",
    );
  }
  return {
    tradingDate: obj.tradingDate ?? null,
    phase: obj.phase,
    lockedStrike: obj.lockedStrike ?? null,
    selectedExpiry: obj.selectedExpiry ?? null,
    ceContract: obj.ceContract ?? null,
    peContract: obj.peContract ?? null,
    lotSize: obj.lotSize ?? null,
    initialCombinedPremium: obj.initialCombinedPremium ?? null,
    observationReference: obj.observationReference ?? null,
    entries: Array.isArray(obj.entries)
      ? (obj.entries as StraddleEntryRecord[])
      : [],
    cePositionId: obj.cePositionId ?? null,
    pePositionId: obj.pePositionId ?? null,
    exitExecutionId: obj.exitExecutionId ?? null,
    exitReason: obj.exitReason ?? null,
    exitSummary: obj.exitSummary ?? null,
    completedAtMs: obj.completedAtMs ?? null,
    lateStartWarning: obj.lateStartWarning ?? null,
  };
}

async function defaultAcquireStrategyLock(
  tx: PaperTradingTx,
  strategyId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT id FROM "strategies" WHERE id = ${strategyId} FOR UPDATE`;
}

export interface PaperStraddleEnvironmentOptions {
  db: FastifyInstance["db"];
  userId: string;
  strategyId: string;
  getMarketSnapshot: (
    state: StraddleAveragingState,
  ) => Promise<StraddleMarketSnapshot>;
  getOptionContracts: (params: {
    symbol: StraddleUnderlyingSymbol;
    expiry: string;
  }) => Promise<OptionContractCandidate[]>;
  pairedExecutionService?: StraddlePairedExecutionService;
  publishStrategyDataChanged?: (
    strategyId: string,
    scopes: StrategyNotificationScope[],
  ) => void;
  acquireStrategyLock?: (
    tx: PaperTradingTx,
    strategyId: string,
  ) => Promise<void>;
}

/**
 * Paper-trading implementation of StraddleExecutionEnvironment.
 *
 * Ownership boundaries:
 * - Paired orders, averaging, full exits, and no-entry EOD completion are owned
 *   by StraddlePairedExecutionService (never wrapped in an outer transaction).
 * - Non-order initialization state transitions (lockContracts, confirmInitialization,
 *   blockLateInitialization) acquire the same `strategies` FOR UPDATE row lock,
 *   reload persisted state, apply the pure engine transition, and commit.
 * - External providers (getMarketSnapshot, getOptionContracts) are always called
 *   outside any database transaction.
 */
export class PaperStraddleExecutionEnvironment
  implements StraddleExecutionEnvironment
{
  readonly isReplay = false;

  private readonly db: FastifyInstance["db"];
  private readonly userId: string;
  private readonly strategyId: string;
  private readonly snapshotProvider: (
    state: StraddleAveragingState,
  ) => Promise<StraddleMarketSnapshot>;
  private readonly contractsProvider: (params: {
    symbol: StraddleUnderlyingSymbol;
    expiry: string;
  }) => Promise<OptionContractCandidate[]>;
  private readonly pairedExecutionService: StraddlePairedExecutionService;
  private readonly publishNotification: (
    strategyId: string,
    scopes: StrategyNotificationScope[],
  ) => void;
  private readonly acquireLock: (
    tx: PaperTradingTx,
    strategyId: string,
  ) => Promise<void>;

  constructor(options: PaperStraddleEnvironmentOptions) {
    this.db = options.db;
    this.userId = options.userId;
    this.strategyId = options.strategyId;
    this.snapshotProvider = options.getMarketSnapshot;
    this.contractsProvider = options.getOptionContracts;
    this.publishNotification =
      options.publishStrategyDataChanged ??
      ((strategyId, scopes) => {
        realtimeService.publishStrategyDataChanged(strategyId, scopes);
      });
    this.acquireLock =
      options.acquireStrategyLock ?? defaultAcquireStrategyLock;
    this.pairedExecutionService =
      options.pairedExecutionService ??
      new StraddlePairedExecutionService({
        db: options.db,
        publishStrategyDataChanged: this.publishNotification,
        acquireStrategyLock: this.acquireLock,
      });
  }

  async loadState(): Promise<StraddleAveragingState> {
    const strategy = await this.db.strategy.findUnique({
      where: { id: this.strategyId },
    });

    if (!strategy || strategy.userId !== this.userId) {
      throw new AppError("Strategy not found", 404, "STRATEGY_NOT_FOUND");
    }

    return parseOrInitState(strategy.state);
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
    const { state, mutated } = await this.db.$transaction(async (tx) => {
      await this.acquireLock(tx, this.strategyId);

      const strategy = await tx.strategy.findUnique({
        where: { id: this.strategyId },
      });
      if (!strategy || strategy.userId !== this.userId) {
        throw new AppError("Strategy not found", 404, "STRATEGY_NOT_FOUND");
      }

      const latest = parseOrInitState(strategy.state);

      // Do not recreate runtime state if strategy was stopped or reset while
      // contract resolution was in flight.
      if (strategy.status !== "RUNNING") {
        return { state: latest, mutated: false };
      }

      // Concurrent initialization protection: if another invocation already
      // locked contracts or completed initialization for this same trading date,
      // preserve the already-locked contracts without overwriting.
      if (
        latest.tradingDate === input.tradingDate &&
        latest.lockedStrike !== null &&
        latest.ceContract !== null &&
        latest.peContract !== null &&
        (latest.phase === "INITIALIZING" || latest.phase === "OBSERVING")
      ) {
        return { state: latest, mutated: false };
      }

      const nextState = applyContractsLocked(latest, input);

      await tx.strategy.update({
        where: { id: this.strategyId },
        data: { state: nextState as any },
      });

      await tx.strategyLog.create({
        data: {
          strategyId: this.strategyId,
          message: `[INIT] Locked ATM strike ${input.contracts.strike} (${input.contracts.ce.symbol} / ${input.contracts.pe.symbol}, lotSize=${input.contracts.lotSize})`,
          meta: {
            tradingDate: input.tradingDate,
            strike: input.contracts.strike,
            expiry: input.contracts.expiry,
            lotSize: input.contracts.lotSize,
            ceContract: { ...input.contracts.ce },
            peContract: { ...input.contracts.pe },
          } as any,
        },
      });

      return { state: nextState, mutated: true };
    });

    if (mutated) {
      this.safeNotify(["logs", "strategy", "runtime"]);
    }

    return state;
  }

  async confirmInitialization(
    input: ConfirmInitializationInput,
  ): Promise<StraddleAveragingState> {
    const { state, mutated } = await this.db.$transaction(async (tx) => {
      await this.acquireLock(tx, this.strategyId);

      const strategy = await tx.strategy.findUnique({
        where: { id: this.strategyId },
      });
      if (!strategy || strategy.userId !== this.userId) {
        throw new AppError("Strategy not found", 404, "STRATEGY_NOT_FOUND");
      }

      const latest = parseOrInitState(strategy.state);

      // Do not confirm initialization if strategy was stopped or reset in flight.
      if (strategy.status !== "RUNNING") {
        return { state: latest, mutated: false };
      }

      // Concurrent confirmation protection: if already OBSERVING or further
      // along for this trading date, never overwrite newer committed state.
      if (
        latest.tradingDate === input.tradingDate &&
        (latest.phase === "OBSERVING" || latest.phase === "POSITION_OPEN")
      ) {
        return { state: latest, mutated: false };
      }

      const nextState = applyInitializationConfirmed(latest, input);

      await tx.strategy.update({
        where: { id: this.strategyId },
        data: { state: nextState as any },
      });

      const rulesObj = (strategy.rules ?? {}) as {
        startTime?: string;
        entryDropPoints?: number;
      };

      await tx.strategyLog.create({
        data: {
          strategyId: this.strategyId,
          message: formatStraddleInitLog({
            startTime: rulesObj.startTime ?? "09:20",
            cePrice: input.cePrice,
            pePrice: input.pePrice,
            combinedPremium: nextState.initialCombinedPremium!,
            entryDropPoints: rulesObj.entryDropPoints ?? null,
          }),
          meta: {
            tradingDate: input.tradingDate,
            strike: input.contracts.strike,
            expiry: input.contracts.expiry,
            cePrice: input.cePrice,
            pePrice: input.pePrice,
            initialCombinedPremium: nextState.initialCombinedPremium,
          },
        },
      });

      return { state: nextState, mutated: true };
    });

    if (mutated) {
      this.safeNotify(["logs", "strategy", "runtime"]);
    }

    return state;
  }

  async blockLateInitialization(
    input: BlockLateInitializationInput,
  ): Promise<StraddleAveragingState> {
    const { state, mutated } = await this.db.$transaction(async (tx) => {
      await this.acquireLock(tx, this.strategyId);

      const strategy = await tx.strategy.findUnique({
        where: { id: this.strategyId },
      });
      if (!strategy || strategy.userId !== this.userId) {
        throw new AppError("Strategy not found", 404, "STRATEGY_NOT_FOUND");
      }

      const latest = parseOrInitState(strategy.state);
      const eventDate = getIstTradingDate(input.timestampMs);

      // Never overwrite an already-initialized, active, completed, or already-blocked state.
      if (
        latest.phase === "OBSERVING" ||
        latest.phase === "POSITION_OPEN" ||
        latest.phase === "EXITING" ||
        latest.phase === "COMPLETED" ||
        (latest.phase === "LATE_START_BLOCKED" && latest.tradingDate === eventDate)
      ) {
        return { state: latest, mutated: false };
      }

      const nextState = applyInitializationBlocked(latest, input);

      await tx.strategy.update({
        where: { id: this.strategyId },
        data: {
          status: "STOPPED",
          state: nextState as any,
        },
      });

      await tx.strategyLog.create({
        data: {
          strategyId: this.strategyId,
          message: `[INIT BLOCKED] ${input.reason}`,
          meta: {
            tradingDate: nextState.tradingDate,
            timestampMs: input.timestampMs,
            reason: input.reason,
          },
        },
      });

      return { state: nextState, mutated: true };
    });

    if (mutated) {
      this.safeNotify(["logs", "strategy", "runtime"]);
    }

    return state;
  }

  async executePairedBuy(
    input: ExecutePairedBuyInput,
  ): Promise<ExecutePairedBuyResult> {
    return this.pairedExecutionService.executePairedBuy(input);
  }

  async executePairedExit(
    input: ExecutePairedExitInput,
  ): Promise<ExecutePairedExitResult> {
    return this.pairedExecutionService.executePairedExit(input);
  }

  async completeNoEntryDay(
    input: CompleteNoEntryDayInput,
  ): Promise<CompleteNoEntryDayResult> {
    return this.pairedExecutionService.completeNoEntryDay(input);
  }

  async addLog(
    message: string,
    meta?: Record<string, unknown>,
  ): Promise<void> {
    await this.db.strategyLog.create({
      data: {
        strategyId: this.strategyId,
        message,
        meta: (meta ?? {}) as any,
      },
    });
    this.safeNotify(["logs", "runtime"]);
  }

  private safeNotify(scopes: StrategyNotificationScope[]): void {
    try {
      this.publishNotification(this.strategyId, scopes);
    } catch {
      // Post-commit notification failure must never fail or retry a committed operation.
    }
  }
}
