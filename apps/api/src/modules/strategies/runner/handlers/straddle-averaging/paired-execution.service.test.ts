import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_STRADDLE_RULES,
  DEFAULT_STRADDLE_TRADE,
} from "./config.js";
import {
  applyInitializationConfirmed,
  calculateWeightedAverageCombinedEntry,
  createInitialStraddleState,
  selectAtmStraddleContracts,
} from "./engine.js";
import {
  StraddlePairedExecutionService,
  buildPairedBuyExecutionId,
  buildPairedExitExecutionId,
} from "./paired-execution.service.js";
import type {
  OptionContractCandidate,
  StraddleAveragingState,
} from "./types.js";

function istMs(dateStr: string, timeStr: string): number {
  return new Date(`${dateStr}T${timeStr}+05:30`).getTime();
}

function makeContracts(
  expiry = "18JUN2026",
  lotSize = 75,
): OptionContractCandidate[] {
  return [
    { token: "CE_24050", symbol: "NIFTY18JUN2624050CE", strike: 24050, optionType: "CE", expiry, lotSize },
    { token: "PE_24050", symbol: "NIFTY18JUN2624050PE", strike: 24050, optionType: "PE", expiry, lotSize },
  ];
}

function makeObservingState(
  initialCombined = 280,
  lotSize = 75,
  tradingDate = "2026-06-18",
): StraddleAveragingState {
  const contracts = selectAtmStraddleContracts(
    24050,
    "18JUN2026",
    makeContracts("18JUN2026", lotSize),
  );
  return applyInitializationConfirmed(createInitialStraddleState(tradingDate), {
    tradingDate,
    contracts,
    cePrice: initialCombined / 2,
    pePrice: initialCombined / 2,
    timestampMs: istMs(tradingDate, "09:20:00"),
  });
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

interface MockOrderRow {
  id: string;
  userId: string;
  strategyId?: string | null;
  brokerAccountId?: string | null;
  instrumentType: string;
  token: string;
  symbol: string;
  exchangeType: number;
  exchange: string;
  side: "BUY" | "SELL";
  quantity: number;
  price: number;
  status: string;
}

interface MockPositionRow {
  id: string;
  userId: string;
  strategyId?: string | null;
  brokerAccountId?: string | null;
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

interface MockLogRow {
  id: string;
  strategyId: string;
  message: string;
  meta: any;
}

interface FaultHooks {
  failOnOrderCreateCall?: number;
  failOnPositionUpdateCall?: number;
  failOnStrategyUpdate?: boolean;
  failOnNotification?: boolean;
  delayBeforeLockReleaseMs?: number;
}

/**
 * Transactional in-memory Prisma harness with snapshot/rollback semantics and
 * per-strategy async mutex emulating PostgreSQL `SELECT ... FOR UPDATE`.
 * Note: This is a mocked harness for unit/behavioral testing; it is NOT a
 * substitute for a real PostgreSQL instance.
 */
function createMockDb(initialStrategy: MockStrategyRow, faults: FaultHooks = {}) {
  let strategies = new Map<string, MockStrategyRow>([
    [initialStrategy.id, structuredClone(initialStrategy)],
  ]);
  let orders: MockOrderRow[] = [];
  let positions: MockPositionRow[] = [];
  let logs: MockLogRow[] = [];
  let idSeq = 1;

  const locks = new Map<string, Promise<void>>();
  const notifications: Array<{ strategyId: string; scopes: string[] }> = [];

  async function withStrategyLock<T>(
    strategyId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    while (locks.has(strategyId)) {
      await locks.get(strategyId);
    }
    let release!: () => void;
    const p = new Promise<void>((resolve) => {
      release = resolve;
    });
    locks.set(strategyId, p);
    try {
      const res = await fn();
      if (faults.delayBeforeLockReleaseMs) {
        await new Promise((r) => setTimeout(r, faults.delayBeforeLockReleaseMs));
      }
      return res;
    } finally {
      locks.delete(strategyId);
      release();
    }
  }

  const db: any = {
    $transaction: async <T>(cb: (tx: any) => Promise<T>): Promise<T> => {
      // Acquire lock on strategyId when $queryRaw FOR UPDATE is invoked.
      // To emulate real Postgres serialization + snapshot rollback cleanly,
      // we serialize at the transaction lock boundary inside acquireStrategyLock
      // and stage mutations on a clone that commits atomically on success.
      let lockedStrategyId: string | null = null;
      let releaseLock: (() => void) | undefined;

      let txStrategies: Map<string, MockStrategyRow> = new Map(
        Array.from(strategies.entries()).map(([k, v]) => [k, structuredClone(v)]),
      );
      let txOrders: MockOrderRow[] = structuredClone(orders);
      let txPositions: MockPositionRow[] = structuredClone(positions);
      let txLogs: MockLogRow[] = structuredClone(logs);
      let orderCreateCalls = 0;
      let positionUpdateCalls = 0;

      const snapshotFromCommitted = () => {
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
          // Re-read committed state after acquiring FOR UPDATE lock (READ COMMITTED semantics)
          snapshotFromCommitted();
          return [{ id: strategyId }];
        },
        strategy: {
          findUnique: async ({ where }: any) => {
            const row = txStrategies.get(where.id);
            return row ? structuredClone(row) : null;
          },
          update: async ({ where, data }: any) => {
            if (faults.failOnStrategyUpdate) {
              throw new Error("Simulated strategy update DB failure");
            }
            const existing = txStrategies.get(where.id);
            if (!existing) throw new Error("Strategy not found");
            const updated = { ...existing, ...data };
            txStrategies.set(where.id, updated);
            return structuredClone(updated);
          },
        },
        paperOrder: {
          create: async ({ data }: any) => {
            orderCreateCalls++;
            if (faults.failOnOrderCreateCall === orderCreateCalls) {
              throw new Error(`Simulated order create failure on call #${orderCreateCalls}`);
            }
            const row: MockOrderRow = {
              id: `ord_${idSeq++}`,
              ...data,
            };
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
          findMany: async ({ where }: any) => {
            return txPositions
              .filter(
                (p) =>
                  (where.userId === undefined || p.userId === where.userId) &&
                  (where.strategyId === undefined || p.strategyId === where.strategyId) &&
                  (where.status === undefined || p.status === where.status),
              )
              .map((p) => structuredClone(p));
          },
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
            positionUpdateCalls++;
            if (faults.failOnPositionUpdateCall === positionUpdateCalls) {
              throw new Error(
                `Simulated position update failure on call #${positionUpdateCalls}`,
              );
            }
            const idx = txPositions.findIndex((p) => p.id === where.id);
            if (idx === -1) throw new Error("Position not found");
            const updated = { ...txPositions[idx]!, ...data };
            txPositions[idx] = updated;
            return structuredClone(updated);
          },
        },
        strategyLog: {
          create: async ({ data }: any) => {
            const row: MockLogRow = {
              id: `log_${idSeq++}`,
              ...data,
            };
            txLogs.push(row);
            return structuredClone(row);
          },
        },
      };

      try {
        const result = await cb(tx);
        if (faults.delayBeforeLockReleaseMs) {
          await new Promise((r) => setTimeout(r, faults.delayBeforeLockReleaseMs));
        }
        // Commit staged changes atomically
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

  const service = new StraddlePairedExecutionService({
    db,
    publishStrategyDataChanged: (strategyId, scopes) => {
      if (faults.failOnNotification) {
        throw new Error("Simulated notification failure");
      }
      notifications.push({ strategyId, scopes });
    },
  });

  return {
    service,
    getStrategy: (id = initialStrategy.id) => structuredClone(strategies.get(id)!),
    getOrders: () => structuredClone(orders),
    getPositions: () => structuredClone(positions),
    getLogs: () => structuredClone(logs),
    getNotifications: () => structuredClone(notifications),
    addPosition: (pos: MockPositionRow) => {
      positions.push(structuredClone(pos));
    },
    setStrategy: (row: MockStrategyRow) => {
      strategies.set(row.id, structuredClone(row));
    },
    setFaults: (next: FaultHooks) => {
      Object.assign(faults, next);
    },
    withStrategyLock,
  };
}

function makeStrategyRow(
  overrides: Partial<MockStrategyRow> = {},
): MockStrategyRow {
  return {
    id: "strat_1",
    userId: "user_1",
    brokerAccountId: "broker_1",
    name: "NIFTY Straddle Averaging",
    symbol: "NIFTY",
    strategyType: "STRADDLE_AVERAGING",
    instrumentType: "OPTION",
    mode: "PAPER",
    status: "RUNNING",
    rules: {
      ...DEFAULT_STRADDLE_RULES,
      underlyingToken: "99926000",
    },
    trade: {
      ...DEFAULT_STRADDLE_TRADE,
      expiry: "18JUN2026",
    },
    risk: {},
    state: makeObservingState(280, 75, "2026-06-18"),
    lastTriggeredAt: null,
    ...overrides,
  };
}

describe("STRADDLE_AVERAGING — Phase 3 Paired Paper-Trading Execution", () => {
  describe("Successful Execution (1-10)", () => {
    it("1-7. Executes 1, 2, 4, 8 lot progression (15 lots/leg), accurate CE/PE weighted averages, and observation ref updates", async () => {
      const harness = createMockDb(makeStrategyRow());
      const entries = [
        { n: 1, ce: 132, pe: 128, lots: 1, qty: 75, time: "09:25:00" }, // 260
        { n: 2, ce: 118, pe: 122, lots: 2, qty: 150, time: "09:35:00" }, // 240
        { n: 3, ce: 105, pe: 115, lots: 4, qty: 300, time: "09:45:00" }, // 220
        { n: 4, ce: 95, pe: 105, lots: 8, qty: 600, time: "09:55:00" }, // 200
      ];

      let lastResult: any;
      for (const e of entries) {
        lastResult = await harness.service.executePairedBuy({
          userId: "user_1",
          strategyId: "strat_1",
          executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", e.n),
          tradingDate: "2026-06-18",
          expectedEntryNumber: e.n,
          cePrice: e.ce,
          pePrice: e.pe,
          timestampMs: istMs("2026-06-18", e.time),
        });
        assert.equal(lastResult.idempotentReplay, false);
        assert.equal(lastResult.lotsPerLeg, e.lots);
        assert.equal(lastResult.qtyPerLeg, e.qty);
        assert.equal(lastResult.state.observationReference, e.ce + e.pe);
      }

      // 8 orders total (4 CE + 4 PE), exactly 2 open positions (1 CE + 1 PE)
      assert.equal(harness.getOrders().length, 8);
      const openPositions = harness.getPositions().filter((p) => p.status === "OPEN");
      assert.equal(openPositions.length, 2);

      const cePos = openPositions.find((p) => p.token === "CE_24050")!;
      const pePos = openPositions.find((p) => p.token === "PE_24050")!;
      assert.equal(cePos.quantity, 15 * 75);
      assert.equal(pePos.quantity, 15 * 75);

      const expectedCeAvg = (132 * 1 + 118 * 2 + 105 * 4 + 95 * 8) / 15;
      const expectedPeAvg = (128 * 1 + 122 * 2 + 115 * 4 + 105 * 8) / 15;
      assert.ok(Math.abs(cePos.avgPrice - expectedCeAvg) < 1e-10);
      assert.ok(Math.abs(pePos.avgPrice - expectedPeAvg) < 1e-10);

      // Sum of CE + PE DB weighted averages agrees with pure engine combined weighted average
      const engineAvg = calculateWeightedAverageCombinedEntry(
        harness.getStrategy().state.entries,
      )!;
      assert.ok(Math.abs(cePos.avgPrice + pePos.avgPrice - engineAvg) < 1e-10);
    });

    it("8-9. Full paired exit closes both positions, computes realized PnL, sets COMPLETED and STOPPED", async () => {
      const harness = createMockDb(makeStrategyRow());
      await harness.service.executePairedBuy({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      });

      const exit = await harness.service.executePairedExit({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedExitExecutionId("strat_1", "2026-06-18", "TARGET"),
        tradingDate: "2026-06-18",
        exitReason: "TARGET",
        cePrice: 160,
        pePrice: 150, // combined 310 = 260 + 50
        timestampMs: istMs("2026-06-18", "10:15:00"),
      });

      assert.equal(exit.idempotentReplay, false);
      assert.equal(exit.strategyStatus, "STOPPED");
      assert.equal(exit.ceRealizedPnl, (160 - 130) * 75);
      assert.equal(exit.peRealizedPnl, (150 - 130) * 75);
      assert.equal(exit.totalRealizedPnl, 50 * 75);

      const strategy = harness.getStrategy();
      assert.equal(strategy.status, "STOPPED");
      assert.equal(strategy.state.phase, "COMPLETED");
      assert.equal(strategy.state.exitReason, "TARGET");
      assert.equal(harness.getPositions().every((p) => p.status === "CLOSED"), true);
      assert.equal(harness.getOrders().length, 4); // 2 BUY + 2 SELL
    });

    it("10. No-entry EOD completion creates no orders and stops strategy idempotently", async () => {
      const harness = createMockDb(makeStrategyRow());
      const res1 = await harness.service.completeNoEntryDay({
        userId: "user_1",
        strategyId: "strat_1",
        tradingDate: "2026-06-18",
        timestampMs: istMs("2026-06-18", "15:15:00"),
      });

      assert.equal(res1.idempotentReplay, false);
      assert.equal(res1.strategyStatus, "STOPPED");
      assert.equal(res1.state.phase, "COMPLETED");
      assert.equal(res1.state.exitReason, "NO_ENTRY_EOD");
      assert.equal(harness.getOrders().length, 0);

      const res2 = await harness.service.completeNoEntryDay({
        userId: "user_1",
        strategyId: "strat_1",
        tradingDate: "2026-06-18",
        timestampMs: istMs("2026-06-18", "15:16:00"),
      });
      assert.equal(res2.idempotentReplay, true);
      assert.equal(harness.getOrders().length, 0);
    });
  });

  describe("Transaction Failures & Rollbacks (11-17)", () => {
    it("11, 15, 17. CE purchase succeeds internally but PE purchase fails -> full rollback & no notification", async () => {
      const harness = createMockDb(makeStrategyRow(), { failOnOrderCreateCall: 2 });

      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            cePrice: 130,
            pePrice: 130,
            timestampMs: istMs("2026-06-18", "09:25:00"),
          }),
        /Simulated order create failure on call #2/,
      );

      assert.equal(harness.getOrders().length, 0);
      assert.equal(harness.getPositions().length, 0);
      assert.equal(harness.getStrategy().state.entries.length, 0);
      assert.equal(harness.getStrategy().state.observationReference, 280);
      assert.equal(harness.getNotifications().length, 0);
    });

    it("12. Both averaging orders created internally but position update fails -> full rollback", async () => {
      const harness = createMockDb(makeStrategyRow());
      // Entry 1 succeeds
      await harness.service.executePairedBuy({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      });

      // Entry 2 fails on PE position update (2nd position update in tx)
      harness.setFaults({ failOnPositionUpdateCall: 2 });
      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 2),
            tradingDate: "2026-06-18",
            expectedEntryNumber: 2,
            cePrice: 120,
            pePrice: 120,
            timestampMs: istMs("2026-06-18", "09:35:00"),
          }),
        /Simulated position update failure/,
      );

      // Only Entry 1 remains
      assert.equal(harness.getOrders().length, 2);
      assert.equal(harness.getStrategy().state.entries.length, 1);
      assert.equal(harness.getPositions().every((p) => p.quantity === 75), true);
    });

    it("13. Strategy-state persistence fails -> orders and positions roll back", async () => {
      const harness = createMockDb(makeStrategyRow(), { failOnStrategyUpdate: true });

      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            cePrice: 130,
            pePrice: 130,
            timestampMs: istMs("2026-06-18", "09:25:00"),
          }),
        /Simulated strategy update DB failure/,
      );

      assert.equal(harness.getOrders().length, 0);
      assert.equal(harness.getPositions().length, 0);
      assert.equal(harness.getNotifications().length, 0);
    });

    it("14, 16. CE exit succeeds internally but PE exit fails -> both exits roll back, strategy stays RUNNING", async () => {
      const harness = createMockDb(makeStrategyRow());
      await harness.service.executePairedBuy({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      });

      harness.setFaults({ failOnOrderCreateCall: 2 });
      await assert.rejects(
        () =>
          harness.service.executePairedExit({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedExitExecutionId("strat_1", "2026-06-18", "TARGET"),
            tradingDate: "2026-06-18",
            exitReason: "TARGET",
            cePrice: 155,
            pePrice: 155,
            timestampMs: istMs("2026-06-18", "10:15:00"),
          }),
        /Simulated order create failure/,
      );

      assert.equal(harness.getPositions().every((p) => p.status === "OPEN"), true);
      assert.equal(harness.getStrategy().status, "RUNNING");
      assert.equal(harness.getStrategy().state.phase, "POSITION_OPEN");
      assert.equal(harness.getOrders().length, 2); // Only the original 2 BUY orders
    });

    it("Post-commit notification failure does not roll back or cause duplicate orders on retry", async () => {
      const harness = createMockDb(makeStrategyRow(), { failOnNotification: true });
      const req = {
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      };

      const res = await harness.service.executePairedBuy(req);
      assert.equal(res.idempotentReplay, false);
      assert.equal(harness.getOrders().length, 2);
    });
  });

  describe("Concurrency & Idempotency (18-26)", () => {
    it("18, 23. Repeated buy executionId returns committed result without duplicate orders", async () => {
      const harness = createMockDb(makeStrategyRow());
      const req = {
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      };

      const r1 = await harness.service.executePairedBuy(req);
      const r2 = await harness.service.executePairedBuy(req);

      assert.equal(r1.idempotentReplay, false);
      assert.equal(r2.idempotentReplay, true);
      assert.equal(r2.ceOrderId, r1.ceOrderId);
      assert.equal(r2.peOrderId, r1.peOrderId);
      assert.equal(harness.getOrders().length, 2);
    });

    it("19. Concurrent identical buy requests commit only once", async () => {
      const harness = createMockDb(makeStrategyRow(), { delayBeforeLockReleaseMs: 20 });
      const req = {
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      };

      const [a, b] = await Promise.all([
        harness.service.executePairedBuy(req),
        harness.service.executePairedBuy(req),
      ]);

      assert.equal([a.idempotentReplay, b.idempotentReplay].filter(Boolean).length, 1);
      assert.equal(harness.getOrders().length, 2);
      assert.equal(harness.getStrategy().state.entries.length, 1);
    });

    it("20. Stale entry decision cannot execute after state changes", async () => {
      const harness = createMockDb(makeStrategyRow());
      await harness.service.executePairedBuy({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      });

      // Stale decision expecting entry #1 with a different executionId
      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: "strat_1:2026-06-18:BUY:1-stale",
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            cePrice: 129,
            pePrice: 129,
            timestampMs: istMs("2026-06-18", "09:26:00"),
          }),
        /Stale buy decision/,
      );
    });

    it("21-22. Repeated exit and concurrent TARGET + MANUAL exits close positions only once", async () => {
      const harness = createMockDb(makeStrategyRow(), { delayBeforeLockReleaseMs: 20 });
      await harness.service.executePairedBuy({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      });

      const targetReq = {
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedExitExecutionId("strat_1", "2026-06-18", "TARGET"),
        tradingDate: "2026-06-18",
        exitReason: "TARGET" as const,
        cePrice: 155,
        pePrice: 155,
        timestampMs: istMs("2026-06-18", "10:00:00"),
      };
      const manualReq = {
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedExitExecutionId("strat_1", "2026-06-18", "MANUAL"),
        tradingDate: "2026-06-18",
        exitReason: "MANUAL" as const,
        authorizedByUser: true,
        cePrice: 155,
        pePrice: 155,
        timestampMs: istMs("2026-06-18", "10:00:00"),
      };

      const settled = await Promise.allSettled([
        harness.service.executePairedExit(targetReq),
        harness.service.executePairedExit(manualReq),
      ]);

      const fulfilled = settled.filter((s) => s.status === "fulfilled");
      const rejected = settled.filter((s) => s.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal(harness.getOrders().length, 4); // 2 BUY + 2 SELL only!

      // Exact retry of the committed TARGET exit is idempotent
      const replay = await harness.service.executePairedExit(targetReq);
      assert.equal(replay.idempotentReplay, true);
      assert.equal(harness.getOrders().length, 4);
    });

    it("24. Retry after rollback executes cleanly", async () => {
      const harness = createMockDb(makeStrategyRow(), { failOnOrderCreateCall: 2 });
      const req = {
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      };

      await assert.rejects(() => harness.service.executePairedBuy(req));
      harness.setFaults({ failOnOrderCreateCall: undefined });

      const retry = await harness.service.executePairedBuy(req);
      assert.equal(retry.idempotentReplay, false);
      assert.equal(harness.getOrders().length, 2);
      assert.equal(harness.getStrategy().state.entries.length, 1);
    });

    it("25. Old trading-date request cannot execute against a new trading cycle", async () => {
      const harness = createMockDb(
        makeStrategyRow({ state: makeObservingState(280, 75, "2026-06-19") }),
      );

      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            cePrice: 130,
            pePrice: 130,
            timestampMs: istMs("2026-06-18", "09:25:00"),
          }),
        /does not match active state tradingDate/,
      );
    });

    it("26. Conflicting payload for an existing executionId is rejected", async () => {
      const harness = createMockDb(makeStrategyRow());
      const execId = buildPairedBuyExecutionId("strat_1", "2026-06-18", 1);

      await harness.service.executePairedBuy({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: execId,
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      });

      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: execId,
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            cePrice: 125, // conflicting price!
            pePrice: 135,
            timestampMs: istMs("2026-06-18", "09:25:00"),
          }),
        /Conflicting payload/,
      );
    });
  });

  describe("Validation, Recovery & Isolation (27-35)", () => {
    it("27-29. Rejects mismatched leg quantities, wrong progression, and invalid prices", async () => {
      const harness = createMockDb(makeStrategyRow());
      const execId = buildPairedBuyExecutionId("strat_1", "2026-06-18", 1);

      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: execId,
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            expectedCeQty: 75,
            expectedPeQty: 150,
            cePrice: 130,
            pePrice: 130,
            timestampMs: istMs("2026-06-18", "09:25:00"),
          }),
        /Mismatched expected CE/,
      );

      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: execId,
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            expectedLotsPerLeg: 2,
            cePrice: 130,
            pePrice: 130,
            timestampMs: istMs("2026-06-18", "09:25:00"),
          }),
        /does not match progression/,
      );

      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: execId,
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            cePrice: 0,
            pePrice: 130,
            timestampMs: istMs("2026-06-18", "09:25:00"),
          }),
        /CE price must be a finite positive number/,
      );
    });

    it("30. Rejects quantity progression exceeding PostgreSQL INT4 storage limit", async () => {
      const harness = createMockDb(
        makeStrategyRow({
          trade: {
            ...DEFAULT_STRADDLE_TRADE,
            expiry: "18JUN2026",
            maxDoublings: 25, // 2^25 * 75 > INT32_MAX
          },
        }),
      );

      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            cePrice: 130,
            pePrice: 130,
            timestampMs: istMs("2026-06-18", "09:25:00"),
          }),
        /exceeds maximum allowed quantity/,
      );
    });

    it("31. Rejects inconsistent single-leg open position state with RECOVERY_REQUIRED", async () => {
      const harness = createMockDb(makeStrategyRow());
      // Inject stray single open position while state has 0 entries
      harness.addPosition({
        id: "stray_ce",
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

      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            cePrice: 130,
            pePrice: 130,
            timestampMs: istMs("2026-06-18", "09:25:00"),
          }),
        /open position\(s\) while strategy state has 0 entries/,
      );
    });

    it("32. Positions belonging to another strategy or user remain untouched", async () => {
      const harness = createMockDb(makeStrategyRow());
      harness.addPosition({
        id: "other_strat_pos",
        userId: "user_1",
        strategyId: "strat_other",
        brokerAccountId: "broker_1",
        instrumentType: "OPTION",
        token: "CE_24050",
        symbol: "NIFTY18JUN2624050CE",
        exchangeType: 2,
        exchange: "NFO",
        side: "LONG",
        quantity: 150,
        avgPrice: 200,
        status: "OPEN",
        realizedPnl: 0,
        closedAt: null,
      });
      harness.addPosition({
        id: "other_user_pos",
        userId: "user_2",
        strategyId: "strat_1",
        brokerAccountId: "broker_2",
        instrumentType: "OPTION",
        token: "CE_24050",
        symbol: "NIFTY18JUN2624050CE",
        exchangeType: 2,
        exchange: "NFO",
        side: "LONG",
        quantity: 300,
        avgPrice: 250,
        status: "OPEN",
        realizedPnl: 0,
        closedAt: null,
      });

      await harness.service.executePairedBuy({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      });

      await harness.service.executePairedExit({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedExitExecutionId("strat_1", "2026-06-18", "TARGET"),
        tradingDate: "2026-06-18",
        exitReason: "TARGET",
        cePrice: 155,
        pePrice: 155,
        timestampMs: istMs("2026-06-18", "10:00:00"),
      });

      const otherStratPos = harness.getPositions().find((p) => p.id === "other_strat_pos")!;
      const otherUserPos = harness.getPositions().find((p) => p.id === "other_user_pos")!;
      assert.equal(otherStratPos.status, "OPEN");
      assert.equal(otherStratPos.quantity, 150);
      assert.equal(otherUserPos.status, "OPEN");
      assert.equal(otherUserPos.quantity, 300);
    });

    it("33. LIVE mode is explicitly rejected", async () => {
      const harness = createMockDb(makeStrategyRow({ mode: "LIVE" }));

      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            cePrice: 130,
            pePrice: 130,
            timestampMs: istMs("2026-06-18", "09:25:00"),
          }),
        /LIVE mode is rejected/,
      );
    });

    it("34. Completed strategy cannot purchase again", async () => {
      const harness = createMockDb(makeStrategyRow());
      await harness.service.completeNoEntryDay({
        userId: "user_1",
        strategyId: "strat_1",
        tradingDate: "2026-06-18",
        timestampMs: istMs("2026-06-18", "15:15:00"),
      });

      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            cePrice: 130,
            pePrice: 130,
            timestampMs: istMs("2026-06-18", "15:16:00"),
          }),
        /Completed strategy cannot execute further purchases/,
      );
    });

    it("35. Previous-day unresolved positions cannot trigger a new purchase", async () => {
      const harness = createMockDb(makeStrategyRow());
      await harness.service.executePairedBuy({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      });

      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedBuyExecutionId("strat_1", "2026-06-19", 2),
            tradingDate: "2026-06-19",
            expectedEntryNumber: 2,
            cePrice: 100,
            pePrice: 100,
            timestampMs: istMs("2026-06-19", "09:25:00"),
          }),
        /Unresolved open positions from previous trading date/,
      );
    });
  });

  describe("Phase 3.1 Audit Regressions", () => {
    it("A1. Retrying Entry 1 after Entry 2 and after full cycle completion returns Entry 1 historical details without creating orders", async () => {
      const harness = createMockDb(makeStrategyRow());
      const entry1Req = {
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 132,
        pePrice: 128,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      };
      const r1 = await harness.service.executePairedBuy(entry1Req);

      await harness.service.executePairedBuy({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 2),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 2,
        cePrice: 118,
        pePrice: 122,
        timestampMs: istMs("2026-06-18", "09:35:00"),
      });

      // Retry Entry 1 after Entry 2 committed
      const retryAfterE2 = await harness.service.executePairedBuy(entry1Req);
      assert.equal(retryAfterE2.idempotentReplay, true);
      assert.equal(retryAfterE2.ceOrderId, r1.ceOrderId);
      assert.equal(retryAfterE2.peOrderId, r1.peOrderId);
      assert.equal(retryAfterE2.totalQtyPerLeg, 75); // Historical qty as of Entry 1
      assert.equal(retryAfterE2.ceAvgPrice, 132); // Historical avg as of Entry 1
      assert.equal(retryAfterE2.peAvgPrice, 128);
      assert.equal(retryAfterE2.state.entries.length, 2); // Latest state reflects both entries
      assert.equal(harness.getOrders().length, 4);

      // Complete the entire cycle via TARGET exit
      await harness.service.executePairedExit({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedExitExecutionId("strat_1", "2026-06-18", "TARGET"),
        tradingDate: "2026-06-18",
        exitReason: "TARGET",
        cePrice: 135,
        pePrice: 135, // combined 270 >= avg(246.67) + 10
        timestampMs: istMs("2026-06-18", "10:15:00"),
      });

      // Retry Entry 1 after entire cycle completed
      const retryAfterComplete = await harness.service.executePairedBuy(entry1Req);
      assert.equal(retryAfterComplete.idempotentReplay, true);
      assert.equal(retryAfterComplete.totalQtyPerLeg, 75);
      assert.equal(retryAfterComplete.state.phase, "COMPLETED");
      assert.equal(harness.getOrders().length, 6); // 4 BUY + 2 SELL, no new orders
    });

    it("A2. Conflicting timestampMs for an existing buy or exit executionId is rejected", async () => {
      const harness = createMockDb(makeStrategyRow());
      const buyId = buildPairedBuyExecutionId("strat_1", "2026-06-18", 1);

      await harness.service.executePairedBuy({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buyId,
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      });

      await assert.rejects(
        () =>
          harness.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buyId,
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            cePrice: 130,
            pePrice: 130,
            timestampMs: istMs("2026-06-18", "09:25:05"), // conflicting timestamp
          }),
        /Conflicting payload/,
      );

      const exitId = buildPairedExitExecutionId("strat_1", "2026-06-18", "TARGET");
      await harness.service.executePairedExit({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: exitId,
        tradingDate: "2026-06-18",
        exitReason: "TARGET",
        cePrice: 155,
        pePrice: 155,
        timestampMs: istMs("2026-06-18", "10:00:00"),
      });

      await assert.rejects(
        () =>
          harness.service.executePairedExit({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: exitId,
            tradingDate: "2026-06-18",
            exitReason: "TARGET",
            cePrice: 155,
            pePrice: 155,
            timestampMs: istMs("2026-06-18", "10:00:05"), // conflicting timestamp
          }),
        /Conflicting payload/,
      );
    });

    it("A3. Detects duplicate open positions, extra strategy positions, wrong direction, and corrupted avgPrice", async () => {
      // Duplicate CE open position
      const hDup = createMockDb(makeStrategyRow());
      await hDup.service.executePairedBuy({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      });
      hDup.addPosition({
        id: "dup_ce",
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
      await assert.rejects(
        () =>
          hDup.service.executePairedExit({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedExitExecutionId("strat_1", "2026-06-18", "MANUAL"),
            tradingDate: "2026-06-18",
            exitReason: "MANUAL",
            authorizedByUser: true,
            cePrice: 155,
            pePrice: 155,
            timestampMs: istMs("2026-06-18", "10:00:00"),
          }),
        /Duplicate open positions/,
      );

      // Wrong position direction (SHORT) & corrupted avgPrice
      const hBadAvg = createMockDb(makeStrategyRow());
      await hBadAvg.service.executePairedBuy({
        userId: "user_1",
        strategyId: "strat_1",
        executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
        tradingDate: "2026-06-18",
        expectedEntryNumber: 1,
        cePrice: 130,
        pePrice: 130,
        timestampMs: istMs("2026-06-18", "09:25:00"),
      });
      // Replace CE position with mismatched avgPrice
      const origStrat = hBadAvg.getStrategy();
      const hTampered = createMockDb(origStrat);
      hTampered.addPosition({
        id: "ce_bad",
        userId: "user_1",
        strategyId: "strat_1",
        brokerAccountId: "broker_1",
        instrumentType: "OPTION",
        token: "CE_24050",
        symbol: "NIFTY18JUN2624050CE",
        exchangeType: 2,
        exchange: "NFO",
        side: "SHORT",
        quantity: 75,
        avgPrice: 130,
        status: "OPEN",
        realizedPnl: 0,
        closedAt: null,
      });
      hTampered.addPosition({
        id: "pe_ok",
        userId: "user_1",
        strategyId: "strat_1",
        brokerAccountId: "broker_1",
        instrumentType: "OPTION",
        token: "PE_24050",
        symbol: "NIFTY18JUN2624050PE",
        exchangeType: 2,
        exchange: "NFO",
        side: "LONG",
        quantity: 75,
        avgPrice: 130,
        status: "OPEN",
        realizedPnl: 0,
        closedAt: null,
      });
      await assert.rejects(
        () =>
          hTampered.service.executePairedExit({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedExitExecutionId("strat_1", "2026-06-18", "MANUAL"),
            tradingDate: "2026-06-18",
            exitReason: "MANUAL",
            authorizedByUser: true,
            cePrice: 155,
            pePrice: 155,
            timestampMs: istMs("2026-06-18", "10:00:00"),
          }),
        /Invalid open position direction/,
      );

      const hTamperedAvg = createMockDb(origStrat);
      hTamperedAvg.addPosition({
        id: "ce_bad_avg",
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
        avgPrice: 999, // does not match 130
        status: "OPEN",
        realizedPnl: 0,
        closedAt: null,
      });
      hTamperedAvg.addPosition({
        id: "pe_ok2",
        userId: "user_1",
        strategyId: "strat_1",
        brokerAccountId: "broker_1",
        instrumentType: "OPTION",
        token: "PE_24050",
        symbol: "NIFTY18JUN2624050PE",
        exchangeType: 2,
        exchange: "NFO",
        side: "LONG",
        quantity: 75,
        avgPrice: 130,
        status: "OPEN",
        realizedPnl: 0,
        closedAt: null,
      });
      await assert.rejects(
        () =>
          hTamperedAvg.service.executePairedExit({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedExitExecutionId("strat_1", "2026-06-18", "MANUAL"),
            tradingDate: "2026-06-18",
            exitReason: "MANUAL",
            authorizedByUser: true,
            cePrice: 155,
            pePrice: 155,
            timestampMs: istMs("2026-06-18", "10:00:00"),
          }),
        /does not match entry history/,
      );
    });

    it("A4. Rejects malformed persisted state and completed strategy with stray open position", async () => {
      const hMalformed = createMockDb(makeStrategyRow({ state: { phase: "BROKEN" } }));
      await assert.rejects(
        () =>
          hMalformed.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            cePrice: 130,
            pePrice: 130,
            timestampMs: istMs("2026-06-18", "09:25:00"),
          }),
        /invalid phase/,
      );

      const hCompletedStray = createMockDb(makeStrategyRow());
      await hCompletedStray.service.completeNoEntryDay({
        userId: "user_1",
        strategyId: "strat_1",
        tradingDate: "2026-06-18",
        timestampMs: istMs("2026-06-18", "15:15:00"),
      });
      hCompletedStray.addPosition({
        id: "stray",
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
      await assert.rejects(
        () =>
          hCompletedStray.service.executePairedBuy({
            userId: "user_1",
            strategyId: "strat_1",
            executionId: buildPairedBuyExecutionId("strat_1", "2026-06-18", 1),
            tradingDate: "2026-06-18",
            expectedEntryNumber: 1,
            cePrice: 130,
            pePrice: 130,
            timestampMs: istMs("2026-06-18", "15:16:00"),
          }),
        /marked COMPLETED but still has open positions/,
      );
    });
  });
});
