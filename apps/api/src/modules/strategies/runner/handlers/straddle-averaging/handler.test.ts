import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { PaperTradingService } from "../../../../paper-trading/service.js";
import { StrategyService } from "../../../service.js";
import { DEFAULT_STRADDLE_RULES, DEFAULT_STRADDLE_TRADE } from "./config.js";
import {
  applyContractsLocked,
  applyInitializationConfirmed,
  createInitialStraddleState,
  selectAtmStraddleContracts,
} from "./engine.js";
import type { StraddleMarketSnapshot } from "./environment.js";
import { StraddleAveragingHandler } from "./handler.js";
import { PaperStraddleExecutionEnvironment } from "./paper-environment.js";
import { StraddlePairedExecutionService } from "./paired-execution.service.js";
import type {
  OptionContractCandidate,
  StraddleAveragingConfig,
  StraddleAveragingState,
} from "./types.js";

function istMs(dateStr: string, timeStr: string): number {
  return new Date(`${dateStr}T${timeStr}+05:30`).getTime();
}

function makeConfig(
  overrides?: {
    rules?: Partial<StraddleAveragingConfig["rules"]>;
    trade?: Partial<StraddleAveragingConfig["trade"]>;
  },
): StraddleAveragingConfig {
  return {
    name: "NIFTY Straddle Averaging",
    symbol: "NIFTY",
    instrumentType: "OPTION",
    rules: {
      ...DEFAULT_STRADDLE_RULES,
      underlyingToken: "99926000",
      ...overrides?.rules,
    },
    trade: {
      ...DEFAULT_STRADDLE_TRADE,
      expiry: "18JUN2026",
      ...overrides?.trade,
    },
    risk: {},
  };
}

function makeContracts(
  expiry = "18JUN2026",
  lotSize = 75,
): OptionContractCandidate[] {
  return [
    { token: "CE_24000", symbol: "NIFTY18JUN2624000CE", strike: 24000, optionType: "CE", expiry, lotSize },
    { token: "PE_24000", symbol: "NIFTY18JUN2624000PE", strike: 24000, optionType: "PE", expiry, lotSize },
    { token: "CE_24050", symbol: "NIFTY18JUN2624050CE", strike: 24050, optionType: "CE", expiry, lotSize },
    { token: "PE_24050", symbol: "NIFTY18JUN2624050PE", strike: 24050, optionType: "PE", expiry, lotSize },
    { token: "CE_24100", symbol: "NIFTY18JUN2624100CE", strike: 24100, optionType: "CE", expiry, lotSize },
    { token: "PE_24100", symbol: "NIFTY18JUN2624100PE", strike: 24100, optionType: "PE", expiry, lotSize },
  ];
}

interface MockStrategyRow {
  id: string;
  userId: string;
  brokerAccountId: string | null;
  name: string;
  symbol: string;
  strategyType: string;
  instrumentType: string;
  mode: "PAPER" | "LIVE";
  status: "RUNNING" | "STOPPED";
  rules: any;
  trade: any;
  risk: any;
  state: any;
  lastTriggeredAt: Date | null;
}

interface MockPositionRow {
  id: string;
  userId: string;
  strategyId: string | null;
  brokerAccountId: string | null;
  instrumentType: string;
  token: string;
  symbol: string;
  exchangeType: number;
  exchange: string;
  side: "LONG" | "SHORT";
  quantity: number;
  avgPrice: number;
  status: "OPEN" | "CLOSED";
  realizedPnl: number;
  closedAt: Date | null;
}

interface MockOrderRow {
  id: string;
  userId: string;
  strategyId?: string | null;
  token: string;
  side: "BUY" | "SELL";
  quantity: number;
  price: number;
}

/**
 * Mocked transactional DB harness with per-strategy lock serialization.
 * Explicitly a mocked environment — NOT a substitute for real PostgreSQL testing.
 */
function createMockDb(
  initialStrategies: MockStrategyRow[],
  faults: { failOnOrderCreateCall?: number; delayLockMs?: number } = {},
) {
  let strategies = new Map<string, MockStrategyRow>(
    initialStrategies.map((s) => [s.id, structuredClone(s)]),
  );
  let orders: MockOrderRow[] = [];
  let positions: MockPositionRow[] = [];
  let logs: Array<{ id: string; strategyId: string; message: string; meta: any }> = [];
  let idSeq = 1;
  const locks = new Map<string, Promise<void>>();
  const notifications: Array<{ strategyId: string; scopes: string[] }> = [];

  const db: any = {
    strategy: {
      findUnique: async ({ where }: any) => {
        const row = strategies.get(where.id);
        return row ? structuredClone(row) : null;
      },
      findFirst: async ({ where }: any) => {
        for (const s of strategies.values()) {
          if (
            (where.id === undefined || s.id === where.id) &&
            (where.userId === undefined || s.userId === where.userId)
          ) {
            return structuredClone(s);
          }
        }
        return null;
      },
      update: async ({ where, data }: any) => {
        const existing = strategies.get(where.id);
        if (!existing) throw new Error("Strategy not found");
        const updated = { ...existing, ...data };
        strategies.set(where.id, updated);
        return structuredClone(updated);
      },
    },
    paperPosition: {
      findFirst: async ({ where }: any) => {
        const found = positions.find(
          (p) =>
            (where.id === undefined || p.id === where.id) &&
            (where.userId === undefined || p.userId === where.userId) &&
            (where.token === undefined || p.token === where.token) &&
            (where.status === undefined || p.status === where.status) &&
            (where.strategyId === undefined || p.strategyId === where.strategyId),
        );
        return found ? structuredClone(found) : null;
      },
      findMany: async ({ where }: any) =>
        positions
          .filter(
            (p) =>
              (where.userId === undefined || p.userId === where.userId) &&
              (where.strategyId === undefined || p.strategyId === where.strategyId) &&
              (where.status === undefined || p.status === where.status),
          )
          .map((p) => structuredClone(p)),
    },
    strategyLog: {
      create: async ({ data }: any) => {
        const row = { id: `log_${idSeq++}`, ...data };
        logs.push(row);
        return structuredClone(row);
      },
    },
    $transaction: async <T>(cb: (tx: any) => Promise<T>): Promise<T> => {
      let lockedStrategyId: string | null = null;
      let releaseLock: (() => void) | undefined;

      let txStrategies = new Map(
        Array.from(strategies.entries()).map(([k, v]) => [k, structuredClone(v)]),
      );
      let txOrders = structuredClone(orders);
      let txPositions = structuredClone(positions);
      let txLogs = structuredClone(logs);
      let orderCalls = 0;

      const refresh = () => {
        txStrategies = new Map(
          Array.from(strategies.entries()).map(([k, v]) => [k, structuredClone(v)]),
        );
        txOrders = structuredClone(orders);
        txPositions = structuredClone(positions);
        txLogs = structuredClone(logs);
      };

      const tx: any = {
        $queryRaw: async (_strings: TemplateStringsArray, strategyId: string) => {
          while (locks.has(strategyId)) {
            await locks.get(strategyId);
          }
          lockedStrategyId = strategyId;
          const p = new Promise<void>((resolve) => {
            releaseLock = resolve;
          });
          locks.set(strategyId, p);
          refresh();
          return [{ id: strategyId }];
        },
        strategy: {
          findUnique: async ({ where }: any) => {
            const row = txStrategies.get(where.id);
            return row ? structuredClone(row) : null;
          },
          update: async ({ where, data }: any) => {
            const existing = txStrategies.get(where.id);
            if (!existing) throw new Error("Strategy not found");
            const updated = { ...existing, ...data };
            txStrategies.set(where.id, updated);
            return structuredClone(updated);
          },
        },
        paperOrder: {
          create: async ({ data }: any) => {
            orderCalls++;
            if (faults.failOnOrderCreateCall === orderCalls) {
              throw new Error(`Simulated order create failure #${orderCalls}`);
            }
            const row: MockOrderRow = { id: `ord_${idSeq++}`, ...data };
            txOrders.push(row);
            return structuredClone(row);
          },
        },
        paperPosition: {
          findFirst: async ({ where }: any) => {
            const found = txPositions.find(
              (p) =>
                (where.id === undefined || p.id === where.id) &&
                (where.userId === undefined || p.userId === where.userId) &&
                (where.token === undefined || p.token === where.token) &&
                (where.status === undefined || p.status === where.status) &&
                (where.strategyId === undefined || p.strategyId === where.strategyId),
            );
            return found ? structuredClone(found) : null;
          },
          findMany: async ({ where }: any) =>
            txPositions
              .filter(
                (p) =>
                  (where.userId === undefined || p.userId === where.userId) &&
                  (where.strategyId === undefined || p.strategyId === where.strategyId) &&
                  (where.status === undefined || p.status === where.status),
              )
              .map((p) => structuredClone(p)),
          create: async ({ data }: any) => {
            const row: MockPositionRow = {
              id: `pos_${idSeq++}`,
              realizedPnl: 0,
              closedAt: null,
              ...data,
            };
            txPositions.push(row);
            return structuredClone(row);
          },
          update: async ({ where, data }: any) => {
            const idx = txPositions.findIndex((p) => p.id === where.id);
            if (idx === -1) throw new Error("Position not found");
            const updated = { ...txPositions[idx]!, ...data };
            txPositions[idx] = updated;
            return structuredClone(updated);
          },
        },
        strategyLog: {
          create: async ({ data }: any) => {
            const row = { id: `log_${idSeq++}`, ...data };
            txLogs.push(row);
            return structuredClone(row);
          },
        },
      };

      try {
        const result = await cb(tx);
        if (faults.delayLockMs) {
          await new Promise((r) => setTimeout(r, faults.delayLockMs));
        }
        strategies = txStrategies;
        orders = txOrders;
        positions = txPositions;
        logs = txLogs;
        return result;
      } finally {
        if (lockedStrategyId && releaseLock) {
          locks.delete(lockedStrategyId);
          releaseLock();
        }
      }
    },
  };

  return {
    db,
    getStrategy: (id = "strat_1") => structuredClone(strategies.get(id)!),
    getOrders: () => structuredClone(orders),
    getPositions: () => structuredClone(positions),
    getLogs: () => structuredClone(logs),
    getNotifications: () => structuredClone(notifications),
    addPosition: (pos: MockPositionRow) => {
      positions.push(structuredClone(pos));
    },
    setFaults: (next: { failOnOrderCreateCall?: number; delayLockMs?: number }) => {
      Object.assign(faults, next);
    },
    publish: (strategyId: string, scopes: string[]) => {
      notifications.push({ strategyId, scopes });
    },
  };
}

function makeStraddleRow(
  overrides: Partial<MockStrategyRow> = {},
): MockStrategyRow {
  const cfg = makeConfig();
  return {
    id: "strat_1",
    userId: "user_1",
    brokerAccountId: "broker_1",
    name: cfg.name,
    symbol: cfg.symbol,
    strategyType: "STRADDLE_AVERAGING",
    instrumentType: "OPTION",
    mode: "PAPER",
    status: "RUNNING",
    rules: cfg.rules,
    trade: cfg.trade,
    risk: {},
    state: createInitialStraddleState("2026-06-18"),
    lastTriggeredAt: null,
    ...overrides,
  };
}

describe("STRADDLE_AVERAGING — Phase 4 Handler & ExecutionEnvironment", () => {
  const handler = new StraddleAveragingHandler();

  describe("Initialization (1-9)", () => {
    it("1. Before 09:20 IST, no initialization, no orders, no log spam", async () => {
      const harness = createMockDb([makeStraddleRow()]);
      const env = new PaperStraddleExecutionEnvironment({
        db: harness.db,
        userId: "user_1",
        strategyId: "strat_1",
        getMarketSnapshot: async () => ({
          timestampMs: istMs("2026-06-18", "09:19:59"),
          underlyingPrice: 24050,
          cePrice: 140,
          pePrice: 140,
        }),
        getOptionContracts: async () => makeContracts(),
        publishStrategyDataChanged: harness.publish,
      });

      const res = await handler.processEvent({
        userId: "user_1",
        strategyId: "strat_1",
        config: makeConfig(),
        env,
      });

      assert.equal(res.action, "WAIT");
      assert.equal(res.state.phase, "WAITING_FOR_START");
      assert.equal(harness.getOrders().length, 0);
      assert.equal(harness.getLogs().length, 0);
    });

    it("2-3, 10. Valid initialization at 09:20 locks closest ATM CE/PE, captures initial premium, places 0 orders", async () => {
      const harness = createMockDb([makeStraddleRow()]);
      const env = new PaperStraddleExecutionEnvironment({
        db: harness.db,
        userId: "user_1",
        strategyId: "strat_1",
        getMarketSnapshot: async () => ({
          timestampMs: istMs("2026-06-18", "09:20:00"),
          underlyingPrice: 24042,
          cePrice: 142,
          pePrice: 138,
        }),
        getOptionContracts: async () => makeContracts(),
        publishStrategyDataChanged: harness.publish,
      });

      const res = await handler.processEvent({
        userId: "user_1",
        strategyId: "strat_1",
        config: makeConfig(),
        env,
      });

      assert.equal(res.action, "INITIALIZED");
      assert.equal(res.state.phase, "OBSERVING");
      assert.equal(res.state.lockedStrike, 24050);
      assert.equal(res.state.ceContract?.token, "CE_24050");
      assert.equal(res.state.peContract?.token, "PE_24050");
      assert.equal(res.state.initialCombinedPremium, 280);
      assert.equal(res.state.observationReference, 280);
      assert.equal(harness.getOrders().length, 0);
    });

    it("4-6. Missing option premium preserves pending strike lock and completes once both valid premiums arrive", async () => {
      const harness = createMockDb([makeStraddleRow()]);
      let currentSnapshot: StraddleMarketSnapshot = {
        timestampMs: istMs("2026-06-18", "09:20:05"),
        underlyingPrice: 24045, // selects 24050
        cePrice: 140,
        pePrice: null, // PE missing
      };
      const env = new PaperStraddleExecutionEnvironment({
        db: harness.db,
        userId: "user_1",
        strategyId: "strat_1",
        getMarketSnapshot: async () => currentSnapshot,
        getOptionContracts: async () => makeContracts(),
        publishStrategyDataChanged: harness.publish,
      });

      const step1 = await handler.processEvent({
        userId: "user_1",
        strategyId: "strat_1",
        config: makeConfig(),
        env,
      });
      assert.equal(step1.action, "INITIALIZING");
      assert.equal(step1.state.phase, "INITIALIZING");
      assert.equal(step1.state.lockedStrike, 24050);
      assert.equal(step1.state.observationReference, null);
      assert.equal(harness.getOrders().length, 0);

      // Next event: underlying moved to 24100, and both CE/PE quotes arrive.
      // Must preserve ORIGINAL locked strike 24050, NOT switch to 24100!
      currentSnapshot = {
        timestampMs: istMs("2026-06-18", "09:20:20"),
        underlyingPrice: 24100,
        cePrice: 145,
        pePrice: 135,
      };
      const step2 = await handler.processEvent({
        userId: "user_1",
        strategyId: "strat_1",
        config: makeConfig(),
        env,
      });
      assert.equal(step2.action, "INITIALIZED");
      assert.equal(step2.state.phase, "OBSERVING");
      assert.equal(step2.state.lockedStrike, 24050);
      assert.equal(step2.state.initialCombinedPremium, 280);
      assert.equal(harness.getOrders().length, 0);
    });

    it("7. Initialization-window expiration blocks the cycle (including from pending INITIALIZING)", async () => {
      const harness = createMockDb([makeStraddleRow()]);
      let snapshot: StraddleMarketSnapshot = {
        timestampMs: istMs("2026-06-18", "09:20:10"),
        underlyingPrice: 24045,
        cePrice: 140,
        pePrice: null,
      };
      const env = new PaperStraddleExecutionEnvironment({
        db: harness.db,
        userId: "user_1",
        strategyId: "strat_1",
        getMarketSnapshot: async () => snapshot,
        getOptionContracts: async () => makeContracts(),
        publishStrategyDataChanged: harness.publish,
      });

      await handler.processEvent({
        userId: "user_1",
        strategyId: "strat_1",
        config: makeConfig(),
        env,
      });

      snapshot = {
        timestampMs: istMs("2026-06-18", "09:21:00"),
        underlyingPrice: 24050,
        cePrice: 140,
        pePrice: 140,
      };
      const blocked = await handler.processEvent({
        userId: "user_1",
        strategyId: "strat_1",
        config: makeConfig(),
        env,
      });
      assert.equal(blocked.action, "BLOCKED_LATE_INITIALIZATION");
      assert.equal(blocked.state.phase, "LATE_START_BLOCKED");
      assert.equal(harness.getStrategy().status, "STOPPED");
      assert.equal(harness.getOrders().length, 0);

      // Subsequent ticks cannot initialize the blocked strategy
      const after = await handler.processEvent({
        userId: "user_1",
        strategyId: "strat_1",
        config: makeConfig(),
        env,
      });
      assert.equal(after.action, "WAIT");
      assert.equal(after.state.phase, "LATE_START_BLOCKED");
    });

    it("8. Duplicate initialization cannot overwrite already-locked state", () => {
      const contracts24050 = selectAtmStraddleContracts(24050, "18JUN2026", makeContracts());
      const contracts24100 = selectAtmStraddleContracts(24100, "18JUN2026", makeContracts());
      const locked = applyContractsLocked(createInitialStraddleState("2026-06-18"), {
        tradingDate: "2026-06-18",
        contracts: contracts24050,
        timestampMs: istMs("2026-06-18", "09:20:00"),
      });

      assert.throws(
        () =>
          applyInitializationConfirmed(locked, {
            tradingDate: "2026-06-18",
            contracts: contracts24100,
            cePrice: 140,
            pePrice: 140,
            timestampMs: istMs("2026-06-18", "09:20:10"),
          }),
        /Cannot overwrite pending locked contracts/,
      );
    });

    it("9. Invalid lot-size progression exceeding PRISMA_INT32_MAX is rejected during initialization", async () => {
      const cfg = makeConfig({ trade: { maxDoublings: 25 } }); // 2^25 * 75 > INT32_MAX
      const harness = createMockDb([
        makeStraddleRow({ rules: cfg.rules, trade: cfg.trade }),
      ]);
      const env = new PaperStraddleExecutionEnvironment({
        db: harness.db,
        userId: "user_1",
        strategyId: "strat_1",
        getMarketSnapshot: async () => ({
          timestampMs: istMs("2026-06-18", "09:20:00"),
          underlyingPrice: 24050,
          cePrice: 140,
          pePrice: 140,
        }),
        getOptionContracts: async () => makeContracts("18JUN2026", 75),
        publishStrategyDataChanged: harness.publish,
      });

      const res = await handler.processEvent({
        userId: "user_1",
        strategyId: "strat_1",
        config: cfg,
        env,
      });

      assert.equal(res.action, "EXECUTION_FAILED");
      assert.match(res.error || "", /exceeds maximum allowed quantity/);
      assert.equal(res.state.phase, "WAITING_FOR_START");
      assert.equal(harness.getOrders().length, 0);
    });
  });

  describe("Entry, Averaging, Exit & Completion (11-25)", () => {
    it("11-12, 14-16, 19-20. Full 1,2,4,8 averaging cycle + weighted-average target exit via handler", async () => {
      const harness = createMockDb([makeStraddleRow()]);
      let snapshot: StraddleMarketSnapshot = {
        timestampMs: istMs("2026-06-18", "09:20:00"),
        underlyingPrice: 24050,
        cePrice: 140,
        pePrice: 140,
      };
      const env = new PaperStraddleExecutionEnvironment({
        db: harness.db,
        userId: "user_1",
        strategyId: "strat_1",
        getMarketSnapshot: async () => snapshot,
        getOptionContracts: async () => makeContracts("18JUN2026", 75),
        publishStrategyDataChanged: harness.publish,
      });

      const cfg = makeConfig();
      const init = await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env });
      assert.equal(init.action, "INITIALIZED");

      const drops = [
        { time: "09:25:00", ce: 130, pe: 130, lots: 1 }, // 260
        { time: "09:35:00", ce: 120, pe: 120, lots: 2 }, // 240
        { time: "09:45:00", ce: 110, pe: 110, lots: 4 }, // 220
        { time: "09:55:00", ce: 100, pe: 100, lots: 8 }, // 200
      ];
      for (const d of drops) {
        snapshot = { timestampMs: istMs("2026-06-18", d.time), cePrice: d.ce, pePrice: d.pe };
        const res = await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env });
        assert.equal(res.action, "BOUGHT_PAIR");
        assert.equal(res.buyResult?.lotsPerLeg, d.lots);
        assert.equal(res.state.observationReference, d.ce + d.pe);
      }

      // 16. Further decline after 3 doublings produces WAIT
      snapshot = { timestampMs: istMs("2026-06-18", "10:05:00"), cePrice: 80, pePrice: 80 };
      const no5th = await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env });
      assert.equal(no5th.action, "WAIT");
      assert.equal(harness.getOrders().length, 8);

      // 20. Multiple-entry weighted avg = 214.6667 -> target = 224.6667; 225 triggers full exit
      snapshot = { timestampMs: istMs("2026-06-18", "11:00:00"), cePrice: 112.5, pePrice: 112.5 };
      const exited = await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env });
      assert.equal(exited.action, "EXITED_PAIR");
      assert.equal(exited.exitResult?.exitReason, "TARGET");
      assert.equal(exited.state.phase, "COMPLETED");
      assert.equal(harness.getStrategy().status, "STOPPED");
      assert.equal(harness.getOrders().length, 10);

      // 25. Completed strategy cannot purchase again
      snapshot = { timestampMs: istMs("2026-06-18", "11:10:00"), cePrice: 50, pePrice: 50 };
      const afterComplete = await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env });
      assert.equal(afterComplete.action, "WAIT");
      assert.equal(harness.getOrders().length, 10);
    });

    it("13, 17, 18. Failed buy preserves state; large gap buys only once; duplicate execution does not double entries", async () => {
      const harness = createMockDb([makeStraddleRow()]);
      let snapshot: StraddleMarketSnapshot = {
        timestampMs: istMs("2026-06-18", "09:20:00"),
        underlyingPrice: 24050,
        cePrice: 140,
        pePrice: 140,
      };
      const pairedSvc = new StraddlePairedExecutionService({
        db: harness.db,
        publishStrategyDataChanged: harness.publish,
      });
      const env = new PaperStraddleExecutionEnvironment({
        db: harness.db,
        userId: "user_1",
        strategyId: "strat_1",
        getMarketSnapshot: async () => snapshot,
        getOptionContracts: async () => makeContracts("18JUN2026", 75),
        pairedExecutionService: pairedSvc,
        publishStrategyDataChanged: harness.publish,
      });
      const cfg = makeConfig();
      await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env });

      // 13. Simulated PE failure preserves OBSERVING state
      harness.setFaults({ failOnOrderCreateCall: 2 });
      snapshot = { timestampMs: istMs("2026-06-18", "09:25:00"), cePrice: 110, pePrice: 110 }; // big 60pt gap
      const failed = await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env });
      assert.equal(failed.action, "EXECUTION_FAILED");
      assert.equal(failed.state.entries.length, 0);
      assert.equal(failed.state.observationReference, 280);

      // 17. Retry on same 60pt gap executes ONLY 1 entry (1 lot)
      harness.setFaults({ failOnOrderCreateCall: undefined });
      const bought = await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env });
      assert.equal(bought.action, "BOUGHT_PAIR");
      assert.equal(bought.buyResult?.lotsPerLeg, 1);
      assert.equal(bought.state.entries.length, 1);
      assert.equal(bought.state.observationReference, 220);

      // 18. Duplicate execution response from pairedExecutionService does not duplicate entry history
      const dup = await pairedSvc.executePairedBuy({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: "strat_1:2026-06-18:BUY:1",
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 110,
        pePrice: 110,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      });
      assert.equal(dup.idempotentReplay, true);
      assert.equal(harness.getStrategy().state.entries.length, 1);
      assert.equal(harness.getOrders().length, 2);
    });

    it("19, 21-24. Single-entry target, EOD priority, failed exit, missing exit prices, and no-entry EOD completion", async () => {
      // No-entry EOD completion (24)
      const hNoEntry = createMockDb([makeStraddleRow()]);
      let snap1: StraddleMarketSnapshot = {
        timestampMs: istMs("2026-06-18", "09:20:00"),
        underlyingPrice: 24050,
        cePrice: 140,
        pePrice: 140,
      };
      const env1 = new PaperStraddleExecutionEnvironment({
        db: hNoEntry.db,
        userId: "user_1",
        strategyId: "strat_1",
        getMarketSnapshot: async () => snap1,
        getOptionContracts: async () => makeContracts(),
        publishStrategyDataChanged: hNoEntry.publish,
      });
      const cfg = makeConfig();
      await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env: env1 });
      snap1 = { timestampMs: istMs("2026-06-18", "15:15:00"), cePrice: 100, pePrice: 100 }; // drop at EOD -> COMPLETE_DAY, no buy!
      const noEntryRes = await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env: env1 });
      assert.equal(noEntryRes.action, "COMPLETED_NO_ENTRY");
      assert.equal(noEntryRes.state.phase, "COMPLETED");
      assert.equal(hNoEntry.getStrategy().status, "STOPPED");
      assert.equal(hNoEntry.getOrders().length, 0);

      // Single-entry + missing exit prices + failed exit + EOD exit (19, 21, 22, 23)
      const hOpen = createMockDb([makeStraddleRow()]);
      let snap2: StraddleMarketSnapshot = {
        timestampMs: istMs("2026-06-18", "09:20:00"),
        underlyingPrice: 24050,
        cePrice: 140,
        pePrice: 140,
      };
      const env2 = new PaperStraddleExecutionEnvironment({
        db: hOpen.db,
        userId: "user_1",
        strategyId: "strat_1",
        getMarketSnapshot: async () => snap2,
        getOptionContracts: async () => makeContracts(),
        publishStrategyDataChanged: hOpen.publish,
      });
      await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env: env2 });
      snap2 = { timestampMs: istMs("2026-06-18", "09:25:00"), cePrice: 130, pePrice: 130 };
      await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env: env2 });

      // 23. Missing exit prices at square-off -> WAIT, never fabricate fill
      snap2 = { timestampMs: istMs("2026-06-18", "15:15:00"), cePrice: 120, pePrice: null };
      const missingPrices = await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env: env2 });
      assert.equal(missingPrices.action, "WAIT");
      assert.equal(hOpen.getStrategy().state.phase, "POSITION_OPEN");

      // 22. Failed exit preserves open positions
      hOpen.setFaults({ failOnOrderCreateCall: 2 });
      snap2 = { timestampMs: istMs("2026-06-18", "15:15:05"), cePrice: 120, pePrice: 120 };
      const failedExit = await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env: env2 });
      assert.equal(failedExit.action, "EXECUTION_FAILED");
      assert.equal(hOpen.getPositions().every((p) => p.status === "OPEN"), true);

      // 21. EOD exit succeeds on retry
      hOpen.setFaults({ failOnOrderCreateCall: undefined });
      const eodExit = await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env: env2 });
      assert.equal(eodExit.action, "EXITED_PAIR");
      assert.equal(eodExit.exitResult?.exitReason, "EOD_SQUARE_OFF");
    });
  });

  describe("State, Concurrency & Determinism (26-30)", () => {
    it("26-27. Concurrent initialization preserves one contract pair; stale state cannot overwrite committed state", async () => {
      const harness = createMockDb([makeStraddleRow()], { delayLockMs: 20 });
      const envA = new PaperStraddleExecutionEnvironment({
        db: harness.db,
        userId: "user_1",
        strategyId: "strat_1",
        getMarketSnapshot: async () => ({
          timestampMs: istMs("2026-06-18", "09:20:00"),
          underlyingPrice: 24045, // 24050
          cePrice: 140,
          pePrice: 140,
        }),
        getOptionContracts: async () => makeContracts(),
        publishStrategyDataChanged: harness.publish,
      });
      const envB = new PaperStraddleExecutionEnvironment({
        db: harness.db,
        userId: "user_1",
        strategyId: "strat_1",
        getMarketSnapshot: async () => ({
          timestampMs: istMs("2026-06-18", "09:20:01"),
          underlyingPrice: 24095, // 24100 (different strike!)
          cePrice: 150,
          pePrice: 150,
        }),
        getOptionContracts: async () => makeContracts(),
        publishStrategyDataChanged: harness.publish,
      });

      const cfg = makeConfig();
      const [resA, resB] = await Promise.all([
        handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env: envA }),
        handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env: envB }),
      ]);

      // Both converge on the FIRST committed contract pair (24050, combined 280)
      assert.equal(resA.state.lockedStrike, resB.state.lockedStrike);
      assert.equal(harness.getStrategy().state.lockedStrike, 24050);
      assert.equal(harness.getStrategy().state.initialCombinedPremium, 280);
    });

    it("28-29. Previous-day unresolved positions return RECOVERY_REQUIRED; older events cannot reopen completed cycle", async () => {
      const harness = createMockDb([makeStraddleRow()]);
      let snap: StraddleMarketSnapshot = {
        timestampMs: istMs("2026-06-18", "09:20:00"),
        underlyingPrice: 24050,
        cePrice: 140,
        pePrice: 140,
      };
      const env = new PaperStraddleExecutionEnvironment({
        db: harness.db,
        userId: "user_1",
        strategyId: "strat_1",
        getMarketSnapshot: async () => snap,
        getOptionContracts: async () => makeContracts(),
        publishStrategyDataChanged: harness.publish,
      });
      const cfg = makeConfig();
      await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env });
      snap = { timestampMs: istMs("2026-06-18", "09:25:00"), cePrice: 130, pePrice: 130 };
      await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env });

      // Next day tick with unresolved positions -> RECOVERY_REQUIRED
      snap = { timestampMs: istMs("2026-06-19", "09:25:00"), cePrice: 100, pePrice: 100 };
      const recovery = await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env });
      assert.equal(recovery.action, "RECOVERY_REQUIRED");
      assert.equal(harness.getOrders().length, 2); // No new orders

      // Complete on 2026-06-18 via target, then replay an older 09:20 event -> stays COMPLETED
      snap = { timestampMs: istMs("2026-06-18", "10:30:00"), cePrice: 155, pePrice: 155 };
      await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env });
      assert.equal(harness.getStrategy().state.phase, "COMPLETED");

      snap = { timestampMs: istMs("2026-06-18", "09:20:00"), underlyingPrice: 24050, cePrice: 140, pePrice: 140 };
      const stale = await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env });
      assert.equal(stale.action, "WAIT");
      assert.equal(harness.getStrategy().state.phase, "COMPLETED");
    });

    it("30. Identical supplied event sequences produce identical decisions and final state", async () => {
      const cfg = makeConfig();
      const events: StraddleMarketSnapshot[] = [
        { timestampMs: istMs("2026-06-18", "09:19:00"), underlyingPrice: 24045 },
        { timestampMs: istMs("2026-06-18", "09:20:00"), underlyingPrice: 24045, cePrice: 140, pePrice: 140 },
        { timestampMs: istMs("2026-06-18", "09:25:00"), cePrice: 130, pePrice: 130 },
        { timestampMs: istMs("2026-06-18", "10:15:00"), cePrice: 155, pePrice: 155 },
      ];

      async function runOnce() {
        const harness = createMockDb([makeStraddleRow()]);
        let current = events[0]!;
        const env = new PaperStraddleExecutionEnvironment({
          db: harness.db,
          userId: "user_1",
          strategyId: "strat_1",
          getMarketSnapshot: async () => current,
          getOptionContracts: async () => makeContracts(),
          publishStrategyDataChanged: harness.publish,
        });
        const actions: string[] = [];
        for (const ev of events) {
          current = ev;
          const r = await handler.processEvent({ userId: "user_1", strategyId: "strat_1", config: cfg, env });
          actions.push(r.action);
        }
        return { actions, phase: harness.getStrategy().state.phase, exitReason: harness.getStrategy().state.exitReason };
      }

      assert.deepEqual(await runOnce(), await runOnce());
    });
  });

  describe("Manual Operation Protections (31-35)", () => {
    it("31-34. Blocks generic single-leg exit, manual orders, reset with open positions, stopAndExit, and active-cycle edit for STRADDLE_AVERAGING", async () => {
      const straddle = makeStraddleRow({
        status: "STOPPED",
        state: applyInitializationConfirmed(createInitialStraddleState("2026-06-18"), {
          tradingDate: "2026-06-18",
          contracts: selectAtmStraddleContracts(24050, "18JUN2026", makeContracts()),
          cePrice: 140,
          pePrice: 140,
          timestampMs: istMs("2026-06-18", "09:20:00"),
        }),
      });
      const harness = createMockDb([straddle]);
      harness.addPosition({
        id: "pos_ce",
        userId: "user_1",
        strategyId: "strat_1",
        brokerAccountId: "broker_1",
        instrumentType: "OPTION",
        token: "CE_24050",
        symbol: "NIFTY18JUN2624050CE",
        exchangeType: 2,
        exchange: "NFO",
        side: "LONG",
        quantity: 75,
        avgPrice: 130,
        status: "OPEN",
        realizedPnl: 0,
        closedAt: null,
      });

      const paperService = new PaperTradingService(harness.db);
      const strategyService = new StrategyService({ db: harness.db } as any, harness.db);

      // 31. Generic single-leg exit rejected
      await assert.rejects(
        () => paperService.exitPosition("user_1", "pos_ce", { price: 150 }),
        /Cannot independently exit a single leg of a STRADDLE_AVERAGING/,
      );
      await assert.rejects(
        () => paperService.exitPositionByStrategy("user_1", "strat_1", 150),
        /Generic single-position exit is not allowed/,
      );

      // 32. Generic manual order creation rejected
      await assert.rejects(
        () =>
          paperService.createOrder("user_1", {
            strategyId: "strat_1",
            brokerAccountId: "broker_1",
            instrumentType: "OPTION",
            token: "CE_24050",
            symbol: "NIFTY18JUN2624050CE",
            exchangeType: 2,
            exchange: "NFO",
            side: "BUY",
            quantity: 75,
            price: 130,
          }),
        /Manual single-leg paper orders are not allowed/,
      );

      // 33. Reset & stopAndExit blocked while open positions exist
      await assert.rejects(
        () => strategyService.reset("user_1", "strat_1"),
        /Cannot reset STRADDLE_AVERAGING strategy while open positions exist/,
      );
      await assert.rejects(
        () => strategyService.stopAndExit("user_1", "strat_1"),
        /STRADDLE_AVERAGING live paper execution is disabled/,
      );

      // 34. Editing blocked during active trading cycle (OBSERVING) even with 0 open positions
      const hObserving = createMockDb([straddle]); // 0 open positions, phase = OBSERVING
      const stratSvc2 = new StrategyService({ db: hObserving.db } as any, hObserving.db);
      await assert.rejects(
        () => stratSvc2.update("user_1", "strat_1", { name: "Renamed" }),
        /Cannot edit STRADDLE_AVERAGING strategy during active trading cycle/,
      );
    });

    it("35. Existing PRICE_BREAKOUT manual operations retain previous behavior", async () => {
      const breakoutRow: MockStrategyRow = {
        id: "strat_pb",
        userId: "user_1",
        brokerAccountId: "broker_1",
        name: "Breakout",
        symbol: "NIFTY",
        strategyType: "PRICE_BREAKOUT",
        instrumentType: "OPTION",
        mode: "PAPER",
        status: "STOPPED",
        rules: {
          type: "UNDERLYING_CROSS_ABOVE",
          underlyingToken: "99926000",
          underlyingExchangeType: 1,
          triggerPrice: 24000,
        },
        trade: {
          instrumentType: "OPTION",
          token: "CE_24050",
          symbol: "NIFTY18JUN2624050CE",
          exchangeType: 2,
          exchange: "NFO",
          side: "BUY",
          quantity: 75,
        },
        risk: {},
        state: {},
        lastTriggeredAt: null,
      };
      const harness = createMockDb([breakoutRow]);
      const paperService = new PaperTradingService(harness.db);

      const created = await paperService.createOrder("user_1", {
        strategyId: "strat_pb",
        brokerAccountId: "broker_1",
        instrumentType: "OPTION",
        token: "CE_24050",
        symbol: "NIFTY18JUN2624050CE",
        exchangeType: 2,
        exchange: "NFO",
        side: "BUY",
        quantity: 75,
        price: 130,
      });
      assert.equal(created.position.status, "OPEN");

      const exited = await paperService.exitPosition("user_1", created.position.id, {
        price: 150,
      });
      assert.equal(exited.position.status, "CLOSED");
      assert.equal(exited.realizedPnl, 1500);
    });
  });
});
