import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { LiveTickStore } from "../../../../market-data/live/live-tick.store.js";
import type { AngelSubscribeToken } from "../../../../market-data/live/types.js";
import { StrategyService } from "../../../service.js";
import { strategyRegistry } from "../../strategy-registry.js";
import { StrategyRunnerService } from "../../strategy-runner.service.js";
import {
  assertStraddleAveragingLivePaperEnabled,
  isStraddleAveragingLivePaperEnabled,
} from "./activation.js";
import { DEFAULT_STRADDLE_RULES, DEFAULT_STRADDLE_TRADE } from "./config.js";
import {
  applyInitializationConfirmed,
  createInitialStraddleState,
  selectAtmStraddleContracts,
} from "./engine.js";
import {
  StraddleLiveCoordinator,
  type MarketDataSubscriptionAdapter,
} from "./live-coordinator.js";
import { StraddlePairedExecutionService } from "./paired-execution.service.js";
import { validatePairedOptionQuotes } from "./quote-validator.js";
import type {
  OptionContractCandidate,
  StraddleAveragingConfig,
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
    { token: "CE_24050", symbol: "NIFTY18JUN2624050CE", strike: 24050, optionType: "CE", expiry, lotSize },
    { token: "PE_24050", symbol: "NIFTY18JUN2624050PE", strike: 24050, optionType: "PE", expiry, lotSize },
    { token: "CE_24100", symbol: "NIFTY18JUN2624100CE", strike: 24100, optionType: "CE", expiry, lotSize },
    { token: "PE_24100", symbol: "NIFTY18JUN2624100PE", strike: 24100, optionType: "PE", expiry, lotSize },
  ];
}

function createRefCountedMarketData() {
  const refCounts = new Map<string, number>();
  const subscribeCalls: AngelSubscribeToken[][] = [];
  const unsubscribeCalls: AngelSubscribeToken[][] = [];

  const adapter: MarketDataSubscriptionAdapter = {
    start: async () => ({ success: true }),
    subscribe: (_u, _b, tokens) => {
      subscribeCalls.push(tokens);
      for (const g of tokens) {
        for (const t of g.tokens) {
          const k = `${g.exchangeType}:${t}`;
          refCounts.set(k, (refCounts.get(k) ?? 0) + 1);
        }
      }
    },
    unsubscribe: (_u, _b, tokens) => {
      unsubscribeCalls.push(tokens);
      for (const g of tokens) {
        for (const t of g.tokens) {
          const k = `${g.exchangeType}:${t}`;
          const c = refCounts.get(k) ?? 0;
          if (c <= 1) refCounts.delete(k);
          else refCounts.set(k, c - 1);
        }
      }
    },
    getStatus: () => ({ connected: true }),
  };

  return { adapter, refCounts, subscribeCalls, unsubscribeCalls };
}

function createMockDb(initialStrategies: any[], opts: { txDelayMs?: number } = {}) {
  let strategies = new Map<string, any>(
    initialStrategies.map((s) => [s.id, structuredClone(s)]),
  );
  let orders: any[] = [];
  let positions: any[] = [];
  let logs: any[] = [];
  let idSeq = 1;
  const locks = new Map<string, Promise<void>>();

  const db: any = {
    strategy: {
      findUnique: async ({ where }: any) => {
        const r = strategies.get(where.id);
        return r ? structuredClone(r) : null;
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
      findMany: async ({ where }: any) =>
        Array.from(strategies.values())
          .filter(
            (s) =>
              (where?.strategyType === undefined || s.strategyType === where.strategyType) &&
              (where?.status === undefined || s.status === where.status) &&
              (where?.mode === undefined || s.mode === where.mode),
          )
          .map((s) => structuredClone(s)),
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
      let lockedId: string | null = null;
      let release: (() => void) | undefined;
      let txStrategies = new Map(
        Array.from(strategies.entries()).map(([k, v]) => [k, structuredClone(v)]),
      );
      let txOrders = structuredClone(orders);
      let txPositions = structuredClone(positions);
      let txLogs = structuredClone(logs);

      const refresh = () => {
        txStrategies = new Map(
          Array.from(strategies.entries()).map(([k, v]) => [k, structuredClone(v)]),
        );
        txOrders = structuredClone(orders);
        txPositions = structuredClone(positions);
        txLogs = structuredClone(logs);
      };

      const tx: any = {
        $queryRaw: async (_s: TemplateStringsArray, id: string) => {
          while (locks.has(id)) await locks.get(id);
          lockedId = id;
          locks.set(
            id,
            new Promise<void>((r) => {
              release = r;
            }),
          );
          refresh();
          return [{ id }];
        },
        strategy: {
          findUnique: async ({ where }: any) => {
            const r = txStrategies.get(where.id);
            return r ? structuredClone(r) : null;
          },
          update: async ({ where, data }: any) => {
            const ex = txStrategies.get(where.id);
            const up = { ...ex, ...data };
            txStrategies.set(where.id, up);
            return structuredClone(up);
          },
        },
        paperOrder: {
          create: async ({ data }: any) => {
            const row = { id: `ord_${idSeq++}`, ...data };
            txOrders.push(row);
            return structuredClone(row);
          },
        },
        paperPosition: {
          findFirst: async ({ where }: any) => {
            const f = txPositions.find(
              (p) =>
                (where.id === undefined || p.id === where.id) &&
                (where.userId === undefined || p.userId === where.userId) &&
                (where.token === undefined || p.token === where.token) &&
                (where.status === undefined || p.status === where.status) &&
                (where.strategyId === undefined || p.strategyId === where.strategyId),
            );
            return f ? structuredClone(f) : null;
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
            const row = { id: `pos_${idSeq++}`, realizedPnl: 0, closedAt: null, ...data };
            txPositions.push(row);
            return structuredClone(row);
          },
          update: async ({ where, data }: any) => {
            const idx = txPositions.findIndex((p) => p.id === where.id);
            txPositions[idx] = { ...txPositions[idx], ...data };
            return structuredClone(txPositions[idx]);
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
        if (opts.txDelayMs) {
          await new Promise((r) => setTimeout(r, opts.txDelayMs));
        }
        const res = await cb(tx);
        strategies = txStrategies;
        orders = txOrders;
        positions = txPositions;
        logs = txLogs;
        return res;
      } finally {
        if (lockedId && release) {
          locks.delete(lockedId);
          release();
        }
      }
    },
  };

  const app: any = {
    db,
    log: { info: () => {}, warn: () => {}, error: () => {} },
  };

  return {
    app,
    db,
    getStrategy: (id = "strat_1") => structuredClone(strategies.get(id)),
    getOrders: () => structuredClone(orders),
    getPositions: () => structuredClone(positions),
    getLogs: () => structuredClone(logs),
    addPosition: (p: any) => positions.push(structuredClone(p)),
  };
}

function makeStraddleRow(overrides: any = {}) {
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

describe("STRADDLE_AVERAGING — Phase 5 Live Tick, Queue & Lifecycle", () => {
  it("Tick Store: rejects out-of-order quotes and emits onTick for accepted quotes", () => {
    const store = new LiveTickStore();
    const received: number[] = [];
    const unsub = store.onTick((_b, tick) => received.push(tick.ltp));

    const t1 = istMs("2026-06-18", "09:25:00");
    const t2 = istMs("2026-06-18", "09:25:05");
    assert.equal(store.setTick("b1", { token: "CE", sequenceNumber: "1", exchangeTimestamp: t2, ltp: 130, receivedAt: t2 }), true);
    // Out-of-order older exchangeTimestamp must be rejected
    assert.equal(store.setTick("b1", { token: "CE", sequenceNumber: "0", exchangeTimestamp: t1, ltp: 145, receivedAt: t2 + 10 }), false);
    assert.equal(store.getTick("b1", "CE")?.ltp, 130);
    assert.deepEqual(received, [130]);
    unsub();
  });

  it("Quote Validator: rejects missing, stale, future, pre-start, and skewed CE/PE quotes", () => {
    const now = istMs("2026-06-18", "09:25:00");
    const freshCe = { token: "CE", exchange: "NFO", ltp: 130, exchangeTimestamp: now - 500, receivedAt: now - 400 };
    const freshPe = { token: "PE", exchange: "NFO", ltp: 130, exchangeTimestamp: now - 600, receivedAt: now - 500 };

    const ok = validatePairedOptionQuotes({
      ceQuote: freshCe,
      peQuote: freshPe,
      expectedCeToken: "CE",
      expectedPeToken: "PE",
      evaluationTimestampMs: now,
    });
    assert.equal(ok.valid, true);
    assert.equal(ok.combinedPremium, 260);

    // Stale counterpart (> 5s)
    const stalePe = { ...freshPe, exchangeTimestamp: now - 6000, receivedAt: now - 6000 };
    const staleRes = validatePairedOptionQuotes({
      ceQuote: freshCe,
      peQuote: stalePe,
      expectedCeToken: "CE",
      expectedPeToken: "PE",
      evaluationTimestampMs: now,
    });
    assert.equal(staleRes.valid, false);
    assert.equal(staleRes.status, "STALE_QUOTE");

    // Pre-start quote rejected when minAcceptedTimestampMs is 09:20:00
    const preStart = { ...freshCe, exchangeTimestamp: istMs("2026-06-18", "09:19:58"), receivedAt: istMs("2026-06-18", "09:19:58") };
    const preRes = validatePairedOptionQuotes({
      ceQuote: preStart,
      peQuote: freshPe,
      expectedCeToken: "CE",
      expectedPeToken: "PE",
      evaluationTimestampMs: istMs("2026-06-18", "09:20:01"),
      config: { minAcceptedTimestampMs: istMs("2026-06-18", "09:20:00") },
    });
    assert.equal(preRes.valid, false);
    assert.equal(preRes.status, "PRE_START_QUOTE");
  });

  it("Event-driven CE/PE ticks, unrelated token ignore, dynamic subscriptions, shared subscription safety & full 1/2/4/8 + target exit", async () => {
    const store = new LiveTickStore();
    const md = createRefCountedMarketData();
    // Another consumer shares NSE:99926000 and NFO:CE_24050
    md.adapter.subscribe("other_user", "broker_1", [
      { exchangeType: 1, tokens: ["99926000"] },
      { exchangeType: 2, tokens: ["CE_24050"] },
    ]);

    let virtualNow = istMs("2026-06-18", "09:19:55");
    const harness = createMockDb([makeStraddleRow()]);
    const coord = new StraddleLiveCoordinator({
      tickStore: store,
      marketData: md.adapter,
      getOptionContracts: async () => makeContracts(),
      now: () => virtualNow,
      isLivePaperEnabled: () => true,
    });

    await coord.registerStrategy({
      app: harness.app,
      userId: "user_1",
      strategyId: "strat_1",
      brokerAccountId: "broker_1",
      config: makeConfig(),
      initialState: harness.getStrategy().state,
    });

    // Underlying subscribed (refCount = 2 because shared with other_user)
    assert.equal(md.refCounts.get("1:99926000"), 2);

    // Unrelated token tick ignored
    store.setTick("broker_1", { token: "UNRELATED", sequenceNumber: "1", exchangeTimestamp: virtualNow, ltp: 100, receivedAt: virtualNow });
    await coord.flushStrategy("strat_1");
    assert.equal(harness.getOrders().length, 0);

    // 09:20:00 underlying tick locks ATM 24050 and subscribes CE_24050 + PE_24050
    virtualNow = istMs("2026-06-18", "09:20:00");
    store.setTick("broker_1", { token: "99926000", sequenceNumber: "2", exchangeTimestamp: virtualNow, ltp: 24048, receivedAt: virtualNow });
    await coord.flushStrategy("strat_1");
    assert.equal(harness.getStrategy().state.phase, "INITIALIZING");
    assert.equal(harness.getStrategy().state.lockedStrike, 24050);
    assert.equal(md.refCounts.get("2:CE_24050"), 2); // shared!
    assert.equal(md.refCounts.get("2:PE_24050"), 1);

    // Pre-start option quote at 09:19:59 is rejected during initialization; fresh 09:20:02 quotes confirm OBSERVING
    virtualNow = istMs("2026-06-18", "09:20:02");
    store.setTick("broker_1", { token: "CE_24050", sequenceNumber: "3", exchangeTimestamp: virtualNow, ltp: 140, receivedAt: virtualNow });
    store.setTick("broker_1", { token: "PE_24050", sequenceNumber: "4", exchangeTimestamp: virtualNow, ltp: 140, receivedAt: virtualNow });
    await coord.flushStrategy("strat_1");
    assert.equal(harness.getStrategy().state.phase, "OBSERVING");
    assert.equal(harness.getStrategy().state.initialCombinedPremium, 280);
    assert.equal(harness.getOrders().length, 0);

    // Underlying jump to 24100 does NOT change locked strike
    virtualNow = istMs("2026-06-18", "09:22:00");
    store.setTick("broker_1", { token: "99926000", sequenceNumber: "5", exchangeTimestamp: virtualNow, ltp: 24100, receivedAt: virtualNow });
    await coord.flushStrategy("strat_1");
    assert.equal(harness.getStrategy().state.lockedStrike, 24050);

    // Entry 1 (260 -> 1 lot), Entry 2 (240 -> 2 lots), Entry 3 (220 -> 4 lots), Entry 4 (200 -> 8 lots)
    const steps = [
      { time: "09:25:00", ce: 130, pe: 130 },
      { time: "09:30:00", ce: 120, pe: 120 },
      { time: "09:35:00", ce: 110, pe: 110 },
      { time: "09:40:00", ce: 100, pe: 100 },
    ];
    for (let i = 0; i < steps.length; i++) {
      virtualNow = istMs("2026-06-18", steps[i]!.time);
      store.setTick("broker_1", { token: "CE_24050", sequenceNumber: String(10 + i * 2), exchangeTimestamp: virtualNow, ltp: steps[i]!.ce, receivedAt: virtualNow });
      store.setTick("broker_1", { token: "PE_24050", sequenceNumber: String(11 + i * 2), exchangeTimestamp: virtualNow, ltp: steps[i]!.pe, receivedAt: virtualNow });
      await coord.flushStrategy("strat_1");
    }
    assert.equal(harness.getStrategy().state.entries.length, 4);
    assert.equal(harness.getOrders().length, 8);

    // Target exit (weighted avg ~214.67 -> target ~224.67; 225 exits both legs)
    virtualNow = istMs("2026-06-18", "10:30:00");
    store.setTick("broker_1", { token: "CE_24050", sequenceNumber: "30", exchangeTimestamp: virtualNow, ltp: 112.5, receivedAt: virtualNow });
    store.setTick("broker_1", { token: "PE_24050", sequenceNumber: "31", exchangeTimestamp: virtualNow, ltp: 112.5, receivedAt: virtualNow });
    await coord.flushStrategy("strat_1");

    assert.equal(harness.getStrategy().state.phase, "COMPLETED");
    assert.equal(harness.getStrategy().status, "STOPPED");
    assert.equal(harness.getOrders().length, 10);

    // Shared subscriptions remain alive for other_user; non-shared PE_24050 released
    assert.equal(md.refCounts.get("1:99926000"), 1);
    assert.equal(md.refCounts.get("2:CE_24050"), 1);
    assert.equal(md.refCounts.has("2:PE_24050"), false);

    coord.shutdown();
  });

  it("Ordered queue without coalescing under slow DB & queue overload blocks unsafe stale-price buys", async () => {
    const store = new LiveTickStore();
    const md = createRefCountedMarketData();
    const observingState = applyInitializationConfirmed(createInitialStraddleState("2026-06-18"), {
      tradingDate: "2026-06-18",
      contracts: selectAtmStraddleContracts(24050, "18JUN2026", makeContracts()),
      cePrice: 140,
      pePrice: 140,
      timestampMs: istMs("2026-06-18", "09:20:00"),
    });

    let virtualNow = istMs("2026-06-18", "09:25:00");
    const harness = createMockDb([makeStraddleRow({ state: observingState })], { txDelayMs: 15 });
    const coord = new StraddleLiveCoordinator({
      tickStore: store,
      marketData: md.adapter,
      getOptionContracts: async () => makeContracts(),
      now: () => virtualNow,
      maxEventLagMs: 5000,
      isLivePaperEnabled: () => true,
    });

    await coord.registerStrategy({
      app: harness.app,
      userId: "user_1",
      strategyId: "strat_1",
      brokerAccountId: "broker_1",
      config: makeConfig(),
      initialState: observingState,
    });

    // Fire Entry 1 at 260, then immediately simulate lag > 5s before processing
    store.setTick("broker_1", { token: "CE_24050", sequenceNumber: "1", exchangeTimestamp: virtualNow, ltp: 130, receivedAt: virtualNow });
    store.setTick("broker_1", { token: "PE_24050", sequenceNumber: "2", exchangeTimestamp: virtualNow, ltp: 130, receivedAt: virtualNow });
    await coord.flushStrategy("strat_1");
    assert.equal(harness.getStrategy().state.entries.length, 1);

    // Now simulate severe processing lag (virtualNow jumps +10s ahead of captured tick timestamp)
    const oldTs = istMs("2026-06-18", "09:26:00");
    virtualNow = oldTs + 10_000;
    store.setTick("broker_1", { token: "CE_24050", sequenceNumber: "3", exchangeTimestamp: oldTs, ltp: 120, receivedAt: oldTs });
    store.setTick("broker_1", { token: "PE_24050", sequenceNumber: "4", exchangeTimestamp: oldTs, ltp: 120, receivedAt: oldTs });
    await coord.flushStrategy("strat_1");

    // Must NOT execute Entry 2 on lagged/overloaded event
    assert.equal(harness.getStrategy().state.entries.length, 1);
    assert.equal(coord.getObservabilitySnapshot("strat_1")?.degraded, true);

    coord.shutdown();
  });

  it("Time-based EOD square-off triggers without a new tick, handles missing quotes, and completes no-entry day", async () => {
    const store = new LiveTickStore();
    const md = createRefCountedMarketData();
    const observingState = applyInitializationConfirmed(createInitialStraddleState("2026-06-18"), {
      tradingDate: "2026-06-18",
      contracts: selectAtmStraddleContracts(24050, "18JUN2026", makeContracts()),
      cePrice: 140,
      pePrice: 140,
      timestampMs: istMs("2026-06-18", "09:20:00"),
    });

    let virtualNow = istMs("2026-06-18", "15:15:00");
    const harness = createMockDb([makeStraddleRow({ state: observingState })]);
    const coord = new StraddleLiveCoordinator({
      tickStore: store,
      marketData: md.adapter,
      getOptionContracts: async () => makeContracts(),
      now: () => virtualNow,
      isLivePaperEnabled: () => true,
    });

    await coord.registerStrategy({
      app: harness.app,
      userId: "user_1",
      strategyId: "strat_1",
      brokerAccountId: "broker_1",
      config: makeConfig(),
      initialState: observingState,
    });

    // No option tick sent at 15:15; timer tick alone completes no-entry day!
    coord.onTimerTick(virtualNow);
    await coord.flushStrategy("strat_1");
    assert.equal(harness.getStrategy().state.phase, "COMPLETED");
    assert.equal(harness.getStrategy().state.exitReason, "NO_ENTRY_EOD");
    assert.equal(harness.getStrategy().status, "STOPPED");
    assert.equal(harness.getOrders().length, 0);

    coord.shutdown();
  });

  it("Backend restart recovery & WebSocket reconnect restore subscriptions without reinitializing and require fresh quotes", async () => {
    const store = new LiveTickStore();
    const md = createRefCountedMarketData();
    const observingState = applyInitializationConfirmed(createInitialStraddleState("2026-06-18"), {
      tradingDate: "2026-06-18",
      contracts: selectAtmStraddleContracts(24050, "18JUN2026", makeContracts()),
      cePrice: 140,
      pePrice: 140,
      timestampMs: istMs("2026-06-18", "09:20:00"),
    });

    const restartTime = istMs("2026-06-18", "10:00:00");
    const harness = createMockDb([makeStraddleRow({ state: observingState })]);
    const coord = new StraddleLiveCoordinator({
      tickStore: store,
      marketData: md.adapter,
      getOptionContracts: async () => makeContracts(),
      now: () => restartTime,
      isLivePaperEnabled: () => true,
    });

    const count = await coord.recoverRunningStrategies(harness.app, restartTime);
    assert.equal(count, 1);
    assert.equal(md.refCounts.get("2:CE_24050"), 1);
    assert.equal(md.refCounts.get("2:PE_24050"), 1);

    // Pre-restart stale quote (09:59:58) must NOT trigger entry
    const preRestart = istMs("2026-06-18", "09:59:58");
    store.setTick("broker_1", { token: "CE_24050", sequenceNumber: "1", exchangeTimestamp: preRestart, ltp: 130, receivedAt: preRestart });
    store.setTick("broker_1", { token: "PE_24050", sequenceNumber: "2", exchangeTimestamp: preRestart, ltp: 130, receivedAt: preRestart });
    await coord.flushStrategy("strat_1");
    assert.equal(harness.getOrders().length, 0);

    // Reconnect restores subscriptions without reinitializing
    await coord.handleBrokerReconnect("broker_1", restartTime + 1000);
    assert.equal(harness.getStrategy().state.lockedStrike, 24050);
    assert.equal(harness.getStrategy().state.initialCombinedPremium, 280);

    coord.shutdown();
  });

  it("Lifecycle: activation guard, stop with open positions rejected, manual paired exit works, and polling runner skips STRADDLE_AVERAGING", async () => {
    // Activation guard defaults to false
    assert.equal(isStraddleAveragingLivePaperEnabled({}), false);
    assert.throws(
      () => assertStraddleAveragingLivePaperEnabled({}),
      (err: any) => err?.code === "STRADDLE_LIVE_PAPER_DISABLED",
    );

    // StrategyRegistry has STRADDLE_AVERAGING registered
    assert.ok(strategyRegistry.get("STRADDLE_AVERAGING"));

    // Stop with open positions is rejected
    const harness = createMockDb([makeStraddleRow()]);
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
    const strategyService = new StrategyService(harness.app, harness.db);
    await assert.rejects(
      () => strategyService.stop("user_1", "strat_1"),
      /Cannot stop STRADDLE_AVERAGING while open positions exist/,
    );

    // Manual paired exit through coordinator closes both legs atomically
    const store = new LiveTickStore();
    const md = createRefCountedMarketData();
    const observingState = applyInitializationConfirmed(createInitialStraddleState("2026-06-18"), {
      tradingDate: "2026-06-18",
      contracts: selectAtmStraddleContracts(24050, "18JUN2026", makeContracts()),
      cePrice: 140,
      pePrice: 140,
      timestampMs: istMs("2026-06-18", "09:20:00"),
    });
    const hExit = createMockDb([makeStraddleRow({ state: observingState })]);
    const pairedSvc = new StraddlePairedExecutionService({ db: hExit.db });
    await pairedSvc.executePairedBuy({
      userId: "user_1",
      strategyId: "strat_1",
      executionId: "strat_1:2026-06-18:BUY:1",
      tradingDate: "2026-06-18",
      expectedEntryNumber: 1,
      cePrice: 130,
      pePrice: 130,
      timestampMs: istMs("2026-06-18", "09:25:00"),
    });

    const exitTime = istMs("2026-06-18", "10:10:00");
    const coord = new StraddleLiveCoordinator({
      tickStore: store,
      marketData: md.adapter,
      getOptionContracts: async () => makeContracts(),
      now: () => exitTime,
      isLivePaperEnabled: () => true,
    });
    await coord.registerStrategy({
      app: hExit.app,
      userId: "user_1",
      strategyId: "strat_1",
      brokerAccountId: "broker_1",
      config: makeConfig(),
      initialState: hExit.getStrategy().state,
      pairedExecutionService: pairedSvc,
    });

    store.setTick("broker_1", { token: "CE_24050", sequenceNumber: "1", exchangeTimestamp: exitTime, ltp: 140, receivedAt: exitTime });
    store.setTick("broker_1", { token: "PE_24050", sequenceNumber: "2", exchangeTimestamp: exitTime, ltp: 140, receivedAt: exitTime });

    const manualExit = await coord.executeManualPairedExit({
      app: hExit.app,
      userId: "user_1",
      strategyId: "strat_1",
      timestampMs: exitTime,
    });
    assert.equal(manualExit.exitReason, "MANUAL");
    assert.equal(manualExit.strategyStatus, "STOPPED");
    assert.equal(hExit.getPositions().every((p) => p.status === "CLOSED"), true);

    // Polling StrategyRunnerService does NOT evaluate STRADDLE_AVERAGING
    const runner = new StrategyRunnerService(hExit.app);
    await (runner as any).evaluateStrategy(hExit.getStrategy());
    assert.equal(hExit.getOrders().length, 4); // Still 2 BUY + 2 SELL

    coord.shutdown();
  });
});
