import type {
  StrategyContext,
  StrategyDecision,
  StrategyHandler,
} from "../types.js";
import {
  PRISMA_INT32_MAX,
  validateStraddleAveragingConfig,
} from "./config.js";
import {
  deriveStraddleMetrics,
  evaluateStraddleTick,
  getIstTradingDate,
  selectAtmStraddleContracts,
  validateQuantityProgressionForLotSize,
} from "./engine.js";
import type {
  StraddleExecutionEnvironment,
  StraddleMarketSnapshot,
} from "./environment.js";
import {
  buildPairedBuyExecutionId,
  buildPairedExitExecutionId,
  type CompleteNoEntryDayResult,
  type ExecutePairedBuyResult,
  type ExecutePairedExitResult,
} from "./paired-execution.service.js";
import {
  STRADDLE_AVERAGING_STRATEGY_TYPE,
  type LockedStraddleContracts,
  type StraddleAveragingConfig,
  type StraddleAveragingState,
  type StraddleEngineDecision,
} from "./types.js";

export type StraddleHandlerAction =
  | "WAIT"
  | "INITIALIZING"
  | "INITIALIZED"
  | "BOUGHT_PAIR"
  | "EXITED_PAIR"
  | "COMPLETED_NO_ENTRY"
  | "BLOCKED_LATE_INITIALIZATION"
  | "RECOVERY_REQUIRED"
  | "EXECUTION_FAILED";

export interface StraddleHandlerResult {
  action: StraddleHandlerAction;
  decision: StraddleEngineDecision;
  state: StraddleAveragingState;
  buyResult?: ExecutePairedBuyResult;
  exitResult?: ExecutePairedExitResult;
  completionResult?: CompleteNoEntryDayResult;
  error?: string;
}

export interface ProcessStraddleEventInput {
  userId: string;
  strategyId: string;
  config: unknown;
  env: StraddleExecutionEnvironment;
}

function isValidPositivePrice(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Backend strategy handler for STRADDLE_AVERAGING.
 *
 * Implements the repository's StrategyHandler contract (ready for Phase 5
 * registration) while exposing `processEvent()` for clean, dependency-free
 * orchestration over StraddleExecutionEnvironment.
 *
 * Does NOT import Prisma, broker clients, live tick stores, or replay internals.
 */
export class StraddleAveragingHandler implements StrategyHandler {
  readonly strategyType = STRADDLE_AVERAGING_STRATEGY_TYPE;

  validateConfig(config: {
    rules: unknown;
    trade: unknown;
    risk: unknown;
    instrumentType: string;
    name: string;
    symbol?: string;
  }): void {
    const inferredSymbol =
      config.symbol ??
      ((config.rules as any)?.underlyingToken === "99926009"
        ? "BANKNIFTY"
        : "NIFTY");

    validateStraddleAveragingConfig({
      name: config.name,
      symbol: inferredSymbol,
      instrumentType: config.instrumentType,
      rules: config.rules,
      trade: config.trade,
      risk: config.risk ?? {},
    });
  }

  getRequiredSubscriptions(strategy: {
    rules?: unknown;
    state?: unknown;
  }): { exchangeType: number; tokens: string[] }[] {
    const rules = (strategy.rules || {}) as {
      underlyingToken?: string;
      underlyingExchangeType?: number;
    };
    const state = (strategy.state || {}) as Partial<StraddleAveragingState>;
    const subscriptions: { exchangeType: number; tokens: string[] }[] = [];

    if (rules.underlyingToken) {
      subscriptions.push({
        exchangeType: rules.underlyingExchangeType ?? 1,
        tokens: [rules.underlyingToken],
      });
    }

    const optionTokens: string[] = [];
    if (state.ceContract?.token) {
      optionTokens.push(state.ceContract.token);
    }
    if (state.peContract?.token) {
      optionTokens.push(state.peContract.token);
    }
    if (optionTokens.length > 0) {
      subscriptions.push({
        exchangeType: 2,
        tokens: optionTokens,
      });
    }

    return subscriptions;
  }

  async evaluateEntry(_context: StrategyContext): Promise<StrategyDecision> {
    return {
      shouldExecute: false,
      reason: "STRADDLE_AVERAGING uses event-driven processEvent()/execute() orchestration",
    };
  }

  getRuntimeStatus(context: StrategyContext): Record<string, unknown> {
    const state = (context.strategy.state || {}) as Partial<StraddleAveragingState>;
    const rules = (context.strategy.rules || {}) as {
      singleEntryTarget?: number;
      averagedEntryTarget?: number;
      entryDropPoints?: number;
    };

    const entries = Array.isArray(state.entries) ? state.entries : [];
    const metrics = deriveStraddleMetrics(
      {
        tradingDate: state.tradingDate ?? null,
        phase: state.phase ?? "WAITING_FOR_START",
        lockedStrike: state.lockedStrike ?? null,
        selectedExpiry: state.selectedExpiry ?? null,
        ceContract: state.ceContract ?? null,
        peContract: state.peContract ?? null,
        lotSize: state.lotSize ?? null,
        initialCombinedPremium: state.initialCombinedPremium ?? null,
        observationReference: state.observationReference ?? null,
        entries,
        cePositionId: state.cePositionId ?? null,
        pePositionId: state.pePositionId ?? null,
        exitExecutionId: state.exitExecutionId ?? null,
        exitReason: state.exitReason ?? null,
        completedAtMs: state.completedAtMs ?? null,
        lateStartWarning: state.lateStartWarning ?? null,
      },
      {
        singleEntryTarget: rules.singleEntryTarget ?? 50,
        averagedEntryTarget: rules.averagedEntryTarget ?? 10,
      },
    );

    const nextEntryThreshold =
      state.observationReference !== null &&
      state.observationReference !== undefined &&
      rules.entryDropPoints !== undefined
        ? state.observationReference - rules.entryDropPoints
        : null;

    return {
      phase: state.phase ?? "WAITING_FOR_START",
      lockedStrike: state.lockedStrike ?? null,
      selectedExpiry: state.selectedExpiry ?? null,
      ceContract: state.ceContract ?? null,
      peContract: state.peContract ?? null,
      lotSize: state.lotSize ?? null,
      initialCombinedPremium: state.initialCombinedPremium ?? null,
      observationReference: state.observationReference ?? null,
      nextEntryThreshold,
      lateStartWarning: state.lateStartWarning ?? null,
      ...metrics,
    };
  }

  /**
   * Core handler orchestration loop for a single market event:
   * 1. Validate strategy configuration.
   * 2. Load current persisted runtime state via environment.
   * 3. Obtain immutable market snapshot via environment.
   * 4. Invoke pure engine `evaluateStraddleTick()`.
   * 5. Delegate state transitions and atomic DB executions to environment.
   * 6. Return committed state and execution outcome without duplicating engine
   *    calculations or transaction logs.
   */
  async processEvent(
    input: ProcessStraddleEventInput,
  ): Promise<StraddleHandlerResult> {
    const config: StraddleAveragingConfig = validateStraddleAveragingConfig(
      input.config,
    );
    const state = await input.env.loadState();
    const snapshot: StraddleMarketSnapshot = await input.env.getMarketSnapshot(
      state,
    );

    const decision = evaluateStraddleTick(state, config, {
      timestampMs: snapshot.timestampMs,
      underlyingPrice: snapshot.underlyingPrice,
      cePrice: snapshot.cePrice,
      pePrice: snapshot.pePrice,
    });

    switch (decision.type) {
      case "WAIT":
        return {
          action: "WAIT",
          decision,
          state,
        };

      case "INITIALIZE":
        return this.handleInitialize(config, state, snapshot, decision, input.env);

      case "BUY_PAIR":
        return this.handleBuyPair(input, state, decision);

      case "EXIT_PAIR":
        return this.handleExitPair(input, state, decision);

      case "COMPLETE_DAY":
        return this.handleCompleteDay(input, state, decision);

      case "BLOCK_LATE_INITIALIZATION":
        return this.handleBlockLateInit(state, decision, input.env);

      case "RECOVERY_REQUIRED":
        return this.handleRecoveryRequired(state, decision, input.env);
    }
  }

  private async handleInitialize(
    config: StraddleAveragingConfig,
    state: StraddleAveragingState,
    snapshot: StraddleMarketSnapshot,
    decision: Extract<StraddleEngineDecision, { type: "INITIALIZE" }>,
    env: StraddleExecutionEnvironment,
  ): Promise<StraddleHandlerResult> {
    const tradingDate = getIstTradingDate(decision.timestampMs);

    try {
      let workingState = state;
      let lockedContracts: LockedStraddleContracts;

      // Step A: Lock ATM CE & PE contracts once (never re-select a different strike).
      if (
        workingState.lockedStrike !== null &&
        workingState.ceContract !== null &&
        workingState.peContract !== null &&
        workingState.selectedExpiry !== null &&
        workingState.lotSize !== null
      ) {
        lockedContracts = {
          strike: workingState.lockedStrike,
          expiry: workingState.selectedExpiry,
          lotSize: workingState.lotSize,
          ce: workingState.ceContract,
          pe: workingState.peContract,
        };
      } else {
        const candidates = await env.getOptionContracts({
          symbol: config.symbol,
          expiry: config.trade.expiry,
        });

        const selected = selectAtmStraddleContracts(
          decision.underlyingPrice,
          config.trade.expiry,
          candidates,
        );

        // Validate full configured quantity progression with actual lotSize against Prisma INT32_MAX.
        validateQuantityProgressionForLotSize({
          initialLots: config.trade.initialLots,
          quantityMultiplier: config.trade.quantityMultiplier,
          maxDoublings: config.trade.maxDoublings,
          lotSize: selected.lotSize,
          maxSafeQuantity: PRISMA_INT32_MAX,
        });

        workingState = await env.lockContracts({
          tradingDate,
          contracts: selected,
          timestampMs: decision.timestampMs,
        });

        // If a concurrent invocation already completed initialization, return its committed state.
        if (workingState.phase === "OBSERVING") {
          return {
            action: "INITIALIZED",
            decision,
            state: workingState,
          };
        }

        lockedContracts = {
          strike: workingState.lockedStrike!,
          expiry: workingState.selectedExpiry!,
          lotSize: workingState.lotSize!,
          ce: workingState.ceContract!,
          pe: workingState.peContract!,
        };
      }

      // Step B: Check if valid CE and PE premiums are available in this snapshot
      // (or in a refreshed snapshot for the newly locked contracts).
      let cePrice = snapshot.cePrice;
      let pePrice = snapshot.pePrice;
      let quoteTimestampMs = snapshot.timestampMs;

      if (!isValidPositivePrice(cePrice) || !isValidPositivePrice(pePrice)) {
        const refreshed = await env.getMarketSnapshot(workingState);
        cePrice = refreshed.cePrice;
        pePrice = refreshed.pePrice;
        quoteTimestampMs = refreshed.timestampMs;
      }

      if (!isValidPositivePrice(cePrice) || !isValidPositivePrice(pePrice)) {
        // Pending initialization: preserve locked contracts and wait for valid
        // CE & PE quotes on a subsequent event within the initialization window.
        return {
          action: "INITIALIZING",
          decision,
          state: workingState,
        };
      }

      // Step C: Confirm initialization and capture initial combined premium (no orders placed).
      const observingState = await env.confirmInitialization({
        tradingDate,
        contracts: lockedContracts,
        cePrice,
        pePrice,
        timestampMs: quoteTimestampMs,
      });

      return {
        action: "INITIALIZED",
        decision,
        state: observingState,
      };
    } catch (err: any) {
      const message = err?.message || "Initialization failed";
      await env.addLog(`[INIT ERROR] ${message}`, {
        tradingDate,
        timestampMs: decision.timestampMs,
      });
      const latestState = await env.loadState();
      return {
        action: "EXECUTION_FAILED",
        decision,
        state: latestState,
        error: message,
      };
    }
  }

  private async handleBuyPair(
    input: ProcessStraddleEventInput,
    state: StraddleAveragingState,
    decision: Extract<StraddleEngineDecision, { type: "BUY_PAIR" }>,
  ): Promise<StraddleHandlerResult> {
    const tradingDate = state.tradingDate ?? getIstTradingDate(decision.timestampMs);
    const executionId = buildPairedBuyExecutionId(
      input.strategyId,
      tradingDate,
      decision.entryNumber,
    );

    try {
      const buyResult = await input.env.executePairedBuy({
        userId: input.userId,
        strategyId: input.strategyId,
        executionId,
        tradingDate,
        expectedEntryNumber: decision.entryNumber,
        cePrice: decision.observedCePrice,
        pePrice: decision.observedPePrice,
        timestampMs: decision.timestampMs,
        expectedLotsPerLeg: decision.lotsPerLeg,
        expectedCeQty: decision.qtyPerLeg,
        expectedPeQty: decision.qtyPerLeg,
        expectedCeToken: state.ceContract?.token,
        expectedPeToken: state.peContract?.token,
      });

      return {
        action: "BOUGHT_PAIR",
        decision,
        state: buyResult.state,
        buyResult,
      };
    } catch (err: any) {
      const message = err?.message || "Paired buy execution failed";
      await input.env.addLog(`[BUY ERROR] ${message}`, {
        executionId,
        entryNumber: decision.entryNumber,
        timestampMs: decision.timestampMs,
      });
      const latestState = await input.env.loadState();
      return {
        action: "EXECUTION_FAILED",
        decision,
        state: latestState,
        error: message,
      };
    }
  }

  private async handleExitPair(
    input: ProcessStraddleEventInput,
    state: StraddleAveragingState,
    decision: Extract<StraddleEngineDecision, { type: "EXIT_PAIR" }>,
  ): Promise<StraddleHandlerResult> {
    const tradingDate = state.tradingDate ?? getIstTradingDate(decision.timestampMs);
    const executionId = buildPairedExitExecutionId(
      input.strategyId,
      tradingDate,
      decision.reason,
    );

    try {
      const exitResult = await input.env.executePairedExit({
        userId: input.userId,
        strategyId: input.strategyId,
        executionId,
        tradingDate,
        exitReason: decision.reason,
        cePrice: decision.observedCePrice,
        pePrice: decision.observedPePrice,
        timestampMs: decision.timestampMs,
      });

      return {
        action: "EXITED_PAIR",
        decision,
        state: exitResult.state,
        exitResult,
      };
    } catch (err: any) {
      const message = err?.message || "Paired exit execution failed";
      await input.env.addLog(`[EXIT ERROR] ${message}`, {
        executionId,
        exitReason: decision.reason,
        timestampMs: decision.timestampMs,
      });
      const latestState = await input.env.loadState();
      return {
        action: "EXECUTION_FAILED",
        decision,
        state: latestState,
        error: message,
      };
    }
  }

  private async handleCompleteDay(
    input: ProcessStraddleEventInput,
    state: StraddleAveragingState,
    decision: Extract<StraddleEngineDecision, { type: "COMPLETE_DAY" }>,
  ): Promise<StraddleHandlerResult> {
    const tradingDate = state.tradingDate ?? getIstTradingDate(decision.timestampMs);

    try {
      const completionResult = await input.env.completeNoEntryDay({
        userId: input.userId,
        strategyId: input.strategyId,
        tradingDate,
        timestampMs: decision.timestampMs,
      });

      return {
        action: "COMPLETED_NO_ENTRY",
        decision,
        state: completionResult.state,
        completionResult,
      };
    } catch (err: any) {
      const message = err?.message || "No-entry day completion failed";
      await input.env.addLog(`[EOD ERROR] ${message}`, {
        tradingDate,
        timestampMs: decision.timestampMs,
      });
      const latestState = await input.env.loadState();
      return {
        action: "EXECUTION_FAILED",
        decision,
        state: latestState,
        error: message,
      };
    }
  }

  private async handleBlockLateInit(
    _state: StraddleAveragingState,
    decision: Extract<StraddleEngineDecision, { type: "BLOCK_LATE_INITIALIZATION" }>,
    env: StraddleExecutionEnvironment,
  ): Promise<StraddleHandlerResult> {
    const nextState = await env.blockLateInitialization({
      reason: decision.reason,
      timestampMs: decision.timestampMs,
    });

    return {
      action: "BLOCKED_LATE_INITIALIZATION",
      decision,
      state: nextState,
    };
  }

  private async handleRecoveryRequired(
    state: StraddleAveragingState,
    decision: Extract<StraddleEngineDecision, { type: "RECOVERY_REQUIRED" }>,
    env: StraddleExecutionEnvironment,
  ): Promise<StraddleHandlerResult> {
    await env.addLog(`[RECOVERY REQUIRED] ${decision.reason}`, {
      previousTradingDate: decision.previousTradingDate,
      currentTradingDate: decision.currentTradingDate,
      timestampMs: decision.timestampMs,
      cePositionId: state.cePositionId,
      pePositionId: state.pePositionId,
    });

    return {
      action: "RECOVERY_REQUIRED",
      decision,
      state,
    };
  }
}
