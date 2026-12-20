/**
 * Phase 9.1 Audit — Preserved Failing Regression Tests for Confirmed High-Severity Defects.
 *
 * Per Phase 9.1 §15 ("Report critical or high-severity execution defects before modifying
 * execution logic. If a critical or high-severity defect is discovered, preserve the failing
 * regression test and report the issue for architect review"):
 *
 * These tests reproduce two confirmed HIGH-severity lifecycle/subscription defects in
 * production backend code without modifying backend execution logic prior to architect sign-off.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { LiveTickStore } from "../../../../market-data/live/live-tick.store.js";
import { createInitialStraddleState } from "./engine.js";
import { validateStraddleAveragingConfig } from "./config.js";
import { StraddleLiveCoordinator } from "./live-coordinator.js";
import { StrategyService } from "../../../service.js";
import { straddleLiveCoordinator } from "./live-coordinator.js";

describe("Phase 9.1 — Confirmed HIGH-Severity Defect Regressions", () => {
  it("[DEFECT-H1] handleBrokerReconnect must NOT inflate market-data subscription refcount or leak subscriptions on stop", async () => {
    const tickStore = new LiveTickStore();
    const refCounts = new Map<string, number>();

    const mockMarketData = {
      start: async () => ({ success: true }),
      subscribe: (_u: string, _b: string, groups: any[]) => {
        for (const g of groups) {
          for (const t of g.tokens) {
            const k = `${g.exchangeType}:${t}`;
            refCounts.set(k, (refCounts.get(k) ?? 0) + 1);
          }
        }
      },
      unsubscribe: (_u: string, _b: string, groups: any[]) => {
        for (const g of groups) {
          for (const t of g.tokens) {
            const k = `${g.exchangeType}:${t}`;
            const cur = refCounts.get(k) ?? 0;
            if (cur <= 1) refCounts.delete(k);
            else refCounts.set(k, cur - 1);
          }
        }
      },
    };

    const coord = new StraddleLiveCoordinator({
      tickStore,
      marketData: mockMarketData,
      isLivePaperEnabled: () => true,
    });

    const config = validateStraddleAveragingConfig({
      name: "Reconnect Audit",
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

    const app = { db: {}, log: { warn: () => {}, error: () => {} } } as any;
    await coord.registerStrategy({
      app,
      userId: "u1",
      strategyId: "s1",
      brokerAccountId: "b1",
      config,
      initialState: createInitialStraddleState("2026-06-15"),
    });

    assert.equal(refCounts.get("1:99926000"), 1);

    // Simulate broker WebSocket reconnect while session still holds refcount = 1
    await coord.handleBrokerReconnect("b1", Date.now());

    // Now unregister strategy (e.g., user stops or cycle completes)
    coord.unregisterStrategy("s1");

    // Expected: all subscriptions cleanly released (refcount === 0 / deleted).
    // Actual (DEFECT-H1): refcount inflated to 2 on reconnect, so unregister leaves 1 leaked!
    assert.equal(
      refCounts.get("1:99926000") ?? 0,
      0,
      "Subscription refcount leaked after reconnect + unregister",
    );
    coord.shutdown();
  });

  it("[DEFECT-H3] StrategyService.reset() on a RUNNING STRADDLE_AVERAGING strategy must unregister it from straddleLiveCoordinator", async () => {
    const strategyId = "audit-reset-strat";
    const config = validateStraddleAveragingConfig({
      name: "Reset Audit",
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

    const fakeStrategyRow = {
      id: strategyId,
      userId: "u1",
      brokerAccountId: "b1",
      name: "Reset Audit",
      symbol: "NIFTY",
      strategyType: "STRADDLE_AVERAGING",
      instrumentType: "OPTION",
      mode: "PAPER",
      status: "RUNNING",
      rules: config.rules,
      trade: config.trade,
      risk: {},
      state: createInitialStraddleState("2026-06-15"),
      lastTriggeredAt: null,
    };

    const fakeDb: any = {
      strategy: {
        findUnique: async () => fakeStrategyRow,
        findFirst: async () => fakeStrategyRow,
        update: async () => ({ ...fakeStrategyRow, status: "STOPPED", state: {} }),
      },
      paperPosition: {
        findFirst: async () => null,
      },
      strategyLog: {
        create: async () => ({ id: "log1" }),
      },
      $queryRaw: async () => [],
      $transaction: async (fn: any) => fn(fakeDb),
    };

    const fakeApp = { db: fakeDb, log: { warn: () => {}, error: () => {} } } as any;

    // Register strategy in the live coordinator singleton (skip marketData side effect via try/catch)
    const origSubscribe = (straddleLiveCoordinator as any).marketData.subscribe;
    const origUnsubscribe = (straddleLiveCoordinator as any).marketData.unsubscribe;
    (straddleLiveCoordinator as any).marketData.subscribe = () => {};
    (straddleLiveCoordinator as any).marketData.unsubscribe = () => {};

    try {
      await straddleLiveCoordinator.registerStrategy({
        app: fakeApp,
        userId: "u1",
        strategyId,
        brokerAccountId: "b1",
        config,
        initialState: createInitialStraddleState("2026-06-15"),
      });

      assert.ok(straddleLiveCoordinator.getObservabilitySnapshot(strategyId) !== null);

      const svc = new StrategyService(fakeApp, fakeDb);
      await svc.reset("u1", strategyId);

      // Expected: coordinator entry unregistered after reset() stops and clears strategy.
      // Actual (DEFECT-H3): coordinator still holds the strategy in memory!
      assert.equal(
        straddleLiveCoordinator.getObservabilitySnapshot(strategyId),
        null,
        "StrategyService.reset() left STRADDLE_AVERAGING registered in straddleLiveCoordinator",
      );
    } finally {
      straddleLiveCoordinator.unregisterStrategy(strategyId);
      (straddleLiveCoordinator as any).marketData.subscribe = origSubscribe;
      (straddleLiveCoordinator as any).marketData.unsubscribe = origUnsubscribe;
    }
  });
});
