import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { LiveTickStore } from "../../../../market-data/live/live-tick.store.js";
import { liveMarketDataService } from "../../../../market-data/live/live-market-data.service.js";
import { validateStraddleAveragingConfig } from "./config.js";
import {
  applyInitializationConfirmed,
  createInitialStraddleState,
  getIstTradingDate,
} from "./engine.js";
import { StraddleLiveCoordinator, straddleLiveCoordinator } from "./live-coordinator.js";
import { PaperStraddleExecutionEnvironment } from "./paper-environment.js";
import { StrategyService } from "../../../service.js";

const TRADING_DATE = "2026-06-15";
const t = (hhmmss: string) =>
  new Date(`${TRADING_DATE}T${hhmmss}+05:30`).getTime();

function makeConfig(name = "Reg Straddle") {
  return validateStraddleAveragingConfig({
    name,
    symbol: "NIFTY",
    instrumentType: "OPTION",
    rules: {
      type: "STRADDLE_AVERAGING",
      underlyingToken: "99926000",
      underlyingExchange: "NSE",
      underlyingExchangeType: 1,
      startTime: "09:20",
      squareOffTime: "15:15",
      entryDropPoints: 20,
      singleEntryTarget: 50,
      averagedEntryTarget: 10,
    },
    trade: {
      instrumentType: "OPTION",
      exchange: "NFO",
      exchangeType: 2,
      expiry: "18JUN2026",
      initialLots: 1,
      quantityMultiplier: 2,
      maxDoublings: 3,
    },
    risk: {},
  });
}

function makeObservingState() {
  return applyInitializationConfirmed(createInitialStraddleState(TRADING_DATE), {
    tradingDate: TRADING_DATE,
    contracts: {
      strike: 24000,
      expiry: "18JUN2026",
      lotSize: 75,
      ce: { token: "CE_24000", symbol: "NIFTY18JUN2624000CE", optionType: "CE" },
      pe: { token: "PE_24000", symbol: "NIFTY18JUN2624000PE", optionType: "PE" },
    },
    cePrice: 140,
    pePrice: 140,
    timestampMs: t("09:20:05"),
  });
}

function createRefCountedMarketAdapter() {
  const refCounts = new Map<string, number>();
  let resubscribeCalls = 0;
  let listenerRegistrations = 0;
  const listeners = new Set<
    (brokerAccountId: string, reconnectedAtMs: number) => void | Promise<void>
  >();

  return {
    refCounts,
    get resubscribeCalls() {
      return resubscribeCalls;
    },
    get listenerRegistrations() {
      return listenerRegistrations;
    },
    get activeListenerCount() {
      return listeners.size;
    },
    emitReconnect: async (brokerAccountId: string, ts: number) => {
      for (const l of Array.from(listeners)) {
        await l(brokerAccountId, ts);
      }
    },
    adapter: {
      start: async () => ({ success: true }),
      subscribe: (_u: string, _b: string, groups: any[]) => {
        for (const g of groups) {
          for (const tok of g.tokens) {
            const k = `${g.exchangeType}:${tok}`;
            refCounts.set(k, (refCounts.get(k) ?? 0) + 1);
          }
        }
      },
      unsubscribe: (_u: string, _b: string, groups: any[]) => {
        for (const g of groups) {
          for (const tok of g.tokens) {
            const k = `${g.exchangeType}:${tok}`;
            const cur = refCounts.get(k) ?? 0;
            if (cur <= 1) refCounts.delete(k);
            else refCounts.set(k, cur - 1);
          }
        }
      },
      resubscribe: () => {
        resubscribeCalls++;
      },
      onReconnect: (
        listener: (brokerAccountId: string, ts: number) => void | Promise<void>,
      ) => {
        listenerRegistrations++;
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  };
}

describe("Phase 9.1.1 — Subscription Ownership Across Reconnects (#1–#7)", () => {
  it("preserves exact logical refcounts across single/multiple reconnects, shared consumers, stop, and repeated cleanup", async () => {
    const tickStore = new LiveTickStore();
    const md = createRefCountedMarketAdapter();
    const coord = new StraddleLiveCoordinator({
      tickStore,
      marketData: md.adapter,
      isLivePaperEnabled: () => true,
    });
    const fakeApp = { db: {}, log: { warn: () => {}, error: () => {} } } as any;

    // External consumer already holds 1 logical ref on underlying token
    md.adapter.subscribe("u1", "b1", [{ exchangeType: 1, tokens: ["99926000"] }]);
    assert.equal(md.refCounts.get("1:99926000"), 1);

    // #1: Strategy 1 registers with locked CE/PE -> 1 logical owner each
    await coord.registerStrategy({
      app: fakeApp,
      userId: "u1",
      strategyId: "s1",
      brokerAccountId: "b1",
      config: makeConfig("S1"),
      initialState: makeObservingState(),
    });
    assert.equal(md.refCounts.get("1:99926000"), 2);
    assert.equal(md.refCounts.get("2:CE_24000"), 1);
    assert.equal(md.refCounts.get("2:PE_24000"), 1);

    // #2 & #3: One and multiple reconnects do NOT increment logical refcounts
    await md.emitReconnect("b1", t("09:25:00"));
    assert.equal(md.refCounts.get("1:99926000"), 2);
    assert.equal(md.refCounts.get("2:CE_24000"), 1);
    assert.equal(md.resubscribeCalls, 1);

    for (let i = 0; i < 4; i++) {
      await md.emitReconnect("b1", t("09:26:00") + i * 1000);
    }
    assert.equal(md.refCounts.get("1:99926000"), 2);
    assert.equal(md.refCounts.get("2:CE_24000"), 1);
    assert.equal(md.refCounts.get("2:PE_24000"), 1);
    assert.equal(md.resubscribeCalls, 5);

    // #4 & #6: Stop after multiple reconnects releases only S1's ownership; external consumer retains 1
    coord.unregisterStrategy("s1");
    assert.equal(md.refCounts.get("1:99926000"), 1);
    assert.equal(md.refCounts.get("2:CE_24000") ?? 0, 0);
    assert.equal(md.refCounts.get("2:PE_24000") ?? 0, 0);

    // #7: Repeated cleanup does NOT decrement external consumer's ownership
    coord.unregisterStrategy("s1");
    coord.unregisterStrategy("s1");
    assert.equal(md.refCounts.get("1:99926000"), 1);

    coord.shutdown();
  });
});

describe("Phase 9.1.1 — Production Reconnect Wiring & Stale Quote Protection (#8–#14)", () => {
  it("routes actual liveMarketDataService.emitReconnect() to coordinator once, isolates brokers, drops stale quotes, and cleans up on shutdown", async () => {
    const tickStore = new LiveTickStore();
    const origSubscribe = liveMarketDataService.subscribe.bind(liveMarketDataService);
    const origUnsubscribe = liveMarketDataService.unsubscribe.bind(liveMarketDataService);
    const origResubscribe = liveMarketDataService.resubscribe.bind(liveMarketDataService);

    let resubCalls = 0;
    (liveMarketDataService as any).subscribe = () => ({ success: true });
    (liveMarketDataService as any).unsubscribe = () => ({ success: true });
    (liveMarketDataService as any).resubscribe = () => {
      resubCalls++;
      return { success: true };
    };

    const coord = new StraddleLiveCoordinator({
      tickStore,
      marketData: liveMarketDataService,
      now: () => t("09:25:10"),
      isLivePaperEnabled: () => true,
    });
    const fakeApp = { db: {}, log: { warn: () => {}, error: () => {} } } as any;

    try {
      const s1State = makeObservingState();
      const s2State = makeObservingState();

      await coord.registerStrategy({
        app: fakeApp,
        userId: "u1",
        strategyId: "s-broker-1",
        brokerAccountId: "broker-1",
        config: makeConfig("B1"),
        initialState: s1State,
      });
      await coord.registerStrategy({
        app: fakeApp,
        userId: "u2",
        strategyId: "s-broker-2",
        brokerAccountId: "broker-2",
        config: makeConfig("B2"),
        initialState: s2State,
      });

      // #9: Listener registered only once even with 2 strategies
      assert.ok((coord as any).unsubscribeReconnect !== null);

      // #8 & #10: Production liveMarketDataService.emitReconnect reaches coordinator for broker-1 ONLY
      const reconnectTs = t("09:25:00");
      await liveMarketDataService.emitReconnect("broker-1", reconnectTs);

      const obs1 = coord.getObservabilitySnapshot("s-broker-1")!;
      const obs2 = coord.getObservabilitySnapshot("s-broker-2")!;

      assert.equal(resubCalls, 1);
      assert.equal(obs1.quoteFreshness, "WAITING_FOR_QUOTES");
      assert.ok(obs1.quoteFreshnessReason.includes("reconnected"));
      // #13: Locked contracts preserved unchanged
      assert.equal(obs1.lockedStrike, 24000);
      assert.equal(obs1.ceContract?.token, "CE_24000");
      // #10: Unrelated broker-2 unaffected
      assert.equal((coord as any).entries.get("s-broker-2").minAcceptedQuoteTimestampMs, null);
      assert.equal(obs2.lockedStrike, 24000);

      // #11: Pre-reconnect stale quote cannot pass quote validation
      const snapPre = (coord as any).buildValidatedSnapshotForEvent(
        (coord as any).entries.get("s-broker-1"),
        {
          strategyId: "s-broker-1",
          seq: 1,
          kind: "TICK",
          eventTimestampMs: t("09:25:01"),
          triggerToken: "CE_24000",
          capturedUnderlyingQuote: null,
          capturedCeQuote: {
            token: "CE_24000",
            exchange: "NFO",
            ltp: 130,
            exchangeTimestamp: t("09:24:59"),
            receivedAt: t("09:24:59"),
          },
          capturedPeQuote: {
            token: "PE_24000",
            exchange: "NFO",
            ltp: 130,
            exchangeTimestamp: t("09:24:59"),
            receivedAt: t("09:24:59"),
          },
          combinedPremium: 260,
        },
      );
      assert.equal(snapPre.cePrice, null);
      assert.equal(snapPre.pePrice, null);

      // #12: Fresh post-reconnect quotes resume normal monitoring
      const snapPost = (coord as any).buildValidatedSnapshotForEvent(
        (coord as any).entries.get("s-broker-1"),
        {
          strategyId: "s-broker-1",
          seq: 2,
          kind: "TICK",
          eventTimestampMs: t("09:25:02"),
          triggerToken: "CE_24000",
          capturedUnderlyingQuote: null,
          capturedCeQuote: {
            token: "CE_24000",
            exchange: "NFO",
            ltp: 130,
            exchangeTimestamp: t("09:25:02"),
            receivedAt: t("09:25:02"),
          },
          capturedPeQuote: {
            token: "PE_24000",
            exchange: "NFO",
            ltp: 130,
            exchangeTimestamp: t("09:25:02"),
            receivedAt: t("09:25:02"),
          },
          combinedPremium: 260,
        },
      );
      assert.equal(snapPost.cePrice, 130);
      assert.equal(snapPost.pePrice, 130);

      // #14: Shutdown cleans up reconnect listener
      coord.shutdown();
      assert.equal((coord as any).unsubscribeReconnect, null);
      const beforeResub = resubCalls;
      await liveMarketDataService.emitReconnect("broker-1", t("09:26:00"));
      assert.equal(resubCalls, beforeResub);
    } finally {
      coord.shutdown();
      (liveMarketDataService as any).subscribe = origSubscribe;
      (liveMarketDataService as any).unsubscribe = origUnsubscribe;
      (liveMarketDataService as any).resubscribe = origResubscribe;
    }
  });
});

describe("Phase 9.1.1 — Reset Lifecycle & Concurrency Protection (#15–#24)", () => {
  it("covers reset unregister, subscription release, timer/queue invalidation, open-pos & same-day completed rejection, failed tx safety, stale init guard, and concurrent start generation guard", async () => {
    const config = makeConfig("Reset Full");
    const strategyId = "s-reset-full";

    let rowStatus: "RUNNING" | "STOPPED" = "RUNNING";
    let rowState: any = createInitialStraddleState(TRADING_DATE);
    let openPositionRow: any = null;
    let failResetUpdate = false;

    const fakeDb: any = {
      strategy: {
        findUnique: async () => ({
          id: strategyId,
          userId: "u1",
          brokerAccountId: "b1",
          name: config.name,
          symbol: config.symbol,
          strategyType: "STRADDLE_AVERAGING",
          instrumentType: "OPTION",
          mode: "PAPER",
          status: rowStatus,
          rules: config.rules,
          trade: config.trade,
          risk: {},
          state: rowState,
          lastTriggeredAt: null,
        }),
        findFirst: async () => fakeDb.strategy.findUnique(),
        update: async ({ data }: any) => {
          if (failResetUpdate) throw new Error("Simulated DB commit failure");
          if (data.status) rowStatus = data.status;
          if (data.state !== undefined) rowState = data.state;
          return fakeDb.strategy.findUnique();
        },
      },
      paperPosition: {
        findFirst: async () => openPositionRow,
      },
      strategyLog: {
        create: async () => ({ id: "log-1" }),
      },
      $queryRaw: async () => [],
      $transaction: async (fn: any) => fn(fakeDb),
    };

    const fakeApp = { db: fakeDb, log: { warn: () => {}, error: () => {} } } as any;
    const svc = new StrategyService(fakeApp, fakeDb);

    let subCount = 0;
    const origSub = (straddleLiveCoordinator as any).marketData.subscribe;
    const origUnsub = (straddleLiveCoordinator as any).marketData.unsubscribe;
    (straddleLiveCoordinator as any).marketData.subscribe = () => {
      subCount++;
    };
    (straddleLiveCoordinator as any).marketData.unsubscribe = () => {
      subCount--;
    };

    try {
      await straddleLiveCoordinator.registerStrategy({
        app: fakeApp,
        userId: "u1",
        strategyId,
        brokerAccountId: "b1",
        config,
        initialState: rowState,
      });
      assert.equal(subCount, 1);

      // #20: Reset with open position is rejected and keeps coordinator active
      openPositionRow = { id: "pos-ce", status: "OPEN" };
      await assert.rejects(
        () => svc.reset("u1", strategyId),
        (err: any) => err.code === "STRATEGY_RESET_OPEN_POSITIONS_NOT_ALLOWED",
      );
      assert.ok(straddleLiveCoordinator.getObservabilitySnapshot(strategyId) !== null);
      openPositionRow = null;

      // #21: Failed reset transaction does NOT unregister an active strategy
      failResetUpdate = true;
      await assert.rejects(() => svc.reset("u1", strategyId), /Simulated DB commit failure/);
      assert.ok(straddleLiveCoordinator.getObservabilitySnapshot(strategyId) !== null);
      assert.equal(subCount, 1);
      failResetUpdate = false;

      // #15, #16, #17, #18: Successful reset unregisters coordinator, releases subscriptions, stops timers/queue
      await svc.reset("u1", strategyId);
      assert.equal(rowStatus, "STOPPED");
      assert.deepEqual(rowState, {});
      assert.equal(straddleLiveCoordinator.getObservabilitySnapshot(strategyId), null);
      assert.equal(subCount, 0);
      straddleLiveCoordinator.onTimerTick(t("09:20:05"));
      assert.equal(straddleLiveCoordinator.getObservabilitySnapshot(strategyId), null);

      // #19: Old async initialization cannot restore state after reset (status === STOPPED)
      const paperEnv = new PaperStraddleExecutionEnvironment({
        db: fakeDb,
        userId: "u1",
        strategyId,
        getMarketSnapshot: async () => ({ timestampMs: t("09:20:05") }),
        getOptionContracts: async () => [],
      });
      await paperEnv.lockContracts({
        tradingDate: TRADING_DATE,
        contracts: {
          strike: 24000,
          expiry: "18JUN2026",
          lotSize: 75,
          ce: { token: "CE_24000", symbol: "NIFTY18JUN2624000CE", optionType: "CE" },
          pe: { token: "PE_24000", symbol: "NIFTY18JUN2624000PE", optionType: "PE" },
        },
        timestampMs: t("09:20:05"),
      });
      assert.deepEqual(rowState, {});

      // #23: Concurrent reset vs start — stale pre-reset generation cannot remove newer registration
      rowStatus = "RUNNING";
      await straddleLiveCoordinator.registerStrategy({
        app: fakeApp,
        userId: "u1",
        strategyId,
        brokerAccountId: "b1",
        config,
        initialState: createInitialStraddleState(TRADING_DATE),
      });
      const oldGen = straddleLiveCoordinator.getRegistrationGeneration(strategyId);
      // Simulate newer start registering generation + 1
      straddleLiveCoordinator.unregisterStrategy(strategyId, oldGen);
      await straddleLiveCoordinator.registerStrategy({
        app: fakeApp,
        userId: "u1",
        strategyId,
        brokerAccountId: "b1",
        config,
        initialState: createInitialStraddleState(TRADING_DATE),
      });
      const newGen = straddleLiveCoordinator.getRegistrationGeneration(strategyId);
      assert.ok(newGen > oldGen);
      // Stale unregister with oldGen must NOT remove newGen
      straddleLiveCoordinator.unregisterStrategy(strategyId, oldGen);
      assert.ok(straddleLiveCoordinator.getObservabilitySnapshot(strategyId) !== null);
      straddleLiveCoordinator.unregisterStrategy(strategyId, newGen);

      // #24: Reset cannot bypass same-day completed-cycle restrictions
      const todayIst = getIstTradingDate(Date.now());
      rowStatus = "STOPPED";
      rowState = {
        ...createInitialStraddleState(todayIst),
        phase: "COMPLETED",
        exitReason: "TARGET",
      };
      await assert.rejects(
        () => svc.reset("u1", strategyId),
        (err: any) => err.code === "STRATEGY_RESET_COMPLETED_CYCLE_NOT_ALLOWED",
      );
    } finally {
      straddleLiveCoordinator.unregisterStrategy(strategyId);
      (straddleLiveCoordinator as any).marketData.subscribe = origSub;
      (straddleLiveCoordinator as any).marketData.unsubscribe = origUnsub;
    }
  });
});
