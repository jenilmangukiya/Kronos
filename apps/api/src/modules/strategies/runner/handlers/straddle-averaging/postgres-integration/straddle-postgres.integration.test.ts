import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";

import { prisma as defaultPrisma } from "@kronos/database";
import type { FastifyInstance } from "fastify";

import { AppError } from "../../../../../../errors/app-error.js";
import { LiveTickStore } from "../../../../../market-data/live/live-tick.store.js";
import type { AngelSubscribeToken } from "../../../../../market-data/live/types.js";
import { PaperTradingService } from "../../../../../paper-trading/service.js";
import { StrategyService } from "../../../../service.js";
import {
  STRADDLE_AVERAGING_STRATEGY_TYPE,
  type OptionContractCandidate,
  type StraddleAveragingConfig,
  type StraddleAveragingState,
} from "../types.js";
import {
  createInitialStraddleState,
  deriveStraddleMetrics,
  getIstTradingDate,
} from "../engine.js";
import {
  StraddlePairedExecutionService,
  buildPairedBuyExecutionId,
  buildPairedExitExecutionId,
} from "../paired-execution.service.js";
import { PaperStraddleExecutionEnvironment } from "../paper-environment.js";
import {
  StraddleLiveCoordinator,
  type MarketDataSubscriptionAdapter,
} from "../live-coordinator.js";
import { strategyRegistry } from "../../../strategy-registry.js";

// ============================================================================
// §2. ISOLATED TEST DATABASE SAFETY GUARD
// ============================================================================

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim();
if (!TEST_DATABASE_URL) {
  throw new Error(
    "SAFETY ABORT: TEST_DATABASE_URL is required for real PostgreSQL integration tests.",
  );
}

const parsedTestUrl = new URL(TEST_DATABASE_URL);
const targetDbName = parsedTestUrl.pathname.replace(/^\//, "");
if (
  targetDbName !== "kronos_test" &&
  !targetDbName.endsWith("_test")
) {
  throw new Error(
    `SAFETY ABORT: Refusing to run destructive PostgreSQL tests against non-test database "${targetDbName}".`,
  );
}

if (process.env.DATABASE_URL && process.env.DATABASE_URL !== TEST_DATABASE_URL) {
  throw new Error(
    "SAFETY ABORT: DATABASE_URL must equal TEST_DATABASE_URL when running PostgreSQL integration tests.",
  );
}

type PrismaLike = typeof defaultPrisma;
const PrismaClientCtor = defaultPrisma.constructor as new (opts: {
  datasources: { db: { url: string } };
}) => PrismaLike;

// Two independent PrismaClient instances (separate connection pools) for real
// concurrent PostgreSQL row-locking and contention verification.
const prismaA: PrismaLike = new PrismaClientCtor({
  datasources: { db: { url: TEST_DATABASE_URL } },
});
const prismaB: PrismaLike = new PrismaClientCtor({
  datasources: { db: { url: TEST_DATABASE_URL } },
});

// STRADDLE_AVERAGING is already registered in strategyRegistry by default.
assert.ok(strategyRegistry.get(STRADDLE_AVERAGING_STRATEGY_TYPE));

// ============================================================================
// HELPERS & FIXTURES
// ============================================================================

const TRADING_DATE = "2026-12-08";
const NEXT_TRADING_DATE = "2026-12-09";
const LOT_SIZE = 75;

const CE_CONTRACT = {
  token: "42745",
  symbol: "NIFTY08DEC2625600CE",
  strike: 25600,
  optionType: "CE" as const,
  expiry: "08DEC2026",
  lotSize: LOT_SIZE,
};

const PE_CONTRACT = {
  token: "42746",
  symbol: "NIFTY08DEC2625600PE",
  strike: 25600,
  optionType: "PE" as const,
  expiry: "08DEC2026",
  lotSize: LOT_SIZE,
};

const OPTION_CANDIDATES: OptionContractCandidate[] = [CE_CONTRACT, PE_CONTRACT];

function istMs(dateStr: string, timeStr: string): number {
  return new Date(`${dateStr}T${timeStr}+05:30`).getTime();
}

function defaultRules() {
  return {
    type: STRADDLE_AVERAGING_STRATEGY_TYPE,
    underlyingToken: "99926000",
    underlyingExchange: "NSE" as const,
    underlyingExchangeType: 1 as const,
    startTime: "09:20" as const,
    squareOffTime: "15:15",
    entryDropPoints: 20,
    singleEntryTarget: 50,
    averagedEntryTarget: 10,
  };
}

function defaultTrade() {
  return {
    instrumentType: "OPTION" as const,
    expiry: "08DEC2026",
    exchange: "NFO" as const,
    exchangeType: 2 as const,
    initialLots: 1,
    quantityMultiplier: 2,
    maxDoublings: 3,
  };
}

function defaultConfig(): StraddleAveragingConfig {
  return {
    name: "PG Integration Straddle",
    symbol: "NIFTY",
    instrumentType: "OPTION",
    rules: defaultRules(),
    trade: defaultTrade(),
    risk: {},
  };
}

function makeObservingState(
  overrides: Partial<StraddleAveragingState> = {},
): StraddleAveragingState {
  return {
    ...createInitialStraddleState(TRADING_DATE),
    tradingDate: TRADING_DATE,
    phase: "OBSERVING",
    lockedStrike: 25600,
    selectedExpiry: "08DEC2026",
    ceContract: { token: CE_CONTRACT.token, symbol: CE_CONTRACT.symbol, optionType: "CE" },
    peContract: { token: PE_CONTRACT.token, symbol: PE_CONTRACT.symbol, optionType: "PE" },
    lotSize: LOT_SIZE,
    initialCombinedPremium: 280,
    observationReference: 280,
    entries: [],
    cePositionId: null,
    pePositionId: null,
    exitExecutionId: null,
    exitReason: null,
    exitSummary: null,
    completedAtMs: null,
    lateStartWarning: null,
    ...overrides,
  };
}

interface TestFixture {
  userId: string;
  brokerAccountId: string;
  strategyId: string;
}

let fixtureCounter = 0;

async function createFixture(
  db: PrismaLike,
  opts: {
    status?: "RUNNING" | "STOPPED";
    state?: StraddleAveragingState | Record<string, unknown>;
    name?: string;
    strategyType?: string;
  } = {},
): Promise<TestFixture> {
  fixtureCounter += 1;
  const suffix = `${Date.now()}_${fixtureCounter}_${Math.random().toString(36).slice(2, 7)}`;

  const user = await db.user.create({
    data: {
      email: `pg_test_${suffix}@kronos.local`,
      password: "not-a-real-password-hash",
      name: `PG Test User ${fixtureCounter}`,
    },
  });

  const broker = await db.brokerAccount.create({
    data: {
      userId: user.id,
      broker: "ANGEL_ONE",
      clientId: `PGCLIENT_${suffix}`,
    },
  });

  const strategy = await db.strategy.create({
    data: {
      userId: user.id,
      brokerAccountId: broker.id,
      name: opts.name ?? `PG Straddle ${fixtureCounter}`,
      symbol: "NIFTY",
      strategyType: opts.strategyType ?? STRADDLE_AVERAGING_STRATEGY_TYPE,
      instrumentType: "OPTION",
      mode: "PAPER",
      status: opts.status ?? "RUNNING",
      rules: defaultRules() as any,
      trade: defaultTrade() as any,
      risk: {} as any,
      state: (opts.state ?? makeObservingState()) as any,
    },
  });

  return {
    userId: user.id,
    brokerAccountId: broker.id,
    strategyId: strategy.id,
  };
}

async function cleanupFixture(db: PrismaLike, fx: TestFixture): Promise<void> {
  await db.paperOrder.deleteMany({ where: { userId: fx.userId } });
  await db.paperPosition.deleteMany({ where: { userId: fx.userId } });
  await db.strategyLog.deleteMany({ where: { strategyId: fx.strategyId } });
  await db.strategy.deleteMany({ where: { userId: fx.userId } });
  await db.brokerAccount.deleteMany({ where: { userId: fx.userId } });
  await db.user.deleteMany({ where: { id: fx.userId } });
}

interface DbSnapshot {
  status: string;
  state: unknown;
  orders: Array<{
    id: string;
    token: string;
    side: string;
    quantity: number;
    price: number;
    status: string;
  }>;
  positions: Array<{
    id: string;
    token: string;
    side: string;
    quantity: number;
    avgPrice: number;
    status: string;
    realizedPnl: number;
  }>;
  logCount: number;
}

async function captureSnapshot(
  db: PrismaLike,
  strategyId: string,
): Promise<DbSnapshot> {
  const [strategy, orders, positions, logCount] = await Promise.all([
    db.strategy.findUnique({ where: { id: strategyId } }),
    db.paperOrder.findMany({
      where: { strategyId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    db.paperPosition.findMany({
      where: { strategyId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    db.strategyLog.count({ where: { strategyId } }),
  ]);

  return {
    status: strategy?.status ?? "MISSING",
    state: strategy?.state ?? null,
    orders: orders.map((o) => ({
      id: o.id,
      token: o.token,
      side: o.side,
      quantity: o.quantity,
      price: o.price,
      status: o.status,
    })),
    positions: positions.map((p) => ({
      id: p.id,
      token: p.token,
      side: p.side,
      quantity: p.quantity,
      avgPrice: p.avgPrice,
      status: p.status,
      realizedPnl: p.realizedPnl,
    })),
    logCount,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withControlledEnvAndTime<T>(
  opts: { livePaperEnabled?: boolean; nowMs?: number },
  fn: () => Promise<T>,
): Promise<T> {
  const prevEnv = process.env.STRADDLE_AVERAGING_LIVE_PAPER_ENABLED;
  const origNow = Date.now;
  try {
    if (opts.livePaperEnabled !== undefined) {
      if (opts.livePaperEnabled) {
        process.env.STRADDLE_AVERAGING_LIVE_PAPER_ENABLED = "true";
      } else {
        delete process.env.STRADDLE_AVERAGING_LIVE_PAPER_ENABLED;
      }
    }
    if (opts.nowMs !== undefined) {
      const fixed = opts.nowMs;
      Date.now = () => fixed;
    }
    return await fn();
  } finally {
    Date.now = origNow;
    if (prevEnv === undefined) {
      delete process.env.STRADDLE_AVERAGING_LIVE_PAPER_ENABLED;
    } else {
      process.env.STRADDLE_AVERAGING_LIVE_PAPER_ENABLED = prevEnv;
    }
  }
}

function makeFakeApp(db: PrismaLike): FastifyInstance {
  return {
    db,
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
  } as unknown as FastifyInstance;
}

/**
 * Wraps a REAL PrismaClient so a single controlled error is thrown at a
 * specific stage INSIDE the real PostgreSQL $transaction callback, proving
 * PostgreSQL rolls back all prior SQL writes in that transaction.
 * Zero production code changes are required.
 */
function createFailureInjectingPrisma(
  baseDb: PrismaLike,
  stage:
    | "AFTER_CE_BUY_ORDER"
    | "AFTER_CE_POSITION"
    | "DURING_PE_BUY"
    | "BEFORE_STATE_PERSIST"
    | "DURING_LOG_PERSIST"
    | "AFTER_CE_SELL_BEFORE_PE_SELL"
    | "BEFORE_COMPLETION_STATE_PERSIST",
): PrismaLike {
  return new Proxy(baseDb, {
    get(target, prop, receiver) {
      if (prop !== "$transaction") {
        return Reflect.get(target, prop, receiver);
      }
      return async (cb: (tx: any) => Promise<any>, options?: any) => {
        return target.$transaction(async (realTx: any) => {
          let orderCreateCount = 0;
          let positionWriteCount = 0;

          const proxiedTx = new Proxy(realTx, {
            get(txTarget, txProp, txReceiver) {
              if (txProp === "paperOrder") {
                return new Proxy(txTarget.paperOrder, {
                  get(mTarget, mProp, mReceiver) {
                    if (mProp !== "create") {
                      return Reflect.get(mTarget, mProp, mReceiver);
                    }
                    return async (args: any) => {
                      orderCreateCount += 1;
                      if (
                        stage === "DURING_PE_BUY" &&
                        orderCreateCount === 2
                      ) {
                        throw new Error("INJECTED_FAILURE_DURING_PE_BUY");
                      }
                      if (
                        stage === "AFTER_CE_SELL_BEFORE_PE_SELL" &&
                        orderCreateCount === 2
                      ) {
                        throw new Error(
                          "INJECTED_FAILURE_AFTER_CE_SELL_BEFORE_PE_SELL",
                        );
                      }
                      const created = await mTarget.create(args);
                      if (
                        stage === "AFTER_CE_BUY_ORDER" &&
                        orderCreateCount === 1
                      ) {
                        throw new Error("INJECTED_FAILURE_AFTER_CE_BUY_ORDER");
                      }
                      return created;
                    };
                  },
                });
              }

              if (txProp === "paperPosition") {
                return new Proxy(txTarget.paperPosition, {
                  get(mTarget, mProp, mReceiver) {
                    if (mProp !== "create" && mProp !== "update") {
                      return Reflect.get(mTarget, mProp, mReceiver);
                    }
                    return async (args: any) => {
                      positionWriteCount += 1;
                      const written = await mTarget[mProp](args);
                      if (
                        stage === "AFTER_CE_POSITION" &&
                        positionWriteCount === 1
                      ) {
                        throw new Error("INJECTED_FAILURE_AFTER_CE_POSITION");
                      }
                      return written;
                    };
                  },
                });
              }

              if (txProp === "strategy") {
                return new Proxy(txTarget.strategy, {
                  get(mTarget, mProp, mReceiver) {
                    if (mProp !== "update") {
                      return Reflect.get(mTarget, mProp, mReceiver);
                    }
                    return async (args: any) => {
                      if (
                        stage === "BEFORE_STATE_PERSIST" ||
                        stage === "BEFORE_COMPLETION_STATE_PERSIST"
                      ) {
                        throw new Error(`INJECTED_FAILURE_${stage}`);
                      }
                      return mTarget.update(args);
                    };
                  },
                });
              }

              if (txProp === "strategyLog") {
                return new Proxy(txTarget.strategyLog, {
                  get(mTarget, mProp, mReceiver) {
                    if (mProp !== "create") {
                      return Reflect.get(mTarget, mProp, mReceiver);
                    }
                    return async (args: any) => {
                      if (stage === "DURING_LOG_PERSIST") {
                        throw new Error("INJECTED_FAILURE_DURING_LOG_PERSIST");
                      }
                      return mTarget.create(args);
                    };
                  },
                });
              }

              return Reflect.get(txTarget, txProp, txReceiver);
            },
          });

          return cb(proxiedTx);
        }, options);
      };
    },
  });
}

// ============================================================================
// LIFECYCLE HOOKS: VERIFY CONNECTED DB BEFORE ANY TEST RUNS
// ============================================================================

before(async () => {
  const [resA, resB] = await Promise.all([
    prismaA.$queryRaw<Array<{ db: string; ver: string }>>`
      SELECT current_database() AS db, version() AS ver
    `,
    prismaB.$queryRaw<Array<{ db: string }>>`
      SELECT current_database() AS db
    `,
  ]);

  assert.equal(
    resA[0]?.db,
    targetDbName,
    `Expected prismaA connected to ${targetDbName}, got ${resA[0]?.db}`,
  );
  assert.equal(
    resB[0]?.db,
    targetDbName,
    `Expected prismaB connected to ${targetDbName}, got ${resB[0]?.db}`,
  );
  assert.notEqual(
    resA[0]?.db,
    "kronos",
    "SAFETY ABORT: Connected to production/dev database kronos!",
  );
});

after(async () => {
  await Promise.all([
    prismaA.$disconnect(),
    prismaB.$disconnect(),
    defaultPrisma.$disconnect(),
  ]);
});

// ============================================================================
// SUITE 1 (§4, §5, §6): INITIAL BUY, AVERAGING (1→2→4→8), EXITS & COMPLETION
// ============================================================================

describe("§4-§6 Real PostgreSQL Initial Purchase, Averaging & Exits", () => {
  it("§4 + §5 + §6: executes initial buy (1 lot), 3 averaging doublings (2, 4, 8 lots), blocks 5th buy, and completes full TARGET exit at 225 with exact realized P&L 11625", async () => {
    const fx = await createFixture(prismaA);
    const notifications: Array<{ strategyId: string; scopes: string[] }> = [];
    const svc = new StraddlePairedExecutionService({
      db: prismaA,
      publishStrategyDataChanged: (strategyId, scopes) => {
        notifications.push({ strategyId, scopes });
      },
    });

    try {
      // --- §4: Entry #1 (CE 140, PE 120, Combined 260, 1 lot = 75 qty/leg) ---
      const e1Id = buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 1);
      const e1 = await svc.executePairedBuy({
        userId: fx.userId,
        strategyId: fx.strategyId,
        executionId: e1Id,
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
        expectedLotsPerLeg: 1,
        expectedCeQty: 75,
        expectedPeQty: 75,
      });

      assert.equal(e1.idempotentReplay, false);
      assert.equal(e1.entryNumber, 1);
      assert.equal(e1.lotsPerLeg, 1);
      assert.equal(e1.qtyPerLeg, 75);
      assert.equal(e1.combinedPrice, 260);
      assert.equal(e1.totalQtyPerLeg, 75);

      // Verify committed PostgreSQL records directly
      const orders1 = await prismaA.paperOrder.findMany({
        where: { strategyId: fx.strategyId },
        orderBy: { createdAt: "asc" },
      });
      assert.equal(orders1.length, 2);
      assert.ok(orders1.every((o) => o.side === "BUY" && o.status === "FILLED" && o.quantity === 75));
      assert.equal(orders1.find((o) => o.token === CE_CONTRACT.token)?.price, 140);
      assert.equal(orders1.find((o) => o.token === PE_CONTRACT.token)?.price, 120);

      const pos1 = await prismaA.paperPosition.findMany({
        where: { strategyId: fx.strategyId, status: "OPEN" },
      });
      assert.equal(pos1.length, 2);
      const cePos1 = pos1.find((p) => p.token === CE_CONTRACT.token)!;
      const pePos1 = pos1.find((p) => p.token === PE_CONTRACT.token)!;
      assert.equal(cePos1.quantity, 75);
      assert.equal(pePos1.quantity, 75);
      assert.equal(cePos1.avgPrice, 140);
      assert.equal(pePos1.avgPrice, 120);
      assert.equal(cePos1.strategyId, fx.strategyId);
      assert.equal(pePos1.strategyId, fx.strategyId);

      const strat1 = await prismaA.strategy.findUnique({ where: { id: fx.strategyId } });
      const state1 = strat1!.state as unknown as StraddleAveragingState;
      assert.equal(state1.phase, "POSITION_OPEN");
      assert.equal(state1.observationReference, 260);
      assert.equal(state1.entries.length, 1);
      assert.equal(state1.entries[0]!.executionId, e1Id);
      assert.equal(state1.cePositionId, cePos1.id);
      assert.equal(state1.pePositionId, pePos1.id);

      const metrics1 = deriveStraddleMetrics(state1, defaultRules());
      assert.equal(metrics1.exitTarget, 310);

      const logs1 = await prismaA.strategyLog.findMany({
        where: { strategyId: fx.strategyId },
      });
      assert.equal(logs1.length, 1);
      assert.match(logs1[0]!.message, /\[ENTRY #1\]/);

      // --- §5: Entries #2, #3, #4 (2, 4, 8 lots) ---
      const sequence = [
        { num: 2, ce: 130, pe: 110, lots: 2, qty: 150, cumQty: 225, time: "09:35:00" },
        { num: 3, ce: 120, pe: 100, lots: 4, qty: 300, cumQty: 525, time: "09:45:00" },
        { num: 4, ce: 110, pe: 90, lots: 8, qty: 600, cumQty: 1125, time: "09:55:00" },
      ];

      for (const step of sequence) {
        const execId = buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, step.num);
        const res = await svc.executePairedBuy({
          userId: fx.userId,
          strategyId: fx.strategyId,
          executionId: execId,
          tradingDate: TRADING_DATE,
          expectedEntryNumber: step.num,
          cePrice: step.ce,
          pePrice: step.pe,
          timestampMs: istMs(TRADING_DATE, step.time),
          expectedLotsPerLeg: step.lots,
          expectedCeQty: step.qty,
          expectedPeQty: step.qty,
        });
        assert.equal(res.idempotentReplay, false);
        assert.equal(res.totalQtyPerLeg, step.cumQty);

        const [orderCount, openPos, logCount] = await Promise.all([
          prismaA.paperOrder.count({ where: { strategyId: fx.strategyId } }),
          prismaA.paperPosition.findMany({
            where: { strategyId: fx.strategyId, status: "OPEN" },
          }),
          prismaA.strategyLog.count({ where: { strategyId: fx.strategyId } }),
        ]);
        assert.equal(orderCount, step.num * 2);
        assert.equal(openPos.length, 2);
        assert.equal(openPos[0]!.quantity, step.cumQty);
        assert.equal(openPos[1]!.quantity, step.cumQty);
        assert.equal(logCount, step.num);
      }

      // Independent verification of persisted weighted averages after Entry #4
      const pos4 = await prismaA.paperPosition.findMany({
        where: { strategyId: fx.strategyId, status: "OPEN" },
      });
      const cePos4 = pos4.find((p) => p.token === CE_CONTRACT.token)!;
      const pePos4 = pos4.find((p) => p.token === PE_CONTRACT.token)!;

      const expectedCeAvg = (140 * 75 + 130 * 150 + 120 * 300 + 110 * 600) / 1125; // 1760/15
      const expectedPeAvg = (120 * 75 + 110 * 150 + 100 * 300 + 90 * 600) / 1125;  // 1460/15
      const expectedCombinedAvg = 3220 / 15; // 214.6666666667

      assert.equal(cePos4.quantity, 1125);
      assert.equal(pePos4.quantity, 1125);
      assert.ok(Math.abs(cePos4.avgPrice - expectedCeAvg) < 1e-9);
      assert.ok(Math.abs(pePos4.avgPrice - expectedPeAvg) < 1e-9);
      assert.ok(Math.abs(cePos4.avgPrice + pePos4.avgPrice - expectedCombinedAvg) < 1e-9);

      const strat4 = await prismaA.strategy.findUnique({ where: { id: fx.strategyId } });
      const state4 = strat4!.state as unknown as StraddleAveragingState;
      const metrics4 = deriveStraddleMetrics(state4, defaultRules());
      assert.equal(metrics4.entriesCount, 4);
      assert.equal(metrics4.doublingsUsed, 3);
      assert.equal(metrics4.totalLotsPerLeg, 15);
      assert.equal(metrics4.totalQtyPerLeg, 1125);
      assert.ok(Math.abs(metrics4.weightedAvgCombinedEntry! - 214.6666666667) < 1e-9);
      assert.ok(Math.abs(metrics4.exitTarget! - 224.6666666667) < 1e-9);

      // 5th purchase (exceeding maxDoublings=3) must be rejected
      await assert.rejects(
        () =>
          svc.executePairedBuy({
            userId: fx.userId,
            strategyId: fx.strategyId,
            executionId: buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 5),
            tradingDate: TRADING_DATE,
            expectedEntryNumber: 5,
            cePrice: 95,
            pePrice: 85,
            timestampMs: istMs(TRADING_DATE, "10:05:00"),
          }),
        (err: any) => err instanceof AppError && err.code === "STALE_EXECUTION_REQUEST",
      );

      // --- §6: Full paired TARGET exit at CE 125, PE 100 (Combined 225 >= 224.6666666667) ---
      const exitId = buildPairedExitExecutionId(fx.strategyId, TRADING_DATE, "TARGET");
      const exitRes = await svc.executePairedExit({
        userId: fx.userId,
        strategyId: fx.strategyId,
        executionId: exitId,
        tradingDate: TRADING_DATE,
        exitReason: "TARGET",
        cePrice: 125,
        pePrice: 100,
        timestampMs: istMs(TRADING_DATE, "11:00:00"),
      });

      assert.equal(exitRes.idempotentReplay, false);
      assert.equal(exitRes.exitReason, "TARGET");
      assert.equal(exitRes.qtyPerLeg, 1125);
      assert.equal(exitRes.combinedPrice, 225);
      assert.ok(Math.abs(exitRes.ceRealizedPnl - 8625) < 1e-6);
      assert.ok(Math.abs(exitRes.peRealizedPnl - 3000) < 1e-6);
      assert.ok(Math.abs(exitRes.totalRealizedPnl - 11625) < 1e-6);
      assert.equal(exitRes.strategyStatus, "STOPPED");

      // Verify committed PostgreSQL records after exit
      const [allOrders, openAfter, closedAfter, stratAfter] = await Promise.all([
        prismaA.paperOrder.findMany({ where: { strategyId: fx.strategyId } }),
        prismaA.paperPosition.findMany({ where: { strategyId: fx.strategyId, status: "OPEN" } }),
        prismaA.paperPosition.findMany({ where: { strategyId: fx.strategyId, status: "CLOSED" } }),
        prismaA.strategy.findUnique({ where: { id: fx.strategyId } }),
      ]);

      assert.equal(allOrders.length, 10);
      assert.equal(allOrders.filter((o) => o.side === "BUY").length, 8);
      assert.equal(allOrders.filter((o) => o.side === "SELL").length, 2);
      assert.ok(allOrders.filter((o) => o.side === "SELL").every((o) => o.quantity === 1125));
      assert.equal(openAfter.length, 0);
      assert.equal(closedAfter.length, 2);
      assert.equal(stratAfter!.status, "STOPPED");
      const finalState = stratAfter!.state as unknown as StraddleAveragingState;
      assert.equal(finalState.phase, "COMPLETED");
      assert.equal(finalState.exitReason, "TARGET");
      assert.ok(Math.abs(finalState.exitSummary!.totalRealizedPnl - 11625) < 1e-6);

      // No same-day re-entry allowed
      await assert.rejects(
        () =>
          svc.executePairedBuy({
            userId: fx.userId,
            strategyId: fx.strategyId,
            executionId: buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 5),
            tradingDate: TRADING_DATE,
            expectedEntryNumber: 5,
            cePrice: 90,
            pePrice: 80,
            timestampMs: istMs(TRADING_DATE, "11:10:00"),
          }),
        (err: any) => err instanceof AppError && err.code === "STRATEGY_CYCLE_COMPLETED",
      );

      assert.equal(notifications.length, 5); // 4 buys + 1 exit
    } finally {
      await cleanupFixture(prismaA, fx);
    }
  });

  it("§6 additional: verifies single-entry TARGET exit (+50), EOD exit, MANUAL exit, and NO_ENTRY_EOD completion", async () => {
    const svc = new StraddlePairedExecutionService({
      db: prismaA,
      publishStrategyDataChanged: () => {},
    });

    // 1. Single-entry TARGET exit (260 -> 310, PnL = 50 * 75 = 3750)
    const fx1 = await createFixture(prismaA);
    try {
      await svc.executePairedBuy({
        userId: fx1.userId,
        strategyId: fx1.strategyId,
        executionId: buildPairedBuyExecutionId(fx1.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });
      const exit1 = await svc.executePairedExit({
        userId: fx1.userId,
        strategyId: fx1.strategyId,
        executionId: buildPairedExitExecutionId(fx1.strategyId, TRADING_DATE, "TARGET"),
        tradingDate: TRADING_DATE,
        exitReason: "TARGET",
        cePrice: 165,
        pePrice: 145,
        timestampMs: istMs(TRADING_DATE, "10:15:00"),
      });
      assert.equal(exit1.combinedPrice, 310);
      assert.ok(Math.abs(exit1.totalRealizedPnl - 3750) < 1e-6);
      assert.equal(exit1.strategyStatus, "STOPPED");
    } finally {
      await cleanupFixture(prismaA, fx1);
    }

    // 2. EOD square-off exit (15:15 IST)
    const fx2 = await createFixture(prismaA);
    try {
      await svc.executePairedBuy({
        userId: fx2.userId,
        strategyId: fx2.strategyId,
        executionId: buildPairedBuyExecutionId(fx2.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });
      const exit2 = await svc.executePairedExit({
        userId: fx2.userId,
        strategyId: fx2.strategyId,
        executionId: buildPairedExitExecutionId(fx2.strategyId, TRADING_DATE, "EOD_SQUARE_OFF"),
        tradingDate: TRADING_DATE,
        exitReason: "EOD_SQUARE_OFF",
        cePrice: 135,
        pePrice: 115,
        timestampMs: istMs(TRADING_DATE, "15:15:00"),
      });
      assert.equal(exit2.exitReason, "EOD_SQUARE_OFF");
      assert.ok(Math.abs(exit2.totalRealizedPnl - -750) < 1e-6);
      assert.equal(exit2.strategyStatus, "STOPPED");
    } finally {
      await cleanupFixture(prismaA, fx2);
    }

    // 3. Manual paired exit (unauthorized rejected, authorized succeeds)
    const fx3 = await createFixture(prismaA);
    try {
      await svc.executePairedBuy({
        userId: fx3.userId,
        strategyId: fx3.strategyId,
        executionId: buildPairedBuyExecutionId(fx3.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });
      await assert.rejects(
        () =>
          svc.executePairedExit({
            userId: fx3.userId,
            strategyId: fx3.strategyId,
            executionId: buildPairedExitExecutionId(fx3.strategyId, TRADING_DATE, "MANUAL"),
            tradingDate: TRADING_DATE,
            exitReason: "MANUAL",
            cePrice: 138,
            pePrice: 122,
            timestampMs: istMs(TRADING_DATE, "11:00:00"),
          }),
        (err: any) => err instanceof AppError && err.code === "MANUAL_EXIT_NOT_AUTHORIZED",
      );
      const exit3 = await svc.executePairedExit({
        userId: fx3.userId,
        strategyId: fx3.strategyId,
        executionId: buildPairedExitExecutionId(fx3.strategyId, TRADING_DATE, "MANUAL"),
        tradingDate: TRADING_DATE,
        exitReason: "MANUAL",
        cePrice: 138,
        pePrice: 122,
        timestampMs: istMs(TRADING_DATE, "11:00:00"),
        authorizedByUser: true,
      });
      assert.equal(exit3.exitReason, "MANUAL");
      assert.equal(exit3.totalRealizedPnl, 0);
      assert.equal(exit3.strategyStatus, "STOPPED");
    } finally {
      await cleanupFixture(prismaA, fx3);
    }

    // 4. No-entry EOD completion (0 orders, STOPPED, NO_ENTRY_EOD, idempotent)
    const fx4 = await createFixture(prismaA);
    try {
      const done1 = await svc.completeNoEntryDay({
        userId: fx4.userId,
        strategyId: fx4.strategyId,
        tradingDate: TRADING_DATE,
        timestampMs: istMs(TRADING_DATE, "15:15:00"),
      });
      assert.equal(done1.idempotentReplay, false);
      assert.equal(done1.strategyStatus, "STOPPED");
      assert.equal(done1.state.phase, "COMPLETED");
      assert.equal(done1.state.exitReason, "NO_ENTRY_EOD");

      const done2 = await svc.completeNoEntryDay({
        userId: fx4.userId,
        strategyId: fx4.strategyId,
        tradingDate: TRADING_DATE,
        timestampMs: istMs(TRADING_DATE, "15:15:00"),
      });
      assert.equal(done2.idempotentReplay, true);

      const orderCount = await prismaA.paperOrder.count({
        where: { strategyId: fx4.strategyId },
      });
      assert.equal(orderCount, 0);
    } finally {
      await cleanupFixture(prismaA, fx4);
    }
  });
});

// ============================================================================
// SUITE 2 (§7): ACTUAL POSTGRESQL TRANSACTION ROLLBACK (ALL 7 STAGES)
// ============================================================================

describe("§7 Real PostgreSQL Transaction Rollback Verification", () => {
  const buyStages = [
    "AFTER_CE_BUY_ORDER",
    "AFTER_CE_POSITION",
    "DURING_PE_BUY",
    "BEFORE_STATE_PERSIST",
    "DURING_LOG_PERSIST",
  ] as const;

  for (const stage of buyStages) {
    it(`rolls back completely on BUY failure [${stage}], emits 0 notifications, and succeeds once on retry`, async () => {
      const fx = await createFixture(prismaA);
      const notifications: string[] = [];
      const failingDb = createFailureInjectingPrisma(prismaA, stage);
      const failingSvc = new StraddlePairedExecutionService({
        db: failingDb,
        publishStrategyDataChanged: (id) => notifications.push(id),
      });
      const cleanSvc = new StraddlePairedExecutionService({
        db: prismaA,
        publishStrategyDataChanged: (id) => notifications.push(id),
      });

      try {
        const beforeSnap = await captureSnapshot(prismaA, fx.strategyId);

        const buyInput = {
          userId: fx.userId,
          strategyId: fx.strategyId,
          executionId: buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 1),
          tradingDate: TRADING_DATE,
          expectedEntryNumber: 1,
          cePrice: 140,
          pePrice: 120,
          timestampMs: istMs(TRADING_DATE, "09:25:00"),
        };

        await assert.rejects(
          () => failingSvc.executePairedBuy(buyInput),
          new RegExp(`INJECTED_FAILURE_${stage}`),
        );

        const afterFailSnap = await captureSnapshot(prismaA, fx.strategyId);
        assert.deepEqual(afterFailSnap, beforeSnap);
        assert.equal(afterFailSnap.orders.length, 0);
        assert.equal(afterFailSnap.positions.length, 0);
        assert.equal(afterFailSnap.logCount, 0);
        assert.equal(notifications.length, 0);

        // Retry same valid operation cleanly -> succeeds exactly once
        const retryRes = await cleanSvc.executePairedBuy(buyInput);
        assert.equal(retryRes.idempotentReplay, false);
        assert.equal(retryRes.entryNumber, 1);

        const afterRetrySnap = await captureSnapshot(prismaA, fx.strategyId);
        assert.equal(afterRetrySnap.orders.length, 2);
        assert.equal(afterRetrySnap.positions.length, 2);
        assert.equal(afterRetrySnap.logCount, 1);
        assert.equal(notifications.length, 1);
      } finally {
        await cleanupFixture(prismaA, fx);
      }
    });
  }

  const exitStages = [
    "AFTER_CE_SELL_BEFORE_PE_SELL",
    "BEFORE_COMPLETION_STATE_PERSIST",
  ] as const;

  for (const stage of exitStages) {
    it(`rolls back completely on EXIT failure [${stage}], emits 0 notifications, and succeeds once on retry`, async () => {
      const fx = await createFixture(prismaA);
      const notifications: string[] = [];
      const cleanSvc = new StraddlePairedExecutionService({
        db: prismaA,
        publishStrategyDataChanged: (id) => notifications.push(id),
      });
      const failingSvc = new StraddlePairedExecutionService({
        db: createFailureInjectingPrisma(prismaA, stage),
        publishStrategyDataChanged: (id) => notifications.push(id),
      });

      try {
        await cleanSvc.executePairedBuy({
          userId: fx.userId,
          strategyId: fx.strategyId,
          executionId: buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 1),
          tradingDate: TRADING_DATE,
          expectedEntryNumber: 1,
          cePrice: 140,
          pePrice: 120,
          timestampMs: istMs(TRADING_DATE, "09:25:00"),
        });
        notifications.length = 0;

        const beforeExitSnap = await captureSnapshot(prismaA, fx.strategyId);

        const exitInput = {
          userId: fx.userId,
          strategyId: fx.strategyId,
          executionId: buildPairedExitExecutionId(fx.strategyId, TRADING_DATE, "TARGET"),
          tradingDate: TRADING_DATE,
          exitReason: "TARGET" as const,
          cePrice: 165,
          pePrice: 145,
          timestampMs: istMs(TRADING_DATE, "10:15:00"),
        };

        await assert.rejects(
          () => failingSvc.executePairedExit(exitInput),
          new RegExp(`INJECTED_FAILURE_${stage}`),
        );

        const afterFailSnap = await captureSnapshot(prismaA, fx.strategyId);
        assert.deepEqual(afterFailSnap, beforeExitSnap);
        assert.equal(afterFailSnap.positions.filter((p) => p.status === "OPEN").length, 2);
        assert.equal(afterFailSnap.orders.length, 2);
        assert.equal(notifications.length, 0);

        // Retry cleanly -> succeeds exactly once
        const retryExit = await cleanSvc.executePairedExit(exitInput);
        assert.equal(retryExit.idempotentReplay, false);
        assert.equal(retryExit.strategyStatus, "STOPPED");

        const afterRetrySnap = await captureSnapshot(prismaA, fx.strategyId);
        assert.equal(afterRetrySnap.orders.length, 4);
        assert.equal(afterRetrySnap.positions.filter((p) => p.status === "OPEN").length, 0);
        assert.equal(afterRetrySnap.status, "STOPPED");
        assert.equal(notifications.length, 1);
      } finally {
        await cleanupFixture(prismaA, fx);
      }
    });
  }
});

// ============================================================================
// SUITE 3 (§8): REAL POSTGRESQL ROW LOCKING (SELECT ... FOR UPDATE)
// ============================================================================

describe("§8 Real PostgreSQL SELECT ... FOR UPDATE Row Locking", () => {
  it("blocks conflicting tx B on same strategy while tx A holds FOR UPDATE lock, does NOT block unrelated strategy C, and revalidates tx B against committed state after A commits", async () => {
    const fxA = await createFixture(prismaA, { name: "Locked Strategy A" });
    const fxC = await createFixture(prismaA, { name: "Unrelated Strategy C" });

    const lockAcquired = deferred<void>();
    const allowACommit = deferred<void>();
    const events: string[] = [];

    const svcA = new StraddlePairedExecutionService({
      db: prismaA,
      publishStrategyDataChanged: () => {},
      acquireStrategyLock: async (tx, strategyId) => {
        await tx.$queryRaw`SELECT id FROM "strategies" WHERE id = ${strategyId} FOR UPDATE`;
        events.push("A_LOCK_ACQUIRED");
        lockAcquired.resolve();
        await allowACommit.promise;
        events.push("A_PROCEEDING_TO_COMMIT");
      },
    });

    const svcB = new StraddlePairedExecutionService({
      db: prismaB,
      publishStrategyDataChanged: () => {},
    });

    try {
      // 1. Start Tx A on strategy A (holds PostgreSQL FOR UPDATE row lock)
      const txAPromise = svcA.executePairedBuy({
        userId: fxA.userId,
        strategyId: fxA.strategyId,
        executionId: buildPairedBuyExecutionId(fxA.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });

      await lockAcquired.promise;

      // 2. Start conflicting Tx B on SAME strategy A via independent connection prismaB
      let txBSettled = false;
      const txBPromise = svcB
        .executePairedBuy({
          userId: fxA.userId,
          strategyId: fxA.strategyId,
          executionId: buildPairedBuyExecutionId(fxA.strategyId, TRADING_DATE, 1),
          tradingDate: TRADING_DATE,
          expectedEntryNumber: 1,
          cePrice: 138, // conflicting price for same executionId
          pePrice: 122,
          timestampMs: istMs(TRADING_DATE, "09:25:00"),
        })
        .then(
          (v) => {
            txBSettled = true;
            events.push("B_RESOLVED");
            return { ok: true as const, value: v };
          },
          (e) => {
            txBSettled = true;
            events.push("B_REJECTED");
            return { ok: false as const, error: e };
          },
        );

      // 3. While Tx A still holds the lock on strategy A, execute on UNRELATED strategy C via prismaB
      const txCResult = await svcB.executePairedBuy({
        userId: fxC.userId,
        strategyId: fxC.strategyId,
        executionId: buildPairedBuyExecutionId(fxC.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });
      events.push("C_COMMITTED_WHILE_A_LOCKED");

      assert.equal(txCResult.idempotentReplay, false);
      assert.equal(txBSettled, false, "Tx B must still be blocked on PG row lock while Tx A holds it");

      // 4. Release Tx A to commit
      allowACommit.resolve();
      const resA = await txAPromise;
      const resB = await txBPromise;

      assert.equal(resA.idempotentReplay, false);
      assert.equal(resB.ok, false);
      assert.equal((resB.error as AppError).code, "EXECUTION_ID_CONFLICT");

      // Verify exact ordering: A acquired lock -> C committed -> A committed -> B unblocked & rejected
      assert.deepEqual(events, [
        "A_LOCK_ACQUIRED",
        "C_COMMITTED_WHILE_A_LOCKED",
        "A_PROCEEDING_TO_COMMIT",
        "B_REJECTED",
      ]);

      // Verify DB has only A's Entry #1 (140/120), 2 orders, 2 open positions
      const ordersA = await prismaA.paperOrder.findMany({
        where: { strategyId: fxA.strategyId },
      });
      assert.equal(ordersA.length, 2);
      assert.equal(ordersA.find((o) => o.token === CE_CONTRACT.token)?.price, 140);
    } finally {
      await cleanupFixture(prismaA, fxA);
      await cleanupFixture(prismaA, fxC);
    }
  });
});

// ============================================================================
// SUITE 4 (§9): CONCURRENT DUPLICATE PURCHASES
// ============================================================================

describe("§9 Real PostgreSQL Concurrent Duplicate Purchases", () => {
  it("handles 2 simultaneous identical BUY requests -> 1 commit, 1 idempotent replay, 2 orders total", async () => {
    const fx = await createFixture(prismaA);
    const svcA = new StraddlePairedExecutionService({ db: prismaA, publishStrategyDataChanged: () => {} });
    const svcB = new StraddlePairedExecutionService({ db: prismaB, publishStrategyDataChanged: () => {} });

    try {
      const input = {
        userId: fx.userId,
        strategyId: fx.strategyId,
        executionId: buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      };

      const [r1, r2] = await Promise.all([
        svcA.executePairedBuy(input),
        svcB.executePairedBuy(input),
      ]);

      const fresh = [r1, r2].filter((r) => !r.idempotentReplay);
      const replays = [r1, r2].filter((r) => r.idempotentReplay);
      assert.equal(fresh.length, 1);
      assert.equal(replays.length, 1);
      assert.equal(replays[0]!.ceOrderId, fresh[0]!.ceOrderId);
      assert.equal(replays[0]!.peOrderId, fresh[0]!.peOrderId);

      const snap = await captureSnapshot(prismaA, fx.strategyId);
      assert.equal(snap.orders.length, 2);
      assert.equal(snap.positions.length, 2);
      assert.equal(snap.positions[0]!.quantity, 75);
      assert.equal(snap.positions[1]!.quantity, 75);
      assert.equal(snap.logCount, 1);
    } finally {
      await cleanupFixture(prismaA, fx);
    }
  });

  it("handles 10 simultaneous identical BUY requests -> 1 commit, 9 idempotent replays, 2 orders total, 1 log", async () => {
    const fx = await createFixture(prismaA);
    const svcA = new StraddlePairedExecutionService({ db: prismaA, publishStrategyDataChanged: () => {} });
    const svcB = new StraddlePairedExecutionService({ db: prismaB, publishStrategyDataChanged: () => {} });

    try {
      const input = {
        userId: fx.userId,
        strategyId: fx.strategyId,
        executionId: buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      };

      const results = await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          (idx % 2 === 0 ? svcA : svcB).executePairedBuy(input),
        ),
      );

      const fresh = results.filter((r) => !r.idempotentReplay);
      const replays = results.filter((r) => r.idempotentReplay);
      assert.equal(fresh.length, 1);
      assert.equal(replays.length, 9);
      for (const rep of replays) {
        assert.equal(rep.ceOrderId, fresh[0]!.ceOrderId);
        assert.equal(rep.peOrderId, fresh[0]!.peOrderId);
      }

      const snap = await captureSnapshot(prismaA, fx.strategyId);
      assert.equal(snap.orders.length, 2);
      assert.equal(snap.positions.length, 2);
      assert.equal(snap.positions[0]!.quantity, 75);
      assert.equal(snap.positions[1]!.quantity, 75);
      assert.equal(snap.logCount, 1);

      // Duplicate retry after commit
      const afterCommit = await svcA.executePairedBuy(input);
      assert.equal(afterCommit.idempotentReplay, true);
      assert.equal(afterCommit.ceOrderId, fresh[0]!.ceOrderId);

      // Perform Entry #2, then retry Entry #1 -> returns Entry #1 historical figures
      await svcA.executePairedBuy({
        userId: fx.userId,
        strategyId: fx.strategyId,
        executionId: buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 2),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 2,
        cePrice: 130,
        pePrice: 110,
        timestampMs: istMs(TRADING_DATE, "09:35:00"),
      });

      const retryAfterE2 = await svcB.executePairedBuy(input);
      assert.equal(retryAfterE2.idempotentReplay, true);
      assert.equal(retryAfterE2.entryNumber, 1);
      assert.equal(retryAfterE2.totalQtyPerLeg, 75);
      assert.equal(retryAfterE2.ceAvgPrice, 140);
      assert.equal(retryAfterE2.peAvgPrice, 120);
      assert.equal(retryAfterE2.state.entries.length, 2);

      // Conflicting price for same executionId -> rejected explicitly
      await assert.rejects(
        () => svcA.executePairedBuy({ ...input, cePrice: 141 }),
        (err: any) => err instanceof AppError && err.code === "EXECUTION_ID_CONFLICT",
      );

      // Conflicting quantity for same executionId -> rejected explicitly
      await assert.rejects(
        () => svcA.executePairedBuy({ ...input, expectedLotsPerLeg: 2 }),
        (err: any) => err instanceof AppError && err.code === "EXECUTION_ID_CONFLICT",
      );
    } finally {
      await cleanupFixture(prismaA, fx);
    }
  });
});

// ============================================================================
// SUITE 5 (§10): CONCURRENT AVERAGING AND EXITS
// ============================================================================

describe("§10 Real PostgreSQL Concurrent Averaging and Exits", () => {
  it("serializes competing Entry #2 requests, rejects stale entry numbers, and enforces maxDoublings", async () => {
    const fx = await createFixture(prismaA);
    const svcA = new StraddlePairedExecutionService({ db: prismaA, publishStrategyDataChanged: () => {} });
    const svcB = new StraddlePairedExecutionService({ db: prismaB, publishStrategyDataChanged: () => {} });

    try {
      await svcA.executePairedBuy({
        userId: fx.userId,
        strategyId: fx.strategyId,
        executionId: buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });

      // Competing Entry #2 with different prices
      const e2Id = buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 2);
      const [rA, rB] = await Promise.allSettled([
        svcA.executePairedBuy({
          userId: fx.userId,
          strategyId: fx.strategyId,
          executionId: e2Id,
          tradingDate: TRADING_DATE,
          expectedEntryNumber: 2,
          cePrice: 130,
          pePrice: 110,
          timestampMs: istMs(TRADING_DATE, "09:35:00"),
        }),
        svcB.executePairedBuy({
          userId: fx.userId,
          strategyId: fx.strategyId,
          executionId: e2Id,
          tradingDate: TRADING_DATE,
          expectedEntryNumber: 2,
          cePrice: 128,
          pePrice: 112,
          timestampMs: istMs(TRADING_DATE, "09:35:01"),
        }),
      ]);

      const fulfilled = [rA, rB].filter((r) => r.status === "fulfilled");
      const rejected = [rA, rB].filter((r) => r.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal(((rejected[0] as PromiseRejectedResult).reason as AppError).code, "EXECUTION_ID_CONFLICT");

      // Stale entry number (3 is next, requesting 4)
      await assert.rejects(
        () =>
          svcA.executePairedBuy({
            userId: fx.userId,
            strategyId: fx.strategyId,
            executionId: buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 4),
            tradingDate: TRADING_DATE,
            expectedEntryNumber: 4,
            cePrice: 110,
            pePrice: 90,
            timestampMs: istMs(TRADING_DATE, "09:40:00"),
          }),
        (err: any) => err instanceof AppError && err.code === "STALE_EXECUTION_REQUEST",
      );

      const snap = await captureSnapshot(prismaA, fx.strategyId);
      assert.equal(snap.orders.length, 4);
      assert.equal(snap.positions.length, 2);
      assert.equal(snap.positions[0]!.quantity, 225);
      assert.equal(snap.positions[1]!.quantity, 225);
    } finally {
      await cleanupFixture(prismaA, fx);
    }
  });

  it("serializes concurrent BUY vs TARGET exit, BUY vs EOD exit, TARGET vs MANUAL exit, and 5 concurrent duplicate exits", async () => {
    const svcA = new StraddlePairedExecutionService({ db: prismaA, publishStrategyDataChanged: () => {} });
    const svcB = new StraddlePairedExecutionService({ db: prismaB, publishStrategyDataChanged: () => {} });

    // A. Concurrent BUY (Entry #2 at 240) and TARGET exit (at 310)
    const fx1 = await createFixture(prismaA);
    try {
      await svcA.executePairedBuy({
        userId: fx1.userId,
        strategyId: fx1.strategyId,
        executionId: buildPairedBuyExecutionId(fx1.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });

      const [buyRes, exitRes] = await Promise.allSettled([
        svcA.executePairedBuy({
          userId: fx1.userId,
          strategyId: fx1.strategyId,
          executionId: buildPairedBuyExecutionId(fx1.strategyId, TRADING_DATE, 2),
          tradingDate: TRADING_DATE,
          expectedEntryNumber: 2,
          cePrice: 130,
          pePrice: 110,
          timestampMs: istMs(TRADING_DATE, "10:00:00"),
        }),
        svcB.executePairedExit({
          userId: fx1.userId,
          strategyId: fx1.strategyId,
          executionId: buildPairedExitExecutionId(fx1.strategyId, TRADING_DATE, "TARGET"),
          tradingDate: TRADING_DATE,
          exitReason: "TARGET",
          cePrice: 165,
          pePrice: 145,
          timestampMs: istMs(TRADING_DATE, "10:00:00"),
        }),
      ]);

      const snap1 = await captureSnapshot(prismaA, fx1.strategyId);
      const state1 = snap1.state as StraddleAveragingState;
      // Either:
      //  Case 1: TARGET won first -> BUY rejected (STRATEGY_CYCLE_COMPLETED), 4 orders, 0 open, COMPLETED
      //  Case 2: BUY won first -> then TARGET at 310 (still >= averaged target ~256.67) ALSO legitimately closed all 225 qty! 6 orders, 0 open, COMPLETED
      assert.equal(state1.phase, "COMPLETED");
      assert.equal(snap1.status, "STOPPED");
      assert.equal(snap1.positions.filter((p) => p.status === "OPEN").length, 0);
      assert.equal(exitRes.status, "fulfilled");
      if (buyRes.status === "rejected") {
        assert.equal((buyRes.reason as AppError).code, "STRATEGY_CYCLE_COMPLETED");
        assert.equal(snap1.orders.length, 4);
      } else {
        assert.equal(snap1.orders.length, 6);
        assert.ok(snap1.orders.filter((o) => o.side === "SELL").every((o) => o.quantity === 225));
      }
    } finally {
      await cleanupFixture(prismaA, fx1);
    }

    // B. Concurrent BUY (15:14:59) and EOD exit (15:15:00)
    const fx2 = await createFixture(prismaA);
    try {
      await svcA.executePairedBuy({
        userId: fx2.userId,
        strategyId: fx2.strategyId,
        executionId: buildPairedBuyExecutionId(fx2.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });

      const [buyRes, eodRes] = await Promise.allSettled([
        svcA.executePairedBuy({
          userId: fx2.userId,
          strategyId: fx2.strategyId,
          executionId: buildPairedBuyExecutionId(fx2.strategyId, TRADING_DATE, 2),
          tradingDate: TRADING_DATE,
          expectedEntryNumber: 2,
          cePrice: 130,
          pePrice: 110,
          timestampMs: istMs(TRADING_DATE, "15:14:59"),
        }),
        svcB.executePairedExit({
          userId: fx2.userId,
          strategyId: fx2.strategyId,
          executionId: buildPairedExitExecutionId(fx2.strategyId, TRADING_DATE, "EOD_SQUARE_OFF"),
          tradingDate: TRADING_DATE,
          exitReason: "EOD_SQUARE_OFF",
          cePrice: 135,
          pePrice: 115,
          timestampMs: istMs(TRADING_DATE, "15:15:00"),
        }),
      ]);

      const snap2 = await captureSnapshot(prismaA, fx2.strategyId);
      assert.equal((snap2.state as StraddleAveragingState).phase, "COMPLETED");
      assert.equal(snap2.status, "STOPPED");
      assert.equal(snap2.positions.filter((p) => p.status === "OPEN").length, 0);
      assert.equal(eodRes.status, "fulfilled");
      if (buyRes.status === "rejected") {
        assert.equal((buyRes.reason as AppError).code, "STRATEGY_CYCLE_COMPLETED");
        assert.equal(snap2.orders.length, 4);
      } else {
        assert.equal(snap2.orders.length, 6);
      }
    } finally {
      await cleanupFixture(prismaA, fx2);
    }

    // C. Concurrent TARGET exit vs MANUAL exit -> exactly 1 commits, other gets STRATEGY_CYCLE_COMPLETED
    const fx3 = await createFixture(prismaA);
    try {
      await svcA.executePairedBuy({
        userId: fx3.userId,
        strategyId: fx3.strategyId,
        executionId: buildPairedBuyExecutionId(fx3.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });

      const [targetRes, manualRes] = await Promise.allSettled([
        svcA.executePairedExit({
          userId: fx3.userId,
          strategyId: fx3.strategyId,
          executionId: buildPairedExitExecutionId(fx3.strategyId, TRADING_DATE, "TARGET"),
          tradingDate: TRADING_DATE,
          exitReason: "TARGET",
          cePrice: 165,
          pePrice: 145,
          timestampMs: istMs(TRADING_DATE, "11:00:00"),
        }),
        svcB.executePairedExit({
          userId: fx3.userId,
          strategyId: fx3.strategyId,
          executionId: buildPairedExitExecutionId(fx3.strategyId, TRADING_DATE, "MANUAL"),
          tradingDate: TRADING_DATE,
          exitReason: "MANUAL",
          cePrice: 164,
          pePrice: 144,
          timestampMs: istMs(TRADING_DATE, "11:00:00"),
          authorizedByUser: true,
        }),
      ]);

      const okCount = [targetRes, manualRes].filter((r) => r.status === "fulfilled").length;
      const errList = [targetRes, manualRes].filter((r) => r.status === "rejected") as PromiseRejectedResult[];
      assert.equal(okCount, 1);
      assert.equal(errList.length, 1);
      assert.equal((errList[0]!.reason as AppError).code, "STRATEGY_CYCLE_COMPLETED");

      const snap3 = await captureSnapshot(prismaA, fx3.strategyId);
      assert.equal(snap3.orders.filter((o) => o.side === "SELL").length, 2);
      assert.equal(snap3.positions.filter((p) => p.status === "OPEN").length, 0);
    } finally {
      await cleanupFixture(prismaA, fx3);
    }

    // D. 5 concurrent identical paired exits -> 1 commit, 4 idempotent replays, 2 SELL orders total
    const fx4 = await createFixture(prismaA);
    try {
      await svcA.executePairedBuy({
        userId: fx4.userId,
        strategyId: fx4.strategyId,
        executionId: buildPairedBuyExecutionId(fx4.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });

      const exitInput = {
        userId: fx4.userId,
        strategyId: fx4.strategyId,
        executionId: buildPairedExitExecutionId(fx4.strategyId, TRADING_DATE, "TARGET"),
        tradingDate: TRADING_DATE,
        exitReason: "TARGET" as const,
        cePrice: 165,
        pePrice: 145,
        timestampMs: istMs(TRADING_DATE, "11:00:00"),
      };

      const results = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          (idx % 2 === 0 ? svcA : svcB).executePairedExit(exitInput),
        ),
      );
      assert.equal(results.filter((r) => !r.idempotentReplay).length, 1);
      assert.equal(results.filter((r) => r.idempotentReplay).length, 4);

      const snap4 = await captureSnapshot(prismaA, fx4.strategyId);
      assert.equal(snap4.orders.filter((o) => o.side === "SELL").length, 2);
      assert.equal(snap4.positions.filter((p) => p.status === "OPEN").length, 0);
    } finally {
      await cleanupFixture(prismaA, fx4);
    }
  });
});

// ============================================================================
// SUITE 6 (§11): INCONSISTENT-POSITION PROTECTION (ALL 8 CASES)
// ============================================================================

describe("§11 Real PostgreSQL Inconsistent-Position Protection", () => {
  async function setupOneEntry() {
    const fx = await createFixture(prismaA);
    const svc = new StraddlePairedExecutionService({
      db: prismaA,
      publishStrategyDataChanged: () => {},
    });
    const buy = await svc.executePairedBuy({
      userId: fx.userId,
      strategyId: fx.strategyId,
      executionId: buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 1),
      tradingDate: TRADING_DATE,
      expectedEntryNumber: 1,
      cePrice: 140,
      pePrice: 120,
      timestampMs: istMs(TRADING_DATE, "09:25:00"),
    });
    return { fx, svc, buy };
  }

  const corruptionCases: Array<{
    name: string;
    corrupt: (fx: TestFixture, buy: { cePositionId: string | null; pePositionId: string | null }) => Promise<void>;
  }> = [
    {
      name: "1. Missing CE position",
      corrupt: async (_fx, buy) => {
        await prismaA.paperPosition.delete({ where: { id: buy.cePositionId! } });
      },
    },
    {
      name: "2. Missing PE position",
      corrupt: async (_fx, buy) => {
        await prismaA.paperPosition.delete({ where: { id: buy.pePositionId! } });
      },
    },
    {
      name: "3. Unequal leg quantities",
      corrupt: async (_fx, buy) => {
        await prismaA.paperPosition.update({
          where: { id: buy.cePositionId! },
          data: { quantity: 150 },
        });
      },
    },
    {
      name: "4. Duplicate OPEN positions for the same leg",
      corrupt: async (fx) => {
        await prismaA.paperPosition.create({
          data: {
            userId: fx.userId,
            strategyId: fx.strategyId,
            brokerAccountId: fx.brokerAccountId,
            instrumentType: "OPTION",
            token: CE_CONTRACT.token,
            symbol: CE_CONTRACT.symbol,
            exchangeType: 2,
            exchange: "NFO",
            side: "LONG",
            quantity: 75,
            avgPrice: 140,
            status: "OPEN",
          },
        });
      },
    },
    {
      name: "5. Incorrect strategy ownership (reassigned to another strategyId)",
      corrupt: async (_fx, buy) => {
        await prismaA.paperPosition.update({
          where: { id: buy.cePositionId! },
          data: { strategyId: "unrelated_other_strategy_id" },
        });
      },
    },
    {
      name: "6. Incorrect option token",
      corrupt: async (_fx, buy) => {
        await prismaA.paperPosition.update({
          where: { id: buy.pePositionId! },
          data: { token: "99999" },
        });
      },
    },
    {
      name: "7. Incorrect position side (SHORT instead of LONG)",
      corrupt: async (_fx, buy) => {
        await prismaA.paperPosition.update({
          where: { id: buy.cePositionId! },
          data: { side: "SHORT" },
        });
      },
    },
    {
      name: "8. Position avgPrice inconsistent with persisted strategy entries",
      corrupt: async (_fx, buy) => {
        await prismaA.paperPosition.update({
          where: { id: buy.cePositionId! },
          data: { avgPrice: 155.5 },
        });
      },
    },
  ];

  for (const tc of corruptionCases) {
    it(`rejects BUY and EXIT with RECOVERY_REQUIRED on [${tc.name}] with zero mutations`, async () => {
      const { fx, svc, buy } = await setupOneEntry();
      try {
        await tc.corrupt(fx, buy);
        const snapBefore = await captureSnapshot(prismaA, fx.strategyId);

        await assert.rejects(
          () =>
            svc.executePairedBuy({
              userId: fx.userId,
              strategyId: fx.strategyId,
              executionId: buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 2),
              tradingDate: TRADING_DATE,
              expectedEntryNumber: 2,
              cePrice: 130,
              pePrice: 110,
              timestampMs: istMs(TRADING_DATE, "09:35:00"),
            }),
          (err: any) => err instanceof AppError && err.code === "RECOVERY_REQUIRED",
        );

        await assert.rejects(
          () =>
            svc.executePairedExit({
              userId: fx.userId,
              strategyId: fx.strategyId,
              executionId: buildPairedExitExecutionId(fx.strategyId, TRADING_DATE, "TARGET"),
              tradingDate: TRADING_DATE,
              exitReason: "TARGET",
              cePrice: 165,
              pePrice: 145,
              timestampMs: istMs(TRADING_DATE, "10:15:00"),
            }),
          (err: any) => err instanceof AppError && err.code === "RECOVERY_REQUIRED",
        );

        const snapAfter = await captureSnapshot(prismaA, fx.strategyId);
        assert.deepEqual(snapAfter, snapBefore);
      } finally {
        await cleanupFixture(prismaA, fx);
      }
    });
  }
});

// ============================================================================
// SUITE 7 (§12): MANUAL LIFECYCLE & MUTATION PROTECTION
// ============================================================================

describe("§12 Real PostgreSQL Manual Lifecycle & Mutation Protection", () => {
  it("enforces live activation guard OFF, stop/reset/update protections, and blocks generic PaperTradingService bypasses", async () => {
    const app = makeFakeApp(prismaA);
    const strategyService = new StrategyService(app, prismaA);
    const paperService = new PaperTradingService(prismaA);
    const pairedSvc = new StraddlePairedExecutionService({
      db: prismaA,
      publishStrategyDataChanged: () => {},
    });

    const fx = await createFixture(prismaA, {
      status: "STOPPED",
      state: createInitialStraddleState(null),
    });

    try {
      // 1. Live paper activation guard OFF blocks start & stopAndExit
      await withControlledEnvAndTime({ livePaperEnabled: false }, async () => {
        await assert.rejects(
          () => strategyService.start(fx.userId, fx.strategyId),
          (err: any) => err instanceof AppError && err.code === "STRADDLE_LIVE_PAPER_DISABLED",
        );
        await assert.rejects(
          () => strategyService.stopAndExit(fx.userId, fx.strategyId),
          (err: any) => err instanceof AppError && err.code === "STRADDLE_LIVE_PAPER_DISABLED",
        );
      });

      // 2. Ordinary stop with NO open positions succeeds
      await prismaA.strategy.update({
        where: { id: fx.strategyId },
        data: { status: "RUNNING", state: makeObservingState() as any },
      });
      const stoppedNoPos = await strategyService.stop(fx.userId, fx.strategyId);
      assert.equal(stoppedNoPos.status, "STOPPED");

      // 3. Config update during active cycle (OBSERVING, even while STOPPED) is rejected
      await assert.rejects(
        () =>
          strategyService.update(fx.userId, fx.strategyId, {
            name: "Renamed During Observing",
          }),
        (err: any) =>
          err instanceof AppError && err.code === "STRATEGY_EDIT_ACTIVE_CYCLE_NOT_ALLOWED",
      );

      // 4. Reset with NO open positions succeeds (clears state -> {})
      const resetOk = await strategyService.reset(fx.userId, fx.strategyId);
      assert.equal(resetOk.status, "STOPPED");
      assert.deepEqual(resetOk.state, {});

      // 5. Open a real paired position via StraddlePairedExecutionService
      await prismaA.strategy.update({
        where: { id: fx.strategyId },
        data: { status: "RUNNING", state: makeObservingState() as any },
      });
      const buy = await pairedSvc.executePairedBuy({
        userId: fx.userId,
        strategyId: fx.strategyId,
        executionId: buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });

      // 6. Ordinary stop with OPEN positions rejected
      await assert.rejects(
        () => strategyService.stop(fx.userId, fx.strategyId),
        (err: any) =>
          err instanceof AppError && err.code === "STRADDLE_STOP_WITH_OPEN_POSITIONS_FORBIDDEN",
      );

      // 7. Reset with OPEN positions rejected
      await assert.rejects(
        () => strategyService.reset(fx.userId, fx.strategyId),
        (err: any) =>
          err instanceof AppError && err.code === "STRATEGY_RESET_OPEN_POSITIONS_NOT_ALLOWED",
      );

      // 8. Generic PaperTradingService operations targeting STRADDLE_AVERAGING are blocked
      await assert.rejects(
        () =>
          paperService.createOrder(fx.userId, {
            strategyId: fx.strategyId,
            brokerAccountId: fx.brokerAccountId,
            instrumentType: "OPTION",
            token: CE_CONTRACT.token,
            symbol: CE_CONTRACT.symbol,
            exchangeType: 2,
            exchange: "NFO",
            side: "BUY",
            quantity: 75,
            price: 140,
          }),
        (err: any) => err instanceof AppError && err.code === "STRADDLE_MANUAL_ORDER_FORBIDDEN",
      );

      await assert.rejects(
        () => paperService.exitPosition(fx.userId, buy.cePositionId!, { price: 150 }),
        (err: any) => err instanceof AppError && err.code === "STRADDLE_SINGLE_LEG_EXIT_FORBIDDEN",
      );

      await assert.rejects(
        () => paperService.exitPositionByStrategy(fx.userId, fx.strategyId, 150),
        (err: any) => err instanceof AppError && err.code === "STRADDLE_PAIRED_EXIT_REQUIRED",
      );

      // 9. Manual Stop & Exit via coordinator: missing one leg price rejects cleanly, valid paired prices close both legs
      const tickStore = new LiveTickStore();
      const nowMs = istMs(TRADING_DATE, "11:00:00");
      const fakeMarketData: MarketDataSubscriptionAdapter = {
        start: async () => {},
        subscribe: () => {},
        unsubscribe: () => {},
      };
      const coord = new StraddleLiveCoordinator({
        tickStore,
        marketData: fakeMarketData,
        getOptionContracts: async () => OPTION_CANDIDATES,
        now: () => nowMs,
        isLivePaperEnabled: () => true,
      });

      // Only CE quote available -> must reject without closing either leg
      tickStore.setTick(fx.brokerAccountId, {
        token: CE_CONTRACT.token,
        ltp: 150,
        exchangeTimestamp: nowMs,
        receivedAt: nowMs,
        sequenceNumber: "1",
      });
      await assert.rejects(
        () =>
          coord.executeManualPairedExit({
            app,
            userId: fx.userId,
            strategyId: fx.strategyId,
          }),
        (err: any) => err instanceof AppError && err.code === "STRADDLE_EXIT_QUOTES_UNAVAILABLE",
      );

      const openStill = await prismaA.paperPosition.count({
        where: { strategyId: fx.strategyId, status: "OPEN" },
      });
      assert.equal(openStill, 2);

      // Now add fresh PE quote -> manual paired exit succeeds atomically
      tickStore.setTick(fx.brokerAccountId, {
        token: PE_CONTRACT.token,
        ltp: 130,
        exchangeTimestamp: nowMs,
        receivedAt: nowMs,
        sequenceNumber: "2",
      });

      const manualRes = await coord.executeManualPairedExit({
        app,
        userId: fx.userId,
        strategyId: fx.strategyId,
      });
      assert.equal(manualRes.exitReason, "MANUAL");
      assert.equal(manualRes.strategyStatus, "STOPPED");
      assert.equal(manualRes.totalRealizedPnl, (150 - 140) * 75 + (130 - 120) * 75);

      // 10. Same-day reset after COMPLETED cycle is rejected
      await withControlledEnvAndTime({ nowMs: istMs(TRADING_DATE, "11:05:00") }, async () => {
        await assert.rejects(
          () => strategyService.reset(fx.userId, fx.strategyId),
          (err: any) =>
            err instanceof AppError && err.code === "STRATEGY_RESET_COMPLETED_CYCLE_NOT_ALLOWED",
        );
      });

      coord.shutdown();
    } finally {
      await cleanupFixture(prismaA, fx);
    }
  });

  it("serializes concurrent reset and stop against paired BUY using real PostgreSQL row locks", async () => {
    const fx = await createFixture(prismaA);
    const lockAcquired = deferred<void>();
    const allowBuyCommit = deferred<void>();

    const svcA = new StraddlePairedExecutionService({
      db: prismaA,
      publishStrategyDataChanged: () => {},
      acquireStrategyLock: async (tx, id) => {
        await tx.$queryRaw`SELECT id FROM "strategies" WHERE id = ${id} FOR UPDATE`;
        lockAcquired.resolve();
        await allowBuyCommit.promise;
      },
    });
    const strategyServiceB = new StrategyService(makeFakeApp(prismaB), prismaB);

    try {
      const buyPromise = svcA.executePairedBuy({
        userId: fx.userId,
        strategyId: fx.strategyId,
        executionId: buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });

      await lockAcquired.promise;

      // Launch concurrent reset & stop on prismaB while BUY holds PG row lock
      const resetPromise = strategyServiceB.reset(fx.userId, fx.strategyId);
      const stopPromise = strategyServiceB.stop(fx.userId, fx.strategyId);

      // Release BUY to commit -> open positions now exist -> BOTH reset and stop must reject!
      allowBuyCommit.resolve();

      const [buySettled, resetSettled, stopSettled] = await Promise.allSettled([
        buyPromise,
        resetPromise,
        stopPromise,
      ]);

      assert.equal(buySettled.status, "fulfilled");
      assert.equal((buySettled as PromiseFulfilledResult<any>).value.idempotentReplay, false);

      assert.equal(resetSettled.status, "rejected");
      assert.equal(
        ((resetSettled as PromiseRejectedResult).reason as AppError).code,
        "STRATEGY_RESET_OPEN_POSITIONS_NOT_ALLOWED",
      );

      assert.equal(stopSettled.status, "rejected");
      assert.equal(
        ((stopSettled as PromiseRejectedResult).reason as AppError).code,
        "STRADDLE_STOP_WITH_OPEN_POSITIONS_FORBIDDEN",
      );

      // Verify positions and RUNNING status remain intact
      const snap = await captureSnapshot(prismaA, fx.strategyId);
      assert.equal(snap.status, "RUNNING");
      assert.equal(snap.positions.filter((p) => p.status === "OPEN").length, 2);
    } finally {
      await cleanupFixture(prismaA, fx);
    }
  });
});

// ============================================================================
// SUITE 8 (§13): RESTART & STALE ASYNC OPERATION PROTECTION
// ============================================================================

describe("§13 Real PostgreSQL Restart & Stale Operation Protection (Controlled Market-Data Doubles)", () => {
  it("recovers persisted state with open positions, rejects previous-day unresolved recovery, handles duplicate post-restart execution, and guards stale init/unregister/reconnect", async () => {
    const app = makeFakeApp(prismaA);
    const fxOpen = await createFixture(prismaA);
    const fxPrevDay = await createFixture(prismaA, {
      status: "RUNNING",
      state: makeObservingState({
        tradingDate: "2026-12-07",
        phase: "POSITION_OPEN",
        cePositionId: "prev_ce_pos",
        pePositionId: "prev_pe_pos",
      }),
    });

    const subscribedCalls: AngelSubscribeToken[][] = [];
    const resubscribedCalls: AngelSubscribeToken[][] = [];
    let reconnectListener: ((brokerAccountId: string, ts: number) => void | Promise<void>) | null = null;

    const fakeMarketData: MarketDataSubscriptionAdapter = {
      start: async () => {},
      subscribe: (_u, _b, tokens) => {
        subscribedCalls.push(tokens);
      },
      unsubscribe: () => {},
      resubscribe: (_u, _b, tokens) => {
        resubscribedCalls.push(tokens);
      },
      onReconnect: (listener) => {
        reconnectListener = listener;
        return () => {
          reconnectListener = null;
        };
      },
    };

    const tickStore = new LiveTickStore();
    const nowMs = istMs(TRADING_DATE, "10:00:00");

    try {
      // 1. Commit real Entry #1 in PostgreSQL for fxOpen
      const svc = new StraddlePairedExecutionService({
        db: prismaA,
        publishStrategyDataChanged: () => {},
      });
      const buy1 = await svc.executePairedBuy({
        userId: fxOpen.userId,
        strategyId: fxOpen.strategyId,
        executionId: buildPairedBuyExecutionId(fxOpen.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });

      // 2. Simulate service restart with a brand new coordinator instance
      const coord = new StraddleLiveCoordinator({
        tickStore,
        marketData: fakeMarketData,
        getOptionContracts: async () => OPTION_CANDIDATES,
        now: () => nowMs,
        isLivePaperEnabled: () => true,
      });

      await coord.recoverRunningStrategies(app);

      // fxOpen should be recovered and active with subscriptions (underlying + CE + PE)
      const obsOpen = coord.getObservabilitySnapshot(fxOpen.strategyId);
      assert.ok(obsOpen);
      assert.equal(obsOpen.active, true);
      assert.equal(obsOpen.phase, "POSITION_OPEN");
      assert.equal(obsOpen.totalQtyPerLeg, 75);
      assert.equal(obsOpen.subscribedTokens.length, 3);

      // fxPrevDay is registered for recovery detection: timer tick flags recoveryRequired
      // and StraddlePairedExecutionService rejects any new trading with RECOVERY_REQUIRED.
      coord.onTimerTick(nowMs);
      await coord.flushStrategy(fxPrevDay.strategyId);
      const obsPrev = coord.getObservabilitySnapshot(fxPrevDay.strategyId);
      assert.ok(obsPrev);
      assert.equal(obsPrev.recoveryRequired, true);

      await assert.rejects(
        () =>
          svc.executePairedBuy({
            userId: fxPrevDay.userId,
            strategyId: fxPrevDay.strategyId,
            executionId: buildPairedBuyExecutionId(fxPrevDay.strategyId, TRADING_DATE, 1),
            tradingDate: TRADING_DATE,
            expectedEntryNumber: 1,
            cePrice: 140,
            pePrice: 120,
            timestampMs: nowMs,
          }),
        (err: any) => err instanceof AppError && err.code === "RECOVERY_REQUIRED",
      );

      // 3. Duplicate execution after restart -> idempotent replay from persisted PG state
      const dupAfterRestart = await svc.executePairedBuy({
        userId: fxOpen.userId,
        strategyId: fxOpen.strategyId,
        executionId: buildPairedBuyExecutionId(fxOpen.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });
      assert.equal(dupAfterRestart.idempotentReplay, true);
      assert.equal(dupAfterRestart.ceOrderId, buy1.ceOrderId);

      // 4. Reconnect must call resubscribe(), NEVER subscribe() (no refcount inflation)
      const subCountBeforeReconnect = subscribedCalls.length;
      const resubCountBeforeReconnect = resubscribedCalls.length;
      const listenerFn = reconnectListener as
        | ((brokerAccountId: string, ts: number) => void | Promise<void>)
        | null;
      assert.ok(listenerFn !== null);
      await listenerFn(fxOpen.brokerAccountId, nowMs + 1000);
      assert.equal(subscribedCalls.length, subCountBeforeReconnect);
      assert.equal(resubscribedCalls.length, resubCountBeforeReconnect + 1);

      // 5. Old generation unregister after newer registration does not remove active runtime
      const gen1 = coord.getRegistrationGeneration(fxOpen.strategyId);
      assert.ok(gen1 >= 1);
      coord.unregisterStrategy(fxOpen.strategyId, gen1);
      await coord.registerStrategy({
        app,
        userId: fxOpen.userId,
        strategyId: fxOpen.strategyId,
        brokerAccountId: fxOpen.brokerAccountId,
        config: defaultConfig(),
        initialState: buy1.state,
      });
      const gen2 = coord.getRegistrationGeneration(fxOpen.strategyId);
      assert.equal(gen2, gen1 + 1);

      // Stale unregister with gen1 must be ignored
      coord.unregisterStrategy(fxOpen.strategyId, gen1);
      assert.equal(coord.getObservabilitySnapshot(fxOpen.strategyId)?.active, true);

      // 6. Stale lockContracts after reset (strategy STOPPED) does not recreate state
      const fxInit = await createFixture(prismaA, {
        status: "STOPPED",
        state: {},
      });
      try {
        const paperEnv = new PaperStraddleExecutionEnvironment({
          db: prismaA,
          userId: fxInit.userId,
          strategyId: fxInit.strategyId,
          getMarketSnapshot: async () => ({
            timestampMs: istMs(TRADING_DATE, "09:20:05"),
            underlyingPrice: 25605,
            cePrice: null,
            pePrice: null,
          }),
          getOptionContracts: async () => OPTION_CANDIDATES,
          publishStrategyDataChanged: () => {},
        });
        const lockRes = await paperEnv.lockContracts({
          tradingDate: TRADING_DATE,
          contracts: {
            strike: 25600,
            expiry: "08DEC2026",
            lotSize: LOT_SIZE,
            ce: { token: CE_CONTRACT.token, symbol: CE_CONTRACT.symbol, optionType: "CE" },
            pe: { token: PE_CONTRACT.token, symbol: PE_CONTRACT.symbol, optionType: "PE" },
          },
          timestampMs: istMs(TRADING_DATE, "09:20:05"),
        });
        assert.equal(lockRes.lockedStrike, null);
        const dbRow = await prismaA.strategy.findUnique({ where: { id: fxInit.strategyId } });
        assert.deepEqual(dbRow!.state, {});
      } finally {
        await cleanupFixture(prismaA, fxInit);
      }

      // 7. Stale tick after unregister/stop does not mutate PostgreSQL
      coord.unregisterStrategy(fxOpen.strategyId, gen2);
      const snapBeforeTick = await captureSnapshot(prismaA, fxOpen.strategyId);
      tickStore.setTick(fxOpen.brokerAccountId, {
        token: CE_CONTRACT.token,
        ltp: 170,
        exchangeTimestamp: nowMs + 5000,
        receivedAt: nowMs + 5000,
        sequenceNumber: "3",
      });
      tickStore.setTick(fxOpen.brokerAccountId, {
        token: PE_CONTRACT.token,
        ltp: 150,
        exchangeTimestamp: nowMs + 5000,
        receivedAt: nowMs + 5000,
        sequenceNumber: "4",
      });
      const snapAfterTick = await captureSnapshot(prismaA, fxOpen.strategyId);
      assert.deepEqual(snapAfterTick, snapBeforeTick);

      coord.shutdown();
    } finally {
      await cleanupFixture(prismaA, fxOpen);
      await cleanupFixture(prismaA, fxPrevDay);
    }
  });
});

// ============================================================================
// SUITE 9 (§14): NEXT-DAY LIFECYCLE (CONTROLLED TIMESTAMPS + REAL POSTGRESQL)
// ============================================================================

describe("§14 Real PostgreSQL Next-Day Lifecycle Verification", () => {
  it("blocks same-day restart, blocks late start, blocks previous-day unresolved positions, and starts fresh next-day cycle preserving history", async () => {
    const app = makeFakeApp(prismaA);
    const strategyService = new StrategyService(app, prismaA);
    const pairedSvc = new StraddlePairedExecutionService({
      db: prismaA,
      publishStrategyDataChanged: () => {},
    });

    // Fixture 1: Complete Day 1 cleanly, then verify same-day block & next-day fresh cycle
    const fx = await createFixture(prismaA);
    try {
      // Day 1: Entry 1 + Target Exit -> COMPLETED & STOPPED
      await pairedSvc.executePairedBuy({
        userId: fx.userId,
        strategyId: fx.strategyId,
        executionId: buildPairedBuyExecutionId(fx.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });
      await pairedSvc.executePairedExit({
        userId: fx.userId,
        strategyId: fx.strategyId,
        executionId: buildPairedExitExecutionId(fx.strategyId, TRADING_DATE, "TARGET"),
        tradingDate: TRADING_DATE,
        exitReason: "TARGET",
        cePrice: 165,
        pePrice: 145,
        timestampMs: istMs(TRADING_DATE, "11:00:00"),
      });

      const day1OrderCount = await prismaA.paperOrder.count({
        where: { strategyId: fx.strategyId },
      });
      assert.equal(day1OrderCount, 4);

      // Same-day manual start must be rejected (STRATEGY_CYCLE_COMPLETED)
      await withControlledEnvAndTime(
        { livePaperEnabled: true, nowMs: istMs(TRADING_DATE, "11:15:00") },
        async () => {
          await assert.rejects(
            () => strategyService.start(fx.userId, fx.strategyId),
            (err: any) => err instanceof AppError && err.code === "STRATEGY_CYCLE_COMPLETED",
          );
        },
      );

      // Next-day late manual start (09:25 IST) must be rejected (STRADDLE_LATE_START_BLOCKED)
      await withControlledEnvAndTime(
        { livePaperEnabled: true, nowMs: istMs(NEXT_TRADING_DATE, "09:25:00") },
        async () => {
          await assert.rejects(
            () => strategyService.start(fx.userId, fx.strategyId),
            (err: any) => err instanceof AppError && err.code === "STRADDLE_LATE_START_BLOCKED",
          );
        },
      );

      // Next-day valid manual start (09:15 IST) -> test DB state transition directly
      // (Note: StrategyService.start calls liveMarketDataService.start after DB commit,
      //  so we verify the exact DB transaction by invoking startStraddleAveraging's
      //  pre-market-data DB contract, or verify fresh state + fresh next-day buy)
      const nextDayFreshState = makeObservingState({
        tradingDate: NEXT_TRADING_DATE,
        initialCombinedPremium: 280,
        observationReference: 280,
      });
      await prismaA.strategy.update({
        where: { id: fx.strategyId },
        data: { status: "RUNNING", state: nextDayFreshState as any },
      });

      const day2Buy = await pairedSvc.executePairedBuy({
        userId: fx.userId,
        strategyId: fx.strategyId,
        executionId: buildPairedBuyExecutionId(fx.strategyId, NEXT_TRADING_DATE, 1),
        tradingDate: NEXT_TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(NEXT_TRADING_DATE, "09:25:00"),
      });

      // Fresh Day 2 cycle starts at 1 lot (75 qty), creates NEW positions, preserves Day 1 orders
      assert.equal(day2Buy.lotsPerLeg, 1);
      assert.equal(day2Buy.qtyPerLeg, 75);
      assert.equal(day2Buy.totalQtyPerLeg, 75);

      const allOrders = await prismaA.paperOrder.findMany({
        where: { strategyId: fx.strategyId },
      });
      const allPositions = await prismaA.paperPosition.findMany({
        where: { strategyId: fx.strategyId },
      });
      assert.equal(allOrders.length, 6); // 4 from Day 1 + 2 from Day 2
      assert.equal(allPositions.filter((p) => p.status === "CLOSED").length, 2); // Day 1 preserved
      assert.equal(allPositions.filter((p) => p.status === "OPEN").length, 2);   // Day 2 fresh
    } finally {
      await cleanupFixture(prismaA, fx);
    }

    // Fixture 2: Previous-day unresolved open positions block next-day start (RECOVERY_REQUIRED)
    const fxUnresolved = await createFixture(prismaA);
    try {
      await pairedSvc.executePairedBuy({
        userId: fxUnresolved.userId,
        strategyId: fxUnresolved.strategyId,
        executionId: buildPairedBuyExecutionId(fxUnresolved.strategyId, TRADING_DATE, 1),
        tradingDate: TRADING_DATE,
        expectedEntryNumber: 1,
        cePrice: 140,
        pePrice: 120,
        timestampMs: istMs(TRADING_DATE, "09:25:00"),
      });
      // Mark status STOPPED while positions remain OPEN from Day 1
      await prismaA.strategy.update({
        where: { id: fxUnresolved.strategyId },
        data: { status: "STOPPED" },
      });

      await withControlledEnvAndTime(
        { livePaperEnabled: true, nowMs: istMs(NEXT_TRADING_DATE, "09:15:00") },
        async () => {
          await assert.rejects(
            () => strategyService.start(fxUnresolved.userId, fxUnresolved.strategyId),
            (err: any) => err instanceof AppError && err.code === "RECOVERY_REQUIRED",
          );
        },
      );
    } finally {
      await cleanupFixture(prismaA, fxUnresolved);
    }
  });
});
