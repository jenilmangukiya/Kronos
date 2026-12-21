import type { FastifyInstance } from "fastify";

import { AppError } from "../../errors/app-error.js";
import type { CreateStrategyInput, UpdateStrategyInput } from "./types.js";
import { liveMarketDataService } from "../market-data/live/live-market-data.service.js";
import { PaperTradingService } from "../paper-trading/service.js";
import { liveTickStore } from "../market-data/live/live-tick.store.js";
import { realtimeService } from "../realtime/realtime.service.js";
import { strategyRegistry } from "./runner/strategy-registry.js";
import {
  assertStraddleAveragingLivePaperEnabled,
  isStraddleAveragingLivePaperEnabled,
} from "./runner/handlers/straddle-averaging/activation.js";
import { validateStraddleAveragingConfig } from "./runner/handlers/straddle-averaging/config.js";
import {
  createInitialStraddleState,
  evaluateManualStart,
  getIstTradingDate,
  hasUnresolvedOpenPositions,
} from "./runner/handlers/straddle-averaging/engine.js";
import { straddleLiveCoordinator } from "./runner/handlers/straddle-averaging/live-coordinator.js";
import { replaySessions, stopReplaySession } from "../market-replay/replay.session.js";
import {
  STRADDLE_AVERAGING_STRATEGY_TYPE,
  type StraddleAveragingState,
} from "./runner/handlers/straddle-averaging/types.js";

export class StrategyService {
  constructor(
    private readonly app: FastifyInstance,
    private readonly db: FastifyInstance["db"],
  ) {}

  async create(userId: string, input: CreateStrategyInput) {
    if (input.mode === "LIVE") {
      throw new AppError(
        "Live strategy mode is not enabled",
        400,
        "LIVE_STRATEGY_DISABLED",
      );
    }

    this.validateStrategy(input);
    await this.assertAngelBrokerAccount(userId, input.brokerAccountId);

    const strategy = await this.db.strategy.create({
      data: {
        userId,
        brokerAccountId: input.brokerAccountId,
        name: input.name,
        symbol: input.symbol,
        strategyType: input.strategyType ?? "PRICE_BREAKOUT",
        instrumentType: input.instrumentType,
        mode: input.mode,
        status: "STOPPED",
        rules: input.rules as any,
        trade: input.trade as any,
        risk: (input.risk ?? {}) as any,
        state: {},
      },
    });

    await this.addLog(strategy.id, "Strategy created", {
      strategyId: strategy.id,
    });

    return strategy;
  }

  async list(userId: string) {
    return this.db.strategy.findMany({
      where: { userId },
      orderBy: { createdAt: "desc" },
    });
  }

  async getById(userId: string, strategyId: string) {
    const strategy = await this.db.strategy.findFirst({
      where: {
        id: strategyId,
        userId,
      },
    });

    if (!strategy) {
      throw new AppError("Strategy not found", 404, "STRATEGY_NOT_FOUND");
    }

    return strategy;
  }

  async delete(userId: string, strategyId: string) {
    const deletedStrategy = await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "strategies" WHERE id = ${strategyId} AND user_id = ${userId} FOR UPDATE`;

      const strategy = await tx.strategy.findFirst({
        where: { id: strategyId, userId },
      });
      if (!strategy) {
        throw new AppError("Strategy not found", 404, "STRATEGY_NOT_FOUND");
      }
      if (strategy.status === "RUNNING") {
        throw new AppError(
          "Stop the strategy before deleting it",
          409,
          "STRATEGY_DELETE_RUNNING_NOT_ALLOWED",
        );
      }

      const openPosition = await tx.paperPosition.findFirst({
        where: { userId, strategyId, status: "OPEN" },
        select: { id: true },
      });
      if (openPosition) {
        throw new AppError(
          "Close all open paper positions before deleting this strategy",
          409,
          "STRATEGY_DELETE_OPEN_POSITIONS_NOT_ALLOWED",
        );
      }

      const replaySession = replaySessions.get(strategyId);
      if (replaySession?.userId === userId) {
        stopReplaySession(replaySession);
      }

      // Keep trade history while removing its reference to the deleted strategy.
      await tx.paperOrder.updateMany({
        where: { userId, strategyId },
        data: { strategyId: null },
      });
      await tx.paperPosition.updateMany({
        where: { userId, strategyId },
        data: { strategyId: null },
      });

      return tx.strategy.delete({ where: { id: strategyId } });
    });

    straddleLiveCoordinator.unregisterStrategy(strategyId);
    realtimeService.publishStrategyDataChanged(strategyId, [
      "logs",
      "orders",
      "positions",
      "strategy",
      "runtime",
    ]);

    return { success: true, id: deletedStrategy.id };
  }

  async update(userId: string, strategyId: string, input: UpdateStrategyInput) {
    const existing = await this.db.strategy.findUnique({
      where: { id: strategyId },
    });

    if (existing) {
      if (existing.userId !== userId) {
        throw new AppError("Strategy not found", 404, "STRATEGY_NOT_FOUND");
      }

      await this.assertAngelBrokerAccount(
        userId,
        input.brokerAccountId ?? existing.brokerAccountId,
      );

      if (existing.status === "RUNNING") {
        throw new AppError(
          "Stop strategy before editing",
          400,
          "STRATEGY_EDIT_RUNNING_NOT_ALLOWED",
        );
      }

      const openPosition = await this.db.paperPosition.findFirst({
        where: {
          userId,
          strategyId,
          status: "OPEN",
        },
      });

      if (openPosition) {
        throw new AppError(
          "Exit open position before editing strategy",
          400,
          "STRATEGY_EDIT_OPEN_POSITION_NOT_ALLOWED",
        );
      }

      if (existing.strategyType === "STRADDLE_AVERAGING") {
        const strategy = await this.db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT id FROM "strategies" WHERE id = ${strategyId} FOR UPDATE`;

          const latest = await tx.strategy.findUnique({
            where: { id: strategyId },
          });
          if (!latest || latest.userId !== userId) {
            throw new AppError("Strategy not found", 404, "STRATEGY_NOT_FOUND");
          }
          if (latest.status === "RUNNING") {
            throw new AppError(
              "Stop strategy before editing",
              400,
              "STRATEGY_EDIT_RUNNING_NOT_ALLOWED",
            );
          }

          const latestOpenPosition = await tx.paperPosition.findFirst({
            where: { userId, strategyId, status: "OPEN" },
          });
          if (latestOpenPosition) {
            throw new AppError(
              "Exit open position before editing strategy",
              400,
              "STRATEGY_EDIT_OPEN_POSITION_NOT_ALLOWED",
            );
          }

          const latestPhase = (latest.state as { phase?: string } | null)?.phase;
          if (
            latestPhase === "INITIALIZING" ||
            latestPhase === "OBSERVING" ||
            latestPhase === "POSITION_OPEN" ||
            latestPhase === "EXITING"
          ) {
            throw new AppError(
              `Cannot edit STRADDLE_AVERAGING strategy during active trading cycle (phase: ${latestPhase})`,
              409,
              "STRATEGY_EDIT_ACTIVE_CYCLE_NOT_ALLOWED",
            );
          }

          this.validateStrategy(input, latest);

          return tx.strategy.update({
            where: { id: strategyId },
            data: {
              brokerAccountId: input.brokerAccountId ?? latest.brokerAccountId,
              name: input.name,
              symbol: input.symbol,
              strategyType: input.strategyType,
              instrumentType: input.instrumentType,
              rules: input.rules as any,
              trade: input.trade as any,
              risk: input.risk as any,
              lastTriggeredAt: null,
              state: {},
            },
          });
        });

        await this.addLog(strategy.id, "Strategy updated");

        realtimeService.publishStrategyDataChanged(strategy.id, [
          "logs",
          "strategy",
          "runtime",
        ]);

        return strategy;
      }

      this.validateStrategy(input, existing);

      const strategy = await this.db.strategy.update({
        where: { id: strategyId },
        data: {
          brokerAccountId: input.brokerAccountId ?? existing.brokerAccountId,
          name: input.name,
          symbol: input.symbol,
          strategyType: input.strategyType,
          instrumentType: input.instrumentType,
          rules: input.rules as any,
          trade: input.trade as any,
          risk: input.risk as any,
          lastTriggeredAt: null,
          state: {},
        },
      });

      await this.addLog(strategy.id, "Strategy updated");

      realtimeService.publishStrategyDataChanged(strategy.id, [
        "logs",
        "strategy",
        "runtime",
      ]);

      return strategy;
    } else {
      this.validateStrategy(input);

      const strategy = await this.db.strategy.create({
        data: {
          id: strategyId,
          userId,
          brokerAccountId: input.brokerAccountId,
          name: input.name ?? "Unnamed Strategy",
          symbol: input.symbol ?? "",
          strategyType: input.strategyType ?? "PRICE_BREAKOUT",
          instrumentType: input.instrumentType ?? "EQUITY",
          mode: input.mode ?? "PAPER",
          status: "STOPPED",
          rules: (input.rules ?? {}) as any,
          trade: (input.trade ?? {}) as any,
          risk: (input.risk ?? {}) as any,
          state: {},
        },
      });

      await this.addLog(strategy.id, "Strategy created", {
        strategyId: strategy.id,
      });

      realtimeService.publishStrategyDataChanged(strategy.id, [
        "logs",
        "strategy",
        "runtime",
      ]);

      return strategy;
    }
  }

  async start(userId: string, strategyId: string) {
    const strategy = await this.getById(userId, strategyId);

    if (strategy.status === "RUNNING") {
      return strategy;
    }

    if (strategy.mode === "LIVE") {
      throw new AppError(
        "Live strategy mode is not enabled",
        400,
        "LIVE_STRATEGY_DISABLED",
      );
    }

    if (!strategy.brokerAccountId) {
      throw new AppError(
        "Broker account is required to start strategy",
        400,
        "STRATEGY_BROKER_ACCOUNT_REQUIRED",
      );
    }

    const rules = (strategy.rules || {}) as any;
    const trade = (strategy.trade || {}) as any;

    const handler = strategyRegistry.get(strategy.strategyType);
    if (!handler) {
      throw new AppError(
        "No handler found for strategy type",
        400,
        "STRATEGY_TYPE_NOT_SUPPORTED",
      );
    }

    if (strategy.strategyType === STRADDLE_AVERAGING_STRATEGY_TYPE) {
      return this.startStraddleAveraging(userId, strategy);
    }

    await liveMarketDataService.start(
      this.app,
      userId,
      strategy.brokerAccountId,
    );

    const subscriptions = handler.getRequiredSubscriptions(strategy);
    liveMarketDataService.subscribe(userId, strategy.brokerAccountId, subscriptions as any);

    const openPosition = await this.db.paperPosition.findFirst({
      where: {
        userId,
        strategyId: strategy.id,
        status: "OPEN",
      },
    });

    const currentState = (strategy.state || {}) as any;
    const newState = {
      ...currentState,
      isSubscribed: false,
      isDataReady: false,
      subscriptionStartTime: 0,
    };

    const updated = await this.db.strategy.update({
      where: { id: strategy.id },
      data: {
        status: "RUNNING",
        lastTriggeredAt: openPosition ? strategy.lastTriggeredAt : null,
        state: newState,
      },
    });

    await this.addLog(strategy.id, "Strategy started");
    await this.addLog(strategy.id, "Live market data subscribed", {
      underlyingToken: rules.underlyingToken,
      tradeToken: trade.token,
    });

    realtimeService.publishStrategyDataChanged(strategy.id, [
      "logs",
      "strategy",
      "runtime",
    ]);

    return updated;
  }

  async stop(userId: string, strategyId: string) {
    const strategy = await this.getById(userId, strategyId);

    if (strategy.strategyType === STRADDLE_AVERAGING_STRATEGY_TYPE) {
      return this.stopStraddleAveraging(userId, strategyId);
    }

    const updated = await this.db.strategy.update({
      where: { id: strategy.id },
      data: {
        status: "STOPPED",
      },
    });

    if (strategy.status === "RUNNING" && strategy.brokerAccountId) {
      const handler = strategyRegistry.get(strategy.strategyType);
      try {
        if (handler) {
          const subscriptions = handler.getRequiredSubscriptions(strategy);
          liveMarketDataService.unsubscribe(userId, strategy.brokerAccountId, subscriptions as any);
          await this.addLog(strategy.id, "Live market data unsubscribed");
        }
      } catch {
        await this.addLog(strategy.id, "Live unsubscribe skipped");
      }
    }

    await this.addLog(strategy.id, "Strategy stopped");

    realtimeService.publishStrategyDataChanged(strategy.id, [
      "logs",
      "strategy",
      "runtime",
    ]);

    return updated;
  }

  async stopAndExit(userId: string, strategyId: string) {
    const strategy = await this.getById(userId, strategyId);

    if (strategy.strategyType === STRADDLE_AVERAGING_STRATEGY_TYPE) {
      assertStraddleAveragingLivePaperEnabled();
      const exitResult = await straddleLiveCoordinator.executeManualPairedExit({
        app: this.app,
        userId,
        strategyId,
      });
      const updated = await this.getById(userId, strategyId);
      return {
        strategy: updated,
        exitResult,
      };
    }

    const openPosition = await this.db.paperPosition.findFirst({
      where: {
        userId,
        strategyId: strategy.id,
        status: "OPEN",
      },
    });

    let exitResult = null;
    if (openPosition) {
      const paperTradingService = new PaperTradingService(this.db);
      exitResult = await paperTradingService.exitPosition(userId, openPosition.id, {});
      await this.addLog(strategy.id, "Manual stop and exit executed");
    } else {
      await this.addLog(strategy.id, "Manual stop executed, no open position found");
    }

    const updated = await this.stop(userId, strategyId);

    realtimeService.publishStrategyDataChanged(strategy.id, [
      "logs",
      "orders",
      "positions",
      "strategy",
      "runtime",
    ]);

    return {
      strategy: updated,
      exitResult,
    };
  }

  async reset(userId: string, strategyId: string) {
    const strategy = await this.getById(userId, strategyId);

    if (strategy.strategyType === "STRADDLE_AVERAGING") {
      const preResetGeneration =
        straddleLiveCoordinator.getRegistrationGeneration(strategy.id);
      const today = getIstTradingDate(Date.now());

      const updated = await this.db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM "strategies" WHERE id = ${strategyId} FOR UPDATE`;

        const latest = await tx.strategy.findUnique({
          where: { id: strategyId },
        });
        if (!latest || latest.userId !== userId) {
          throw new AppError("Strategy not found", 404, "STRATEGY_NOT_FOUND");
        }

        const openPos = await tx.paperPosition.findFirst({
          where: { userId, strategyId: latest.id, status: "OPEN" },
        });
        if (openPos) {
          throw new AppError(
            "Cannot reset STRADDLE_AVERAGING strategy while open positions exist",
            409,
            "STRATEGY_RESET_OPEN_POSITIONS_NOT_ALLOWED",
          );
        }

        const latestState = (latest.state || {}) as Partial<StraddleAveragingState>;
        if (
          latestState.phase === "COMPLETED" &&
          latestState.tradingDate === today
        ) {
          throw new AppError(
            `Cannot reset STRADDLE_AVERAGING after completing today's trading cycle (${today}); manual start is only permitted on the next trading day`,
            409,
            "STRATEGY_RESET_COMPLETED_CYCLE_NOT_ALLOWED",
          );
        }

        return tx.strategy.update({
          where: { id: latest.id },
          data: {
            status: "STOPPED",
            lastTriggeredAt: null,
            state: {},
          },
        });
      });

      // Unregister in-memory coordinator AFTER DB commit using the captured
      // pre-reset generation so a concurrently started runtime is never removed.
      straddleLiveCoordinator.unregisterStrategy(
        strategy.id,
        preResetGeneration > 0 ? preResetGeneration : undefined,
      );

      await this.addLog(strategy.id, "Strategy reset");

      realtimeService.publishStrategyDataChanged(strategy.id, [
        "logs",
        "strategy",
        "runtime",
      ]);

      return updated;
    }

    if (strategy.status === "RUNNING" && strategy.brokerAccountId) {
      const handler = strategyRegistry.get(strategy.strategyType);
      try {
        if (handler) {
          const subscriptions = handler.getRequiredSubscriptions(strategy);
          liveMarketDataService.unsubscribe(userId, strategy.brokerAccountId, subscriptions as any);
          await this.addLog(strategy.id, "Live market data unsubscribed");
        }
      } catch {
        // Ignore unsubscribe error during reset
      }
    }

    const updated = await this.db.strategy.update({
      where: { id: strategy.id },
      data: {
        status: "STOPPED",
        lastTriggeredAt: null,
        state: {},
      },
    });

    await this.addLog(strategy.id, "Strategy reset");

    realtimeService.publishStrategyDataChanged(strategy.id, [
      "logs",
      "strategy",
      "runtime",
    ]);

    return updated;
  }

  async duplicate(userId: string, strategyId: string) {
    const strategy = await this.getById(userId, strategyId);

    const duplicated = await this.db.strategy.create({
      data: {
        userId,
        brokerAccountId: strategy.brokerAccountId,
        name: strategy.name + " Copy",
        symbol: strategy.symbol,
        strategyType: strategy.strategyType,
        instrumentType: strategy.instrumentType,
        mode: strategy.mode,
        rules: strategy.rules ?? {},
        trade: strategy.trade ?? {},
        risk: strategy.risk ?? {},
        status: "STOPPED",
        lastTriggeredAt: null,
        state: {},
      },
    });

    await this.addLog(duplicated.id, "Strategy duplicated");

    realtimeService.publishStrategyDataChanged(duplicated.id, [
      "logs",
      "strategy",
      "runtime",
    ]);

    return duplicated;
  }

  async updateState(strategyId: string, state: Record<string, unknown>) {
    return this.db.strategy.update({
      where: { id: strategyId },
      data: { state: state as any },
    });
  }

  async mergeState(strategyId: string, partialState: Record<string, unknown>) {
    const strategy = await this.db.strategy.findUnique({
      where: { id: strategyId },
      select: { state: true },
    });

    const currentState =
      strategy?.state && typeof strategy.state === "object"
        ? (strategy.state as Record<string, unknown>)
        : {};

    return this.db.strategy.update({
      where: { id: strategyId },
      data: {
        state: {
          ...currentState,
          ...partialState,
        } as any,
      },
    });
  }

  async getLogs(userId: string, strategyId: string) {
    await this.getById(userId, strategyId);

    return this.db.strategyLog.findMany({
      where: {
        strategyId,
      },
      orderBy: {
        createdAt: "desc",
      },
      take: 100,
    });
  }

  async addLog(strategyId: string, message: string, meta?: unknown) {
    return this.db.strategyLog.create({
      data: {
        strategyId,
        message,
        meta: meta ?? {},
      },
    });
  }

  private getTodayRange() {
    const start = new Date();
    start.setHours(0, 0, 0, 0);

    const end = new Date();
    end.setHours(23, 59, 59, 999);

    return { start, end };
  }

  private async getTodayEntryCount(strategyId: string, entrySide: "BUY" | "SELL") {
    const { start, end } = this.getTodayRange();

    return this.db.paperOrder.count({
      where: {
        strategyId,
        side: entrySide,
        createdAt: {
          gte: start,
          lte: end,
        },
      },
    });
  }

  private getReEntryMode(strategy: any): string {
    const risk = (strategy.risk || {}) as any;
    return risk.reEntryMode || "NO_REENTRY";
  }

  async getRuntimeStatus(userId: string, strategyId: string) {
    const strategy = await this.getById(userId, strategyId);

    const openPosition = await this.db.paperPosition.findFirst({
      where: {
        userId,
        strategyId: strategy.id,
        status: "OPEN",
      },
    });
    const hasOpenPosition = !!openPosition;

    const trade = (strategy.trade || {}) as any;
    const entrySide = trade.side || "BUY";
    const tradesToday = await this.getTodayEntryCount(strategy.id, entrySide);

    const risk = (strategy.risk || {}) as any;
    const maxTradesPerDay = risk.maxTradesPerDay ?? 1;
    const reEntryMode = this.getReEntryMode(strategy);

    const rules = (strategy.rules || {}) as any;
    const underlyingToken = rules.underlyingToken;
    const brokerAccountId = strategy.brokerAccountId;

    const handler = strategyRegistry.get(strategy.strategyType);
    let handlerStatus: Record<string, any> = {};
    if (handler && handler.getRuntimeStatus) {
      handlerStatus = await handler.getRuntimeStatus({
        app: this.app,
        strategy,
      });
    }

    const tick = (brokerAccountId && underlyingToken)
      ? liveTickStore.getTick(brokerAccountId, underlyingToken)
      : null;

    const tradeToken = trade.token;
    const tradeTick = (brokerAccountId && tradeToken)
      ? liveTickStore.getTick(brokerAccountId, tradeToken)
      : null;

    let canEnter = false;
    let reason = "";

    if (strategy.status !== "RUNNING") {
      canEnter = false;
      reason = "Strategy is stopped";
    } else if (hasOpenPosition) {
      canEnter = false;
      reason = "Open position exists, monitoring exit";
    } else if (!tick) {
      canEnter = false;
      reason = "Waiting for live tick";
    } else if (reEntryMode === "NO_REENTRY" && tradesToday > 0) {
      canEnter = false;
      reason = "Re-entry blocked by NO_REENTRY mode";
    } else if (tradesToday >= maxTradesPerDay) {
      canEnter = false;
      reason = "Max trades reached for today";
    } else if (!handler) {
      canEnter = false;
      reason = "No handler found for strategy type";
    } else if (handlerStatus.condition?.matched) {
      canEnter = true;
      reason = "Entry condition matched";
    } else {
      canEnter = false;
      reason = "Waiting for entry condition";
    }

    return {
      strategyId: strategy.id,
      status: strategy.status,
      mode: strategy.mode,
      strategyType: strategy.strategyType,
      brokerAccountId: strategy.brokerAccountId,
      hasOpenPosition,
      openPosition: openPosition || null,
      tradesToday,
      maxTradesPerDay,
      reEntryMode,
      canEnter,
      reason,
      liveTick: tick,
      tradeTick,
      condition: handlerStatus.condition || null,
      strategySignal: handlerStatus.strategySignal || null,
      state: strategy.state || {},
      ...(strategy.strategyType === STRADDLE_AVERAGING_STRATEGY_TYPE
        ? {
            straddleObservability:
              straddleLiveCoordinator.getObservabilitySnapshot(strategy.id),
            straddleLivePaperEnabled: isStraddleAveragingLivePaperEnabled(),
          }
        : {}),
    };
  }

  private async startStraddleAveraging(
    userId: string,
    strategy: {
      id: string;
      brokerAccountId: string | null;
      name: string;
      symbol: string;
      instrumentType: string;
      rules: unknown;
      trade: unknown;
      risk: unknown;
      state: unknown;
    },
    nowMs: number = Date.now(),
  ) {
    assertStraddleAveragingLivePaperEnabled();

    const config = validateStraddleAveragingConfig({
      name: strategy.name,
      symbol: strategy.symbol,
      instrumentType: strategy.instrumentType,
      rules: strategy.rules,
      trade: strategy.trade,
      risk: strategy.risk ?? {},
    });

    const eventDate = getIstTradingDate(nowMs);

    const { updated, nextState } = await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "strategies" WHERE id = ${strategy.id} FOR UPDATE`;

      const latest = await tx.strategy.findUnique({
        where: { id: strategy.id },
      });
      if (!latest || latest.userId !== userId) {
        throw new AppError("Strategy not found", 404, "STRATEGY_NOT_FOUND");
      }

      const openPositions = await tx.paperPosition.findMany({
        where: { userId, strategyId: latest.id, status: "OPEN" },
      });

      const rawState = (latest.state || {}) as Partial<StraddleAveragingState>;
      const currentState: StraddleAveragingState = rawState.phase
        ? ({
            ...createInitialStraddleState(rawState.tradingDate ?? null),
            ...rawState,
            entries: Array.isArray(rawState.entries) ? rawState.entries : [],
          } as StraddleAveragingState)
        : createInitialStraddleState(null);

      // Block starting a new cycle while previous-day unresolved positions exist.
      if (
        currentState.tradingDate !== null &&
        currentState.tradingDate < eventDate &&
        (hasUnresolvedOpenPositions(currentState) || openPositions.length > 0)
      ) {
        throw new AppError(
          `Unresolved open positions from previous trading date ${currentState.tradingDate} require recovery before starting ${eventDate}`,
          409,
          "RECOVERY_REQUIRED",
        );
      }

      // Block same-day restart after a completed cycle.
      if (
        currentState.tradingDate === eventDate &&
        currentState.phase === "COMPLETED"
      ) {
        throw new AppError(
          `Trading cycle for ${eventDate} is already completed; manual start is only permitted on the next trading day`,
          409,
          "STRATEGY_CYCLE_COMPLETED",
        );
      }

      const startEval = evaluateManualStart(nowMs, config.rules, currentState);

      if (startEval.isLateStart) {
        await tx.strategy.update({
          where: { id: latest.id },
          data: {
            status: "STOPPED",
            state: startEval.nextState as any,
          },
        });
        await tx.strategyLog.create({
          data: {
            strategyId: latest.id,
            message: `[LATE START] ${startEval.warning}`,
            meta: { tradingDate: eventDate, timestampMs: nowMs },
          },
        });
        throw new AppError(
          startEval.warning || "Strategy started after 09:20 IST",
          409,
          "STRADDLE_LATE_START_BLOCKED",
        );
      }

      const saved = await tx.strategy.update({
        where: { id: latest.id },
        data: {
          status: "RUNNING",
          state: startEval.nextState as any,
        },
      });

      await tx.strategyLog.create({
        data: {
          strategyId: latest.id,
          message: `Strategy started for ${eventDate} (phase: ${startEval.nextState.phase})`,
          meta: { tradingDate: eventDate, phase: startEval.nextState.phase },
        },
      });

      return { updated: saved, nextState: startEval.nextState };
    });

    await liveMarketDataService.start(
      this.app,
      userId,
      strategy.brokerAccountId!,
    );

    await straddleLiveCoordinator.registerStrategy({
      app: this.app,
      userId,
      strategyId: strategy.id,
      brokerAccountId: strategy.brokerAccountId!,
      config,
      initialState: nextState,
    });

    realtimeService.publishStrategyDataChanged(strategy.id, [
      "logs",
      "strategy",
      "runtime",
    ]);

    return updated;
  }

  private async stopStraddleAveraging(userId: string, strategyId: string) {
    const preStopGeneration =
      straddleLiveCoordinator.getRegistrationGeneration(strategyId);

    const updated = await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "strategies" WHERE id = ${strategyId} FOR UPDATE`;

      const latest = await tx.strategy.findUnique({
        where: { id: strategyId },
      });
      if (!latest || latest.userId !== userId) {
        throw new AppError("Strategy not found", 404, "STRATEGY_NOT_FOUND");
      }

      const openPos = await tx.paperPosition.findFirst({
        where: { userId, strategyId: latest.id, status: "OPEN" },
      });
      if (openPos) {
        throw new AppError(
          "Cannot stop STRADDLE_AVERAGING while open positions exist; use Stop & Exit to close both legs safely",
          409,
          "STRADDLE_STOP_WITH_OPEN_POSITIONS_FORBIDDEN",
        );
      }

      const saved = await tx.strategy.update({
        where: { id: latest.id },
        data: { status: "STOPPED" },
      });

      await tx.strategyLog.create({
        data: {
          strategyId: latest.id,
          message: "Strategy stopped (no open positions)",
          meta: {},
        },
      });

      return saved;
    });

    straddleLiveCoordinator.unregisterStrategy(
      strategyId,
      preStopGeneration > 0 ? preStopGeneration : undefined,
    );

    realtimeService.publishStrategyDataChanged(strategyId, [
      "logs",
      "strategy",
      "runtime",
    ]);

    return updated;
  }

  private async assertAngelBrokerAccount(
    userId: string,
    brokerAccountId: string | null | undefined,
  ) {
    if (!brokerAccountId) return;

    const account = await this.db.brokerAccount.findFirst({
      where: { id: brokerAccountId, userId },
      select: { broker: true },
    });
    if (!account) {
      throw new AppError(
        "Broker account not found",
        404,
        "BROKER_ACCOUNT_NOT_FOUND",
      );
    }
    if (account.broker !== "ANGEL_ONE") {
      throw new AppError(
        "Select an Angel One account for strategy market data and replay",
        400,
        "STRATEGY_BROKER_NOT_SUPPORTED",
      );
    }
  }

  private validateStrategy(input: CreateStrategyInput | UpdateStrategyInput, existing?: any) {
    const name = input.name !== undefined ? input.name : (existing ? existing.name : undefined);
    const strategyType = input.strategyType !== undefined ? input.strategyType : (existing ? existing.strategyType : "PRICE_BREAKOUT");
    const instrumentType = input.instrumentType !== undefined ? input.instrumentType : (existing ? existing.instrumentType : undefined);
    const rules = input.rules !== undefined ? input.rules : (existing ? existing.rules : undefined);
    const trade = input.trade !== undefined ? input.trade : (existing ? existing.trade : undefined);
    const risk = input.risk !== undefined ? input.risk : (existing ? existing.risk : undefined);

    const handler = strategyRegistry.get(strategyType);
    if (!handler) {
      throw new AppError("Invalid strategy type", 400, "INVALID_STRATEGY_CONFIG");
    }

    try {
      handler.validateConfig({
        rules,
        trade,
        risk,
        instrumentType: instrumentType || "",
        name: name || "",
      });
    } catch (err: any) {
      if (err instanceof AppError) {
        throw err;
      }
      throw new AppError(err.message || "Invalid strategy configuration", 400, "INVALID_STRATEGY_CONFIG");
    }
  }
}
