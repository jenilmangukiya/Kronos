import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildStraddleChartModel,
  buildStraddleEntryHistory,
  buildStraddleLiveViewModel,
  buildStraddleReplayViewModel,
  formatInrAmount,
  formatPoints,
  groupPairedOrders,
  resolveStraddlePhasePresentation,
} from "./utils";
import type {
  StraddleRawEntryRecord,
  StraddleReplayObservabilityPayload,
} from "./types";

const baseStrategy = {
  id: "strat-1",
  name: "NIFTY Straddle Averaging",
  symbol: "NIFTY",
  strategyType: "STRADDLE_AVERAGING",
  mode: "PAPER",
  status: "STOPPED",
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
};

const t = (hhmm: string) => new Date(`2026-06-15T${hhmm}:00+05:30`).getTime();

const fixtureEntries: StraddleRawEntryRecord[] = [
  {
    entryNumber: 1,
    executionId: "exec-buy-1",
    executedAtMs: t("09:22"),
    lotsPerLeg: 1,
    qtyPerLeg: 75,
    cePrice: 130,
    pePrice: 130,
    combinedPrice: 260,
  },
  {
    entryNumber: 2,
    executionId: "exec-buy-2",
    executedAtMs: t("09:25"),
    lotsPerLeg: 2,
    qtyPerLeg: 150,
    cePrice: 120,
    pePrice: 120,
    combinedPrice: 240,
  },
  {
    entryNumber: 3,
    executionId: "exec-buy-3",
    executedAtMs: t("09:28"),
    lotsPerLeg: 4,
    qtyPerLeg: 300,
    cePrice: 110,
    pePrice: 110,
    combinedPrice: 220,
  },
  {
    entryNumber: 4,
    executionId: "exec-buy-4",
    executedAtMs: t("09:31"),
    lotsPerLeg: 8,
    qtyPerLeg: 600,
    cePrice: 100,
    pePrice: 100,
    combinedPrice: 200,
  },
];

describe("monitor/utils — Entry history historical precision", () => {
  it("computes historical weighted average and exit target immediately after each entry", () => {
    const rows = buildStraddleEntryHistory(fixtureEntries, {
      singleEntryTarget: 50,
      averagedEntryTarget: 10,
    });

    assert.equal(rows.length, 4);

    // Entry 1: 1 lot (75), combined 260 -> single-entry target = 260 + 50 = 310
    assert.equal(rows[0]!.cumulativeLotsPerLeg, 1);
    assert.equal(rows[0]!.cumulativeQtyPerLeg, 75);
    assert.equal(rows[0]!.weightedAvgAfterEntry, 260);
    assert.equal(rows[0]!.exitTargetAfterEntry, 310);

    // Entry 2: +2 lots (cum 3 = 225) -> (260*1 + 240*2)/3 = 246.6666666667, target = 256.6666666667
    assert.equal(rows[1]!.cumulativeLotsPerLeg, 3);
    assert.ok(Math.abs(rows[1]!.weightedAvgAfterEntry - 740 / 3) < 1e-9);
    assert.ok(Math.abs(rows[1]!.exitTargetAfterEntry - (740 / 3 + 10)) < 1e-9);

    // Entry 3: +4 lots (cum 7 = 525) -> (260*1 + 240*2 + 220*4)/7 = 1620/7 = 231.4285714286
    assert.equal(rows[2]!.cumulativeLotsPerLeg, 7);
    assert.ok(Math.abs(rows[2]!.weightedAvgAfterEntry - 1620 / 7) < 1e-9);
    assert.ok(Math.abs(rows[2]!.exitTargetAfterEntry - (1620 / 7 + 10)) < 1e-9);

    // Entry 4: +8 lots (cum 15 = 1125) -> 3220/15 = 214.6666666667, target = 224.6666666667
    assert.equal(rows[3]!.cumulativeLotsPerLeg, 15);
    assert.equal(rows[3]!.cumulativeQtyPerLeg, 1125);
    assert.ok(Math.abs(rows[3]!.weightedAvgAfterEntry - 3220 / 15) < 1e-9);
    assert.ok(Math.abs(rows[3]!.exitTargetAfterEntry - (3220 / 15 + 10)) < 1e-9);
  });
});

describe("monitor/utils — Chart correctness & no future leakage", () => {
  it("never reveals future replay points, never applies weighted avg before Entry 1, and emits one paired marker per execution", () => {
    const history = buildStraddleEntryHistory(fixtureEntries.slice(0, 2), {
      singleEntryTarget: 50,
      averagedEntryTarget: 10,
    });

    const points = [
      { timestampMs: t("09:20"), cePrice: 140, pePrice: 140, combinedPremium: 280 },
      { timestampMs: t("09:21"), cePrice: 135, pePrice: 135, combinedPremium: 270 },
      { timestampMs: t("09:22"), cePrice: 130, pePrice: 130, combinedPremium: 260 },
      { timestampMs: t("09:25"), cePrice: 120, pePrice: 120, combinedPremium: 240 },
      // Future point beyond virtualCutoffMs (09:25) — must be excluded!
      { timestampMs: t("09:30"), cePrice: 150, pePrice: 150, combinedPremium: 300 },
    ];

    const chart = buildStraddleChartModel({
      sessionKey: "replay:rep_1",
      isReplay: true,
      points,
      entryHistory: history,
      exitSummary: null,
      initialObservationRef: 280,
      nextPurchaseThreshold: 220,
      additionalPurchasesDisabled: false,
      isCompleted: false,
      virtualCutoffMs: t("09:25"),
      squareOffTimeSec: Math.floor(t("15:15") / 1000),
      hasLimitedHistory: false,
    });

    // Future 09:30 point excluded
    assert.equal(chart.combinedPoints.length, 4);
    assert.equal(
      chart.combinedPoints[chart.combinedPoints.length - 1]!.timeSec,
      Math.floor(t("09:25") / 1000),
    );

    // Weighted avg & exit target MUST NOT exist at 09:20 or 09:21 (before Entry 1 at 09:22)
    assert.equal(chart.weightedAvgStepPoints.length, 2);
    assert.equal(chart.weightedAvgStepPoints[0]!.timeSec, Math.floor(t("09:22") / 1000));
    assert.equal(chart.weightedAvgStepPoints[0]!.value, 260);
    assert.equal(chart.exitTargetStepPoints[0]!.value, 310);

    // At 09:25 (Entry 2), step transitions to 740/3 and 740/3 + 10
    assert.ok(Math.abs(chart.weightedAvgStepPoints[1]!.value - 740 / 3) < 1e-9);
    assert.ok(Math.abs(chart.exitTargetStepPoints[1]!.value - (740 / 3 + 10)) < 1e-9);

    // One paired marker per buy execution (2 total, not 4 leg markers)
    assert.equal(chart.markers.length, 2);
    assert.ok(chart.markers[0]!.text.includes("Buy #1 (1L) @ 260.00"));
    assert.ok(chart.markers[1]!.text.includes("Buy #2 (2L) @ 240.00"));
  });
});

describe("monitor/utils — Controlled Fixture Verification (Section 19)", () => {
  it("renders exact controlled replay fixture metrics (1/2/4/8 = 15 lots, avg 214.6667, target 224.6667, exit 225, 10 orders, PnL ₹11,625)", () => {
    const orders = [
      // 8 BUY orders (4 paired buys) + 2 SELL orders (1 paired exit) = 10 total orders
      ...fixtureEntries.flatMap((e) => [
        {
          id: `o-ce-${e.entryNumber}`,
          executionId: e.executionId,
          token: "CE_24000",
          symbol: "NIFTY18JUN2624000CE",
          side: "BUY" as const,
          quantity: e.qtyPerLeg,
          price: e.cePrice,
          timestampMs: e.executedAtMs,
        },
        {
          id: `o-pe-${e.entryNumber}`,
          executionId: e.executionId,
          token: "PE_24000",
          symbol: "NIFTY18JUN2624000PE",
          side: "BUY" as const,
          quantity: e.qtyPerLeg,
          price: e.pePrice,
          timestampMs: e.executedAtMs,
        },
      ]),
      {
        id: "o-ce-exit",
        executionId: "exec-exit-1",
        token: "CE_24000",
        symbol: "NIFTY18JUN2624000CE",
        side: "SELL" as const,
        quantity: 1125,
        price: 112.5,
        timestampMs: t("09:40"),
      },
      {
        id: "o-pe-exit",
        executionId: "exec-exit-1",
        token: "PE_24000",
        symbol: "NIFTY18JUN2624000PE",
        side: "SELL" as const,
        quantity: 1125,
        price: 112.5,
        timestampMs: t("09:40"),
      },
    ];

    const obs: StraddleReplayObservabilityPayload = {
      replayDate: "2026-06-15",
      selectedExpiry: "18JUN2026",
      historicalResolution: "1m_CANDLE_OPEN_AND_COMPLETED_CLOSE",
      virtualTimestampMs: t("09:40"),
      speed: 10,
      completionStatus: "COMPLETED",
      delayedEodExit: false,
      phase: "COMPLETED",
      lockedStrike: 24000,
      lotSize: 75,
      ceContract: { token: "CE_24000", symbol: "NIFTY18JUN2624000CE" },
      peContract: { token: "PE_24000", symbol: "NIFTY18JUN2624000PE" },
      currentCePrice: 112.5,
      currentPePrice: 112.5,
      combinedPremium: 225,
      initialCombinedPremium: 280,
      observationReference: 200,
      nextEntryThreshold: 180,
      entriesCount: 4,
      doublingsUsed: 3,
      totalLotsPerLeg: 15,
      totalQtyPerLeg: 1125,
      weightedAvgCombinedEntry: 3220 / 15,
      exitTarget: 3220 / 15 + 10,
      entries: fixtureEntries,
      exitSummary: {
        executionId: "exec-exit-1",
        exitReason: "TARGET",
        executedAtMs: t("09:40"),
        cePrice: 112.5,
        pePrice: 112.5,
        combinedPrice: 225,
        qtyPerLeg: 1125,
        totalRealizedPnl: 11625,
      },
      orders,
      premiumSeries: [
        { timestampMs: t("09:20"), cePrice: 140, pePrice: 140, combinedPremium: 280 },
        { timestampMs: t("09:22"), cePrice: 130, pePrice: 130, combinedPremium: 260 },
        { timestampMs: t("09:25"), cePrice: 120, pePrice: 120, combinedPremium: 240 },
        { timestampMs: t("09:28"), cePrice: 110, pePrice: 110, combinedPremium: 220 },
        { timestampMs: t("09:31"), cePrice: 100, pePrice: 100, combinedPremium: 200 },
        { timestampMs: t("09:40"), cePrice: 112.5, pePrice: 112.5, combinedPremium: 225 },
      ],
      realizedPnl: 11625,
      unrealizedPnl: 0,
      exitReason: "TARGET",
      dataQuality: {
        resolution: "1m_CANDLE_OPEN_AND_COMPLETED_CLOSE",
        totalLogicalEvents: 21,
        evaluatedEvents: 21,
        missingOptionEvents: 0,
        duplicateCandlesRemoved: 0,
        outOfOrderCandlesDetected: false,
        invalidCandlesDropped: 0,
        warnings: [],
      },
    };

    const vm = buildStraddleReplayViewModel({
      strategy: baseStrategy,
      replaySession: {
        id: "rep_fixture",
        isRunning: false,
        speed: 10,
        currentIndex: 20,
        totalCandles: 21,
        expiry: "18JUN2026",
        positions: [
          {
            id: "p-ce",
            symbol: "NIFTY18JUN2624000CE",
            token: "CE_24000",
            quantity: 1125,
            entryPrice: 1610 / 15,
            currentPrice: 112.5,
            status: "CLOSED",
            realizedPnl: 5812.5,
            pnl: 5812.5,
          },
          {
            id: "p-pe",
            symbol: "NIFTY18JUN2624000PE",
            token: "PE_24000",
            quantity: 1125,
            entryPrice: 1610 / 15,
            currentPrice: 112.5,
            status: "CLOSED",
            realizedPnl: 5812.5,
            pnl: 5812.5,
          },
        ],
        logs: [],
        straddleReplay: obs,
      },
      livePaperEnabled: false,
    });

    assert.equal(vm.source, "REPLAY");
    assert.equal(vm.initialCombinedPremium, 280);
    assert.equal(vm.entriesCount, 4);
    assert.equal(vm.doublingsUsed, 3);
    assert.equal(vm.currentLotsPerLeg, 15);
    assert.equal(vm.currentQtyPerLeg, 1125);
    assert.equal(vm.lotSize, 75);
    assert.ok(Math.abs(vm.weightedAvgCombinedEntry! - 214.6666666667) < 1e-6);
    assert.ok(Math.abs(vm.exitTarget! - 224.6666666667) < 1e-6);
    assert.equal(vm.realizedPnl, 11625);
    assert.equal(vm.unrealizedPnl, 0);
    assert.equal(vm.totalPnl, 11625);
    assert.equal(vm.additionalPurchasesDisabled, true);
    assert.equal(vm.nextPurchaseThreshold, null); // disabled after completion
    assert.equal(vm.pairedOrders.length, 5); // 4 paired buys + 1 paired exit
    assert.equal(vm.chart.markers.length, 5); // 4 buy markers + 1 exit marker
    assert.equal(vm.replaySummary?.totalBuyOrders, 8);
    assert.equal(vm.replaySummary?.totalSellOrders, 2);
    assert.equal(vm.replaySummary?.remainingOpenPositionsCount, 0);
    assert.equal(vm.replaySummary?.actualExitCombinedPremium, 225);
    assert.equal(vm.replaySummary?.outcomeLabel, "Successful Target Exit");
    assert.equal(vm.livePaperEnabled, false);
  });
});

describe("monitor/utils — Live ViewModel, Stopped Replay, Phases & Formatters", () => {
  it("preserves negative P&L, never displays missing prices as zero, and keeps live activation guard OFF", () => {
    const vm = buildStraddleLiveViewModel({
      strategy: { ...baseStrategy, status: "RUNNING" },
      runtimeStatus: {
        straddleLivePaperEnabled: false,
        straddleObservability: {
          strategyId: "strat-1",
          active: true,
          livePaperEnabled: false,
          phase: "POSITION_OPEN",
          lockedStrike: 24000,
          lotSize: 75,
          selectedExpiry: "18JUN2026",
          ceContract: { token: "CE_24000", symbol: "NIFTY18JUN2624000CE" },
          peContract: { token: "PE_24000", symbol: "NIFTY18JUN2624000PE" },
          cePrice: null,
          pePrice: null,
          combinedPremium: null,
          initialCombinedPremium: 280,
          observationReference: 260,
          nextEntryThreshold: 240,
          entriesCount: 1,
          doublingsUsed: 0,
          totalLotsPerLeg: 1,
          totalQtyPerLeg: 75,
          weightedAvgCombinedEntry: 260,
          exitTarget: 310,
          quoteFreshness: "STALE_QUOTE",
          quoteFreshnessReason: "CE quote stale",
          subscribedTokens: [],
          queueDepth: 0,
          processingLagMs: 0,
          degraded: false,
          degradedReason: null,
          pendingExit: false,
          recoveryRequired: false,
        },
      },
      positions: [
        {
          id: "live-ce",
          strategyId: "strat-1",
          symbol: "NIFTY18JUN2624000CE",
          token: "CE_24000",
          quantity: 75,
          avgPrice: 130,
          ltp: 120,
          status: "OPEN",
          unrealizedPnl: -750,
          realizedPnl: 0,
          totalPnl: -750,
        },
        {
          id: "live-pe",
          strategyId: "strat-1",
          symbol: "NIFTY18JUN2624000PE",
          token: "PE_24000",
          quantity: 75,
          avgPrice: 130,
          ltp: 120,
          status: "OPEN",
          unrealizedPnl: -750,
          realizedPnl: 0,
          totalPnl: -750,
        },
      ],
      orders: [],
      logs: [],
      livePremiumHistory: [],
      realtimeConnected: true,
    });

    assert.equal(vm.currentCePrice, null);
    assert.equal(formatPoints(vm.currentCePrice), "—");
    assert.equal(vm.isQuoteStaleOrMissing, true);
    assert.equal(vm.unrealizedPnl, -1500);
    assert.equal(formatInrAmount(vm.unrealizedPnl), "-₹1,500.00");
    assert.equal(vm.livePaperEnabled, false);
  });

  it("classifies manually stopped replay with open positions accurately (not as completed exit)", () => {
    const phase = resolveStraddlePhasePresentation({
      source: "REPLAY",
      strategyStatus: "STOPPED",
      rawPhase: "POSITION_OPEN",
      lockedStrike: 24000,
      quoteFreshness: "HISTORICAL_1M",
      doublingsUsed: 1,
      maxDoublings: 3,
      entriesCount: 2,
      pendingExit: false,
      recoveryRequired: false,
      degraded: false,
      completionStatus: "STOPPED_MANUALLY",
    });

    assert.equal(phase.label, "Replay Stopped");
    assert.equal(phase.variant, "warning");
  });

  it("groups paired CE and PE orders by executionId and safely formats invalid numbers", () => {
    const groups = groupPairedOrders(
      [
        {
          id: "1",
          executionId: "exec-1",
          token: "CE_1",
          symbol: "NIFTY24000CE",
          side: "BUY",
          quantity: 75,
          price: 130,
          timestampMs: t("09:22"),
        },
        {
          id: "2",
          executionId: "exec-1",
          token: "PE_1",
          symbol: "NIFTY24000PE",
          side: "BUY",
          quantity: 75,
          price: 130,
          timestampMs: t("09:22"),
        },
      ],
      "CE_1",
      "PE_1",
    );
    assert.equal(groups.length, 1);
    assert.equal(groups[0]!.combinedPrice, 260);
    assert.equal(formatPoints(Number.NaN), "—");
    assert.equal(formatPoints(Number.POSITIVE_INFINITY), "—");
    assert.equal(formatInrAmount(undefined), "—");
  });
});
