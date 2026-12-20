import { describe, it } from "node:test";
import assert from "node:assert/strict";

import path from "node:path";
import { pathToFileURL } from "node:url";

import type {
  ReplayCandle,
  ReplaySession,
} from "../../../../market-replay/replay.types.js";
import { validateStraddleAveragingConfig } from "./config.js";
import {
  runStraddleReplaySession,
  type StraddleReplayObservability,
} from "./replay-runner.js";
import type {
  OptionContractCandidate,
  StraddleAveragingConfig,
} from "./types.js";

// Load actual frontend utilities at runtime (keeps apps/api tsc rootDir clean while
// still executing the real frontend buildStraddlePayloads & buildStraddleReplayViewModel).
const frontendStraddleDir = path.resolve(
  process.cwd(),
  "apps/frontend/src/modules/Strategies/strategyTypes/straddleAveraging",
);
const loadFrontendUtils = async () => {
  const [formUtils, monitorUtils] = await Promise.all([
    import(pathToFileURL(path.join(frontendStraddleDir, "straddleAveraging.utils.ts")).href),
    import(pathToFileURL(path.join(frontendStraddleDir, "monitor/utils.ts")).href),
  ]);
  return {
    buildStraddlePayloads: formUtils.buildStraddlePayloads as (form: any) => any,
    buildStraddleReplayViewModel: monitorUtils.buildStraddleReplayViewModel as (p: any) => any,
  };
};

/**
 * 100% INDEPENDENT REFERENCE CALCULATOR (Phase 9.1 §9).
 * Does NOT import any calculation, threshold, averaging, or target functions
 * from production `engine.ts`. Written strictly from the 29 authoritative rules.
 */
interface ReferenceParams {
  lotSize: number;
  entryDrop: number;
  initialLots: number;
  multiplier: number;
  maxDoublings: number;
  singleTarget: number;
  averagedTarget: number;
  squareOffHHMM: string;
  initialCombined: number;
  /** Sequential bar-close events: [HH:MM (virtual close time), ceClose | null, peClose | null] */
  events: Array<[string, number | null, number | null]>;
}

interface ReferenceOutcome {
  initialCombined: number;
  entries: Array<{
    entryNumber: number;
    lotsPerLeg: number;
    qtyPerLeg: number;
    combinedPrice: number;
  }>;
  totalLotsPerLeg: number;
  totalQtyPerLeg: number;
  weightedAverage: number | null;
  exitTarget: number | null;
  exitCombined: number | null;
  exitReason: string | null;
  totalOrders: number;
  grossRealizedPnl: number;
  remainingOpenPositions: number;
  completed: boolean;
}

function toMins(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h! * 60 + m!;
}

function simulateReferenceStraddle(p: ReferenceParams): ReferenceOutcome {
  const eps = 1e-9;
  const squareOffMins = toMins(p.squareOffHHMM);

  let obsRef = p.initialCombined;
  const entries: ReferenceOutcome["entries"] = [];
  let totalLots = 0;
  let totalQty = 0;
  let totalCost = 0;
  let exitCombined: number | null = null;
  let exitReason: string | null = null;
  let grossRealizedPnl = 0;
  let completed = false;
  let totalOrders = 0;

  for (const [hhmm, ce, pe] of p.events) {
    if (completed) break;
    const mins = toMins(hhmm);

    if (mins >= squareOffMins) {
      if (entries.length === 0) {
        completed = true;
        exitReason = "NO_ENTRY_EOD";
        break;
      }
      if (ce !== null && pe !== null) {
        const combined = ce + pe;
        const wAvg = totalCost / totalQty;
        grossRealizedPnl = (combined - wAvg) * totalQty;
        exitCombined = combined;
        exitReason = "EOD_SQUARE_OFF";
        totalOrders += 2;
        completed = true;
        break;
      }
      // Missing price at square-off: do NOT fabricate fill
      continue;
    }

    if (ce === null || pe === null) continue;
    const combined = ce + pe;

    // 1. Check exit target if positions open
    if (entries.length > 0) {
      const wAvg = totalCost / totalQty;
      const target =
        entries.length === 1
          ? entries[0]!.combinedPrice + p.singleTarget
          : wAvg + p.averagedTarget;
      if (combined + eps >= target) {
        grossRealizedPnl = (combined - wAvg) * totalQty;
        exitCombined = combined;
        exitReason = "TARGET";
        totalOrders += 2;
        completed = true;
        break;
      }
    }

    // 2. Check entry / averaging (at most ONE buy per event)
    const maxEntries = 1 + p.maxDoublings;
    if (entries.length < maxEntries) {
      const threshold = obsRef - p.entryDrop;
      if (combined <= threshold + eps) {
        const lots =
          entries.length === 0
            ? p.initialLots
            : entries[entries.length - 1]!.lotsPerLeg * p.multiplier;
        const qty = lots * p.lotSize;
        entries.push({
          entryNumber: entries.length + 1,
          lotsPerLeg: lots,
          qtyPerLeg: qty,
          combinedPrice: combined,
        });
        totalLots += lots;
        totalQty += qty;
        totalCost += combined * qty;
        obsRef = combined;
        totalOrders += 2;
      }
    }
  }

  const weightedAverage = totalQty > 0 ? totalCost / totalQty : null;
  const exitTarget =
    entries.length === 0
      ? null
      : entries.length === 1
        ? entries[0]!.combinedPrice + p.singleTarget
        : weightedAverage! + p.averagedTarget;

  return {
    initialCombined: p.initialCombined,
    entries,
    totalLotsPerLeg: totalLots,
    totalQtyPerLeg: totalQty,
    weightedAverage,
    exitTarget,
    exitCombined,
    exitReason,
    totalOrders,
    grossRealizedPnl,
    remainingOpenPositions: entries.length > 0 && !completed ? 2 : 0,
    completed,
  };
}

// Helpers to build replay inputs for Scenarios A-G
const REPLAY_DATE = "2026-06-15";
const EXPIRY = "18JUN2026";

function istEpochSec(hhmm: string): number {
  return Math.floor(new Date(`${REPLAY_DATE}T${hhmm}:00+05:30`).getTime() / 1000);
}

function makeConfig(overrides?: {
  entryDropPoints?: number;
  initialLots?: number;
  quantityMultiplier?: number;
  maxDoublings?: number;
  singleEntryTarget?: number;
  averagedEntryTarget?: number;
  squareOffTime?: string;
}): StraddleAveragingConfig {
  return validateStraddleAveragingConfig({
    name: "Audit Straddle",
    symbol: "NIFTY",
    instrumentType: "OPTION",
    rules: {
      type: "STRADDLE_AVERAGING",
      underlyingToken: "99926000",
      underlyingExchange: "NSE",
      underlyingExchangeType: 1,
      startTime: "09:20",
      squareOffTime: overrides?.squareOffTime ?? "15:15",
      entryDropPoints: overrides?.entryDropPoints ?? 20,
      singleEntryTarget: overrides?.singleEntryTarget ?? 50,
      averagedEntryTarget: overrides?.averagedEntryTarget ?? 10,
    },
    trade: {
      instrumentType: "OPTION",
      exchange: "NFO",
      exchangeType: 2,
      expiry: EXPIRY,
      initialLots: overrides?.initialLots ?? 1,
      quantityMultiplier: overrides?.quantityMultiplier ?? 2,
      maxDoublings: overrides?.maxDoublings ?? 3,
    },
    risk: {},
  });
}

function makeSession(id: string, speed = 10): ReplaySession {
  return {
    id,
    userId: "audit-user",
    strategyId: "audit-strat",
    brokerAccountId: "audit-broker",
    isRunning: true,
    speed,
    currentIndex: 0,
    candles: [],
    logs: [],
    positions: [],
    startedAt: new Date(),
    generation: 0,
    optionCandles: new Map(),
  };
}

function makeContracts(lotSize: number): OptionContractCandidate[] {
  return [
    {
      token: "CE_24000",
      symbol: "NIFTY18JUN2624000CE",
      strike: 24000,
      optionType: "CE",
      expiry: EXPIRY,
      lotSize,
    },
    {
      token: "PE_24000",
      symbol: "NIFTY18JUN2624000PE",
      strike: 24000,
      optionType: "PE",
      expiry: EXPIRY,
      lotSize,
    },
  ];
}

async function runScenarioThroughReplay(params: {
  id: string;
  config: StraddleAveragingConfig;
  lotSize: number;
  initialCombined: number;
  events: Array<[string, number | null, number | null]>;
  speed?: number;
  asyncDelayMs?: number;
}): Promise<{ obs: StraddleReplayObservability; session: ReplaySession }> {
  const startSec = istEpochSec("09:20");
  const initCe = params.initialCombined / 2;
  const initPe = params.initialCombined / 2;

  const uCandles: ReplayCandle[] = [
    { time: startSec, open: 24010, high: 24020, low: 24000, close: 24010 },
  ];
  const ceCandles: ReplayCandle[] = [
    { time: startSec, open: initCe, high: initCe, low: initCe, close: initCe },
  ];
  const peCandles: ReplayCandle[] = [
    { time: startSec, open: initPe, high: initPe, low: initPe, close: initPe },
  ];

  // Each event at virtual close time `hhmm` comes from candle starting at `hhmm - 1m`
  for (const [hhmm, ce, pe] of params.events) {
    const barStartSec = istEpochSec(hhmm) - 60;
    if (barStartSec === startSec) {
      // Update 09:20 bar close (while preserving 09:20 open!)
      if (ce !== null) ceCandles[0]!.close = ce;
      if (pe !== null) peCandles[0]!.close = pe;
      continue;
    }
    uCandles.push({ time: barStartSec, open: 24010, high: 24020, low: 24000, close: 24010 });
    if (ce !== null) {
      ceCandles.push({ time: barStartSec, open: ce, high: ce, low: ce, close: ce });
    }
    if (pe !== null) {
      peCandles.push({ time: barStartSec, open: pe, high: pe, low: pe, close: pe });
    }
  }

  const session = makeSession(params.id, params.speed ?? 10);
  const obs = await runStraddleReplaySession({
    session,
    config: params.config,
    replayDate: REPLAY_DATE,
    selectedExpiry: EXPIRY,
    underlyingCandles: uCandles,
    getOptionContracts: async () => makeContracts(params.lotSize),
    fetchOptionCandles: async ({ token }) =>
      token === "CE_24000" ? ceCandles : peCandles,
    enablePlaybackDelay: false,
    faultHooks: params.asyncDelayMs ? { asyncDelayMs: params.asyncDelayMs } : undefined,
  });

  return { obs, session };
}

function assertMatchesReference(
  obs: StraddleReplayObservability,
  session: ReplaySession,
  ref: ReferenceOutcome,
) {
  assert.equal(obs.initialCombinedPremium, ref.initialCombined);
  assert.equal(obs.entriesCount, ref.entries.length);
  assert.equal(obs.totalLotsPerLeg, ref.totalLotsPerLeg);
  assert.equal(obs.totalQtyPerLeg, ref.totalQtyPerLeg);
  assert.equal(obs.orders.length, ref.totalOrders);
  assert.equal(
    session.positions.filter((p) => p.status === "OPEN").length,
    ref.remainingOpenPositions,
  );
  if (ref.weightedAverage === null) {
    assert.equal(obs.weightedAvgCombinedEntry, null);
  } else {
    assert.ok(
      Math.abs(obs.weightedAvgCombinedEntry! - ref.weightedAverage) < 1e-6,
      `weightedAvg mismatch: got ${obs.weightedAvgCombinedEntry}, expected ${ref.weightedAverage}`,
    );
  }
  if (ref.exitTarget === null) {
    assert.equal(obs.exitTarget, null);
  } else {
    assert.ok(
      Math.abs(obs.exitTarget! - ref.exitTarget) < 1e-6,
      `exitTarget mismatch: got ${obs.exitTarget}, expected ${ref.exitTarget}`,
    );
  }
  assert.ok(
    Math.abs(obs.realizedPnl - ref.grossRealizedPnl) < 1e-6,
    `realizedPnl mismatch: got ${obs.realizedPnl}, expected ${ref.grossRealizedPnl}`,
  );
  assert.equal(obs.exitReason, ref.exitReason);
  for (let i = 0; i < ref.entries.length; i++) {
    assert.equal(obs.entries[i]!.entryNumber, ref.entries[i]!.entryNumber);
    assert.equal(obs.entries[i]!.lotsPerLeg, ref.entries[i]!.lotsPerLeg);
    assert.equal(obs.entries[i]!.qtyPerLeg, ref.entries[i]!.qtyPerLeg);
    assert.equal(obs.entries[i]!.combinedPrice, ref.entries[i]!.combinedPrice);
  }
}

describe("Phase 9.1 — Independent Reference Verification (Scenarios A–G)", () => {
  it("Scenario A: Single purchase at 260 and target exit at 310 (gross profit = 50 * lotSize)", async () => {
    const lotSize = 75;
    const events: Array<[string, number | null, number | null]> = [
      ["09:21", 135, 135], // 270 -> Wait
      ["09:22", 130, 130], // 260 -> Buy 1L
      ["09:23", 150, 150], // 300 -> Wait
      ["09:24", 155, 155], // 310 -> Exit TARGET
    ];
    const ref = simulateReferenceStraddle({
      lotSize,
      entryDrop: 20,
      initialLots: 1,
      multiplier: 2,
      maxDoublings: 3,
      singleTarget: 50,
      averagedTarget: 10,
      squareOffHHMM: "15:15",
      initialCombined: 280,
      events,
    });
    assert.equal(ref.totalOrders, 4);
    assert.equal(ref.grossRealizedPnl, 50 * lotSize);

    const { obs, session } = await runScenarioThroughReplay({
      id: "scen-A",
      config: makeConfig(),
      lotSize,
      initialCombined: 280,
      events,
    });
    assertMatchesReference(obs, session, ref);
  });

  it("Scenario B: Multiple purchases 1/2/4/8, cap at 180, exit at 225 + Frontend Monitor E2E contract check", async () => {
    const lotSize = 75;
    const events: Array<[string, number | null, number | null]> = [
      ["09:21", 130, 130], // 260 -> Buy #1 (1L)
      ["09:22", 120, 120], // 240 -> Buy #2 (2L)
      ["09:23", 110, 110], // 220 -> Buy #3 (4L)
      ["09:24", 100, 100], // 200 -> Buy #4 (8L)
      ["09:25", 90, 90], // 180 -> No 5th buy
      ["09:26", 112.5, 112.5], // 225 -> Exit TARGET
    ];
    const ref = simulateReferenceStraddle({
      lotSize,
      entryDrop: 20,
      initialLots: 1,
      multiplier: 2,
      maxDoublings: 3,
      singleTarget: 50,
      averagedTarget: 10,
      squareOffHHMM: "15:15",
      initialCombined: 280,
      events,
    });
    assert.equal(ref.totalLotsPerLeg, 15);
    assert.equal(ref.totalOrders, 10);
    assert.ok(Math.abs(ref.grossRealizedPnl - 155 * lotSize) < 1e-6);

    // Run across speeds 1x, 100x, and with asyncDelayMs = 5
    const r1 = await runScenarioThroughReplay({
      id: "scen-B-1x",
      config: makeConfig(),
      lotSize,
      initialCombined: 280,
      events,
      speed: 1,
    });
    const r2 = await runScenarioThroughReplay({
      id: "scen-B-100x-delay",
      config: makeConfig(),
      lotSize,
      initialCombined: 280,
      events,
      speed: 100,
      asyncDelayMs: 5,
    });

    assertMatchesReference(r1.obs, r1.session, ref);
    assertMatchesReference(r2.obs, r2.session, ref);

    // Cross-layer Backend -> Frontend Monitor ViewModel verification (real obs, zero mocking!)
    const { buildStraddleReplayViewModel } = await loadFrontendUtils();
    const vm = buildStraddleReplayViewModel({
      strategy: {
        id: "audit-strat",
        name: "Audit Straddle",
        symbol: "NIFTY",
        strategyType: "STRADDLE_AVERAGING",
        mode: "PAPER",
        rules: makeConfig().rules,
        trade: makeConfig().trade,
      },
      replaySession: {
        id: r1.session.id,
        isRunning: r1.session.isRunning,
        speed: r1.session.speed,
        currentIndex: r1.session.currentIndex,
        totalCandles: r1.session.totalCandles,
        currentTime: r1.session.currentTime,
        expiry: r1.session.expiry,
        positions: r1.session.positions,
        logs: r1.session.logs.map((l) => ({
          id: l.id,
          message: l.message,
          createdAt: l.createdAt.toISOString(),
        })),
        straddleReplay: r1.obs as any,
      },
      livePaperEnabled: false,
    });

    assert.equal(vm.entryHistory.length, 4);
    assert.equal(vm.entryHistory[0]!.combinedPremium, 260);
    assert.ok(Math.abs(vm.entryHistory[3]!.weightedAvgAfterEntry - 214.6666666667) < 1e-6);
    assert.ok(Math.abs(vm.entryHistory[3]!.exitTargetAfterEntry - 224.6666666667) < 1e-6);
    assert.equal(vm.replaySummary?.actualExitCombinedPremium, 225);
    assert.ok(vm.replaySummary?.exitTimestampMs !== null);
    assert.ok(Math.abs((vm.replaySummary?.grossRealizedPnl ?? 0) - 11625) < 1e-6);
    assert.equal(vm.chart.markers.length, 5); // 4 buys + 1 exit
  });

  it("Scenario C: Large price gap 280 -> 220 executes only 1 lot/leg and updates ref to 220 (next threshold 200)", async () => {
    const lotSize = 75;
    const events: Array<[string, number | null, number | null]> = [
      ["09:21", 110, 110], // 220 -> ONLY 1 buy (1L), ref becomes 220, next threshold 200
      ["09:22", 105, 105], // 210 -> Wait (> 200)
    ];
    const { obs } = await runScenarioThroughReplay({
      id: "scen-C",
      config: makeConfig(),
      lotSize,
      initialCombined: 280,
      events,
    });
    assert.equal(obs.entriesCount, 1);
    assert.equal(obs.totalLotsPerLeg, 1);
    assert.equal(obs.observationReference, 220);
    assert.equal(obs.nextEntryThreshold, 200);
  });

  it("Scenario D: No purchases completes at square-off with zero orders", async () => {
    const lotSize = 75;
    const events: Array<[string, number | null, number | null]> = [
      ["09:21", 140, 140], // 280
      ["10:00", 135, 135], // 270
      ["15:15", 132, 132], // 264 -> EOD no entry
    ];
    const ref = simulateReferenceStraddle({
      lotSize,
      entryDrop: 20,
      initialLots: 1,
      multiplier: 2,
      maxDoublings: 3,
      singleTarget: 50,
      averagedTarget: 10,
      squareOffHHMM: "15:15",
      initialCombined: 280,
      events,
    });
    const { obs, session } = await runScenarioThroughReplay({
      id: "scen-D",
      config: makeConfig(),
      lotSize,
      initialCombined: 280,
      events,
    });
    assertMatchesReference(obs, session, ref);
    assert.equal(obs.completionStatus, "COMPLETED");
  });

  it("Scenario E: End-of-day loss (buy at 260, EOD at 250 -> gross loss -10 * lotSize)", async () => {
    const lotSize = 75;
    const events: Array<[string, number | null, number | null]> = [
      ["09:21", 130, 130], // 260 -> Buy 1L
      ["15:15", 125, 125], // 250 -> EOD exit at loss
    ];
    const ref = simulateReferenceStraddle({
      lotSize,
      entryDrop: 20,
      initialLots: 1,
      multiplier: 2,
      maxDoublings: 3,
      singleTarget: 50,
      averagedTarget: 10,
      squareOffHHMM: "15:15",
      initialCombined: 280,
      events,
    });
    assert.equal(ref.grossRealizedPnl, -10 * lotSize);

    const { obs, session } = await runScenarioThroughReplay({
      id: "scen-E",
      config: makeConfig(),
      lotSize,
      initialCombined: 280,
      events,
    });
    assertMatchesReference(obs, session, ref);
  });

  it("Scenario F: Missing square-off option price preserves open positions without fabricating exit", async () => {
    const lotSize = 75;
    const events: Array<[string, number | null, number | null]> = [
      ["09:21", 130, 130], // 260 -> Buy 1L
      ["15:15", 125, null], // PE missing at square-off!
    ];
    const ref = simulateReferenceStraddle({
      lotSize,
      entryDrop: 20,
      initialLots: 1,
      multiplier: 2,
      maxDoublings: 3,
      singleTarget: 50,
      averagedTarget: 10,
      squareOffHHMM: "15:15",
      initialCombined: 280,
      events,
    });
    const { obs, session } = await runScenarioThroughReplay({
      id: "scen-F",
      config: makeConfig(),
      lotSize,
      initialCombined: 280,
      events,
    });
    assertMatchesReference(obs, session, ref);
    assert.equal(obs.completionStatus, "INCOMPLETE_MISSING_DATA");
    assert.equal(session.positions.filter((p) => p.status === "OPEN").length, 2);
  });

  it("Scenario G: Custom config (drop 15, initial 2L, mult 3x, maxDoublings 2 -> 2/6/18 = 26L, targets +40/+8)", async () => {
    const lotSize = 30;
    const config = makeConfig({
      entryDropPoints: 15,
      initialLots: 2,
      quantityMultiplier: 3,
      maxDoublings: 2,
      singleEntryTarget: 40,
      averagedEntryTarget: 8,
    });
    const events: Array<[string, number | null, number | null]> = [
      ["09:21", 132.5, 132.5], // 265 -> Buy #1 (2L)
      ["09:22", 125, 125], // 250 -> Buy #2 (6L)
      ["09:23", 117.5, 117.5], // 235 -> Buy #3 (18L -> cum 26L)
      ["09:24", 110, 110], // 220 -> No 4th buy (maxDoublings=2)
      ["09:25", 124.5, 124.5], // 249 -> Weighted avg = (265*2 + 250*6 + 235*18)/26 = 6260/26 = 240.7692307692, target = 248.7692307692 -> Exit!
    ];
    const ref = simulateReferenceStraddle({
      lotSize,
      entryDrop: 15,
      initialLots: 2,
      multiplier: 3,
      maxDoublings: 2,
      singleTarget: 40,
      averagedTarget: 8,
      squareOffHHMM: "15:15",
      initialCombined: 280,
      events,
    });
    assert.equal(ref.totalLotsPerLeg, 26);
    assert.equal(ref.entries.map((e) => e.lotsPerLeg).join(","), "2,6,18");

    const { obs, session } = await runScenarioThroughReplay({
      id: "scen-G",
      config,
      lotSize,
      initialCombined: 280,
      events,
    });
    assertMatchesReference(obs, session, ref);
  });
});

describe("Phase 9.1 — Frontend-to-Backend Payload Compatibility", () => {
  it("frontend buildStraddlePayloads passes actual backend validateStraddleAveragingConfig across default and custom configs", async () => {
    const { buildStraddlePayloads } = await loadFrontendUtils();
    const cases = [
      {
        name: "NIFTY Default",
        symbol: "NIFTY",
        instrumentType: "OPTION",
        mode: "PAPER",
        tradeExpiry: "18JUN2026",
        squareOffTime: "15:15",
        straddleEntryDropPoints: "20",
        straddleInitialLots: "1",
        straddleQuantityMultiplier: "2",
        straddleMaxDoublings: "3",
        straddleSingleEntryTarget: "50",
        straddleAveragedEntryTarget: "10",
      },
      {
        name: "BANKNIFTY Zero Doublings & Decimals",
        symbol: "BANKNIFTY",
        instrumentType: "OPTION",
        mode: "PAPER",
        tradeExpiry: "25JUN2026",
        squareOffTime: "15:00",
        straddleEntryDropPoints: "15.5",
        straddleInitialLots: "2",
        straddleQuantityMultiplier: "1",
        straddleMaxDoublings: "0",
        straddleSingleEntryTarget: "42.25",
        straddleAveragedEntryTarget: "8.75",
      },
    ];

    for (const form of cases) {
      const { rules, trade, risk } = buildStraddlePayloads(form);
      const validated = validateStraddleAveragingConfig({
        name: form.name,
        symbol: form.symbol,
        instrumentType: form.instrumentType,
        rules,
        trade,
        risk,
      });
      assert.equal(validated.symbol, form.symbol);
      assert.equal(validated.trade.maxDoublings, Number(form.straddleMaxDoublings));
      assert.deepEqual(validated.risk, {});
    }
  });
});
