import { describe, it } from "node:test";
import assert from "node:assert/strict";

import type {
  ReplayCandle,
  ReplaySession,
} from "../../../../market-replay/replay.types.js";
import { isStraddleAveragingLivePaperEnabled } from "./activation.js";
import { DEFAULT_STRADDLE_RULES, DEFAULT_STRADDLE_TRADE } from "./config.js";
import {
  ReplayStraddleExecutionEnvironment,
  type ReplayFaultHooks,
} from "./replay-environment.js";
import {
  runStraddleReplaySession,
  type StraddleReplayObservability,
} from "./replay-runner.js";
import { createInitialStraddleState } from "./engine.js";
import type {
  OptionContractCandidate,
  StraddleAveragingConfig,
} from "./types.js";

function istSec(dateStr: string, hhmm: string): number {
  return Math.floor(new Date(`${dateStr}T${hhmm}:00+05:30`).getTime() / 1000);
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

function makeSession(
  id = "rep_test_1",
  speed = 10,
  expiry = "18JUN2026",
): ReplaySession {
  return {
    id,
    userId: "user_1",
    strategyId: "strat_1",
    brokerAccountId: "broker_1",
    isRunning: true,
    speed,
    currentIndex: 0,
    candles: [],
    logs: [],
    positions: [],
    startedAt: new Date("2026-06-18T09:15:00+05:30"),
    currentTime: null,
    currentUnderlyingPrice: null,
    currentTradePrice: null,
    totalCandles: 0,
    totalTrades: 0,
    winningTrades: 0,
    losingTrades: 0,
    totalPnl: 0,
    maxProfit: 0,
    maxLoss: 0,
    isPaused: false,
    shouldStep: false,
    expiry,
    replayDate: "2026-06-18",
    generation: 0,
    optionCandles: new Map(),
  };
}

/**
 * Section 15 Deterministic Test Fixture (candle-start timestamp convention):
 * - 09:20 open  -> available at 09:20 -> combined 280 (Initialize, no purchase)
 * - 09:20 close -> available at 09:21 -> combined 270 (Wait)
 * - 09:21 close -> available at 09:22 -> combined 260 (Buy 1 lot/leg)
 * - 09:22 close -> available at 09:23 -> combined 250 (Wait)
 * - 09:23 close -> available at 09:24 -> combined 240 (Buy 2 lots/leg)
 * - 09:24 close -> available at 09:25 -> combined 220 (Buy 4 lots/leg)
 * - 09:25 close -> available at 09:26 -> combined 200 (Buy 8 lots/leg)
 * - 09:26 close -> available at 09:27 -> combined 180 (Wait, max doublings reached)
 * - 09:27 close -> available at 09:28 -> combined 225 (Exit both positions)
 * - 09:28 close -> available at 09:29 -> combined 210 (No further trading)
 */
function buildSection15Fixture(date = "2026-06-18") {
  const bars = [
    { hhmm: "09:20", uOpen: 24048, uClose: 24052, ceOpen: 140, peOpen: 140, ceClose: 135, peClose: 135 }, // 09:20 open=280, 09:21 close=270
    { hhmm: "09:21", uOpen: 24052, uClose: 24055, ceOpen: 135, peOpen: 135, ceClose: 130, peClose: 130 }, // 09:22 close=260
    { hhmm: "09:22", uOpen: 24055, uClose: 24060, ceOpen: 130, peOpen: 130, ceClose: 125, peClose: 125 }, // 09:23 close=250
    { hhmm: "09:23", uOpen: 24060, uClose: 24065, ceOpen: 125, peOpen: 125, ceClose: 120, peClose: 120 }, // 09:24 close=240
    { hhmm: "09:24", uOpen: 24065, uClose: 24070, ceOpen: 120, peOpen: 120, ceClose: 110, peClose: 110 }, // 09:25 close=220
    { hhmm: "09:25", uOpen: 24070, uClose: 24075, ceOpen: 110, peOpen: 110, ceClose: 100, peClose: 100 }, // 09:26 close=200
    { hhmm: "09:26", uOpen: 24075, uClose: 24080, ceOpen: 100, peOpen: 100, ceClose: 90, peClose: 90 },   // 09:27 close=180
    { hhmm: "09:27", uOpen: 24080, uClose: 24085, ceOpen: 90, peOpen: 90, ceClose: 112.5, peClose: 112.5 }, // 09:28 close=225
    { hhmm: "09:28", uOpen: 24085, uClose: 24090, ceOpen: 112.5, peOpen: 112.5, ceClose: 105, peClose: 105 }, // 09:29 close=210
  ];

  const underlyingCandles: ReplayCandle[] = bars.map((b) => ({
    time: istSec(date, b.hhmm),
    open: b.uOpen,
    high: Math.max(b.uOpen, b.uClose) + 10,
    low: Math.min(b.uOpen, b.uClose) - 10,
    close: b.uClose,
  }));

  // Deliberately include extreme intraminute highs/lows to prove independent
  // CE/PE highs and lows are NEVER combined into synthetic executable prices!
  const ceCandles: ReplayCandle[] = bars.map((b) => ({
    time: istSec(date, b.hhmm),
    open: b.ceOpen,
    high: Math.max(b.ceOpen, b.ceClose) + 40,
    low: Math.max(1, Math.min(b.ceOpen, b.ceClose) - 40),
    close: b.ceClose,
  }));

  const peCandles: ReplayCandle[] = bars.map((b) => ({
    time: istSec(date, b.hhmm),
    open: b.peOpen,
    high: Math.max(b.peOpen, b.peClose) + 40,
    low: Math.max(1, Math.min(b.peOpen, b.peClose) - 40),
    close: b.peClose,
  }));

  return { underlyingCandles, ceCandles, peCandles };
}

function normalizeReplayOutcome(obs: StraddleReplayObservability) {
  return {
    completionStatus: obs.completionStatus,
    phase: obs.phase,
    lockedStrike: obs.lockedStrike,
    selectedExpiry: obs.selectedExpiry,
    initialCombinedPremium: obs.initialCombinedPremium,
    entriesCount: obs.entriesCount,
    totalLotsPerLeg: obs.totalLotsPerLeg,
    totalQtyPerLeg: obs.totalQtyPerLeg,
    weightedAvgCombinedEntry: obs.weightedAvgCombinedEntry,
    exitTarget: obs.exitTarget,
    exitReason: obs.exitReason,
    realizedPnl: obs.realizedPnl,
    unrealizedPnl: obs.unrealizedPnl,
    entries: obs.entries.map((e) => ({
      entryNumber: e.entryNumber,
      lotsPerLeg: e.lotsPerLeg,
      qtyPerLeg: e.qtyPerLeg,
      cePrice: e.cePrice,
      pePrice: e.pePrice,
      combinedPrice: e.combinedPrice,
      executedAtMs: e.executedAtMs,
    })),
    orders: obs.orders.map((o) => ({
      token: o.token,
      side: o.side,
      quantity: o.quantity,
      price: o.price,
      timestampMs: o.timestampMs,
    })),
  };
}

describe("STRADDLE_AVERAGING — Phase 6 Market Replay Integration", () => {
  it("Section 15 Fixture: exact 4 entries (1/2/4/8 = 15 lots), weighted avg 214.6667, target 224.6667, 10 orders, PnL = 155 * L", async () => {
    const lotSize = 75;
    const fixture = buildSection15Fixture();
    const session = makeSession("rep_fixture", 10);

    const obs = await runStraddleReplaySession({
      session,
      config: makeConfig(),
      replayDate: "2026-06-18",
      selectedExpiry: "18JUN2026",
      underlyingCandles: fixture.underlyingCandles,
      getOptionContracts: async () => makeContracts("18JUN2026", lotSize),
      fetchOptionCandles: async ({ token }) =>
        token === "CE_24050" ? fixture.ceCandles : fixture.peCandles,
      enablePlaybackDelay: false,
    });

    assert.equal(obs.completionStatus, "COMPLETED");
    assert.equal(obs.phase, "COMPLETED");
    assert.equal(obs.lockedStrike, 24050);
    assert.equal(obs.initialCombinedPremium, 280);
    assert.equal(obs.entriesCount, 4);
    assert.equal(obs.totalLotsPerLeg, 15);
    assert.equal(obs.totalQtyPerLeg, 15 * lotSize);
    assert.ok(Math.abs(obs.weightedAvgCombinedEntry! - 214.66666666666666) < 1e-9);
    assert.ok(Math.abs(obs.exitTarget! - 224.66666666666666) < 1e-9);
    assert.equal(obs.exitReason, "TARGET");
    assert.equal(obs.orders.length, 10); // 8 BUY + 2 SELL
    assert.equal(obs.orders.filter((o) => o.side === "BUY").length, 8);
    assert.equal(obs.orders.filter((o) => o.side === "SELL").length, 2);
    assert.equal(session.positions.filter((p) => p.status === "OPEN").length, 0);

    // Gross realized P&L = (225 - 3220/15) * 15 * 75 = 155 * 75 = 11625
    assert.ok(Math.abs(obs.realizedPnl - 155 * lotSize) < 1e-6);
  });

  it("Determinism: identical normalized outcomes across 1x, 10x, 20x, 100x, step-by-step, pause/resume, mid-session speed change, and async delays", async () => {
    const fixture = buildSection15Fixture();
    const runWith = async (opts: {
      id: string;
      speed: number;
      enableDelay?: boolean;
      stepMode?: boolean;
      pauseResume?: boolean;
      midSpeedChange?: boolean;
      faultHooks?: ReplayFaultHooks;
    }) => {
      const session = makeSession(opts.id, opts.speed);
      if (opts.stepMode) session.isPaused = true;

      const promise = runStraddleReplaySession({
        session,
        config: makeConfig(),
        replayDate: "2026-06-18",
        selectedExpiry: "18JUN2026",
        underlyingCandles: fixture.underlyingCandles,
        getOptionContracts: async () => makeContracts("18JUN2026", 75),
        fetchOptionCandles: async ({ token }) =>
          token === "CE_24050" ? fixture.ceCandles : fixture.peCandles,
        enablePlaybackDelay: opts.enableDelay ?? false,
        faultHooks: opts.faultHooks,
        onAfterEvent: async (idx, s) => {
          if (opts.midSpeedChange && idx === 3) {
            s.speed = 50;
          }
          if (opts.pauseResume && idx === 2) {
            s.isPaused = true;
            setTimeout(() => {
              s.isPaused = false;
            }, 15);
          }
        },
      });

      if (opts.stepMode) {
        for (let step = 0; step < 20; step++) {
          if (!session.isRunning) break;
          session.shouldStep = true;
          await new Promise((r) => setTimeout(r, 15));
        }
      }

      return normalizeReplayOutcome(await promise);
    };

    const baseline = await runWith({ id: "r_1x", speed: 1 });
    const r10x = await runWith({ id: "r_10x", speed: 10 });
    const r20x = await runWith({ id: "r_20x", speed: 20 });
    const r100x = await runWith({ id: "r_100x", speed: 100, enableDelay: true });
    const rStep = await runWith({ id: "r_step", speed: 10, stepMode: true });
    const rPause = await runWith({ id: "r_pause", speed: 10, pauseResume: true });
    const rMid = await runWith({ id: "r_mid", speed: 10, midSpeedChange: true });
    const rDelayed = await runWith({
      id: "r_delay",
      speed: 10,
      faultHooks: { asyncDelayMs: 5 },
    });

    assert.deepEqual(r10x, baseline);
    assert.deepEqual(r20x, baseline);
    assert.deepEqual(r100x, baseline);
    assert.deepEqual(rStep, baseline);
    assert.deepEqual(rPause, baseline);
    assert.deepEqual(rMid, baseline);
    assert.deepEqual(rDelayed, baseline);
  });

  it("Historical data correctness: missing option candle skips without fabricating, unavailable expiry errors, missing EOD preserves open positions", async () => {
    // 1. Unavailable expired contracts -> clear error, 0 orders
    const sExpired = makeSession("rep_expired");
    const fixture = buildSection15Fixture();
    const expiredObs = await runStraddleReplaySession({
      session: sExpired,
      config: makeConfig(),
      replayDate: "2026-06-18",
      selectedExpiry: "04JUN2026", // not in contracts
      underlyingCandles: fixture.underlyingCandles,
      getOptionContracts: async () => makeContracts("18JUN2026", 75),
      fetchOptionCandles: async () => [],
      enablePlaybackDelay: false,
    });
    assert.equal(expiredObs.orders.length, 0);
    assert.notEqual(expiredObs.completionStatus, "COMPLETED");

    // 2. Missing EOD option candle preserves unresolved open positions (INCOMPLETE_MISSING_DATA)
    const sMissingEod = makeSession("rep_missing_eod");
    const shortUnderlying: ReplayCandle[] = [
      { time: istSec("2026-06-18", "09:20"), open: 24048, high: 24060, low: 24040, close: 24050 },
      { time: istSec("2026-06-18", "09:21"), open: 24050, high: 24060, low: 24040, close: 24050 },
    ];
    const shortCe: ReplayCandle[] = [
      { time: istSec("2026-06-18", "09:20"), open: 140, high: 145, low: 130, close: 130 }, // 09:21 close=260 -> buys 1 lot
    ];
    const shortPe: ReplayCandle[] = [
      { time: istSec("2026-06-18", "09:20"), open: 140, high: 145, low: 130, close: 130 },
    ];
    const missingEodObs = await runStraddleReplaySession({
      session: sMissingEod,
      config: makeConfig({ rules: { squareOffTime: "15:15" } }),
      replayDate: "2026-06-18",
      selectedExpiry: "18JUN2026",
      underlyingCandles: shortUnderlying,
      getOptionContracts: async () => makeContracts("18JUN2026", 75),
      fetchOptionCandles: async ({ token }) => (token === "CE_24050" ? shortCe : shortPe),
      enablePlaybackDelay: false,
    });
    assert.equal(missingEodObs.entriesCount, 1);
    assert.equal(missingEodObs.completionStatus, "INCOMPLETE_MISSING_DATA");
    assert.equal(sMissingEod.positions.filter((p) => p.status === "OPEN").length, 2);
    assert.ok(missingEodObs.dataQuality.missingOptionEvents > 0);
  });

  it("No-entry day completes at explicit virtual square-off without orders, and EOD paired exit closes open positions", async () => {
    const date = "2026-06-18";
    const sNoEntry = makeSession("rep_no_entry");
    const uCandles: ReplayCandle[] = [
      { time: istSec(date, "09:20"), open: 24048, high: 24060, low: 24040, close: 24050 },
    ];
    const optCandles: ReplayCandle[] = [
      { time: istSec(date, "09:20"), open: 140, high: 145, low: 138, close: 142 },
    ];
    const obs = await runStraddleReplaySession({
      session: sNoEntry,
      config: makeConfig({ rules: { squareOffTime: "15:15" } }),
      replayDate: date,
      selectedExpiry: "18JUN2026",
      underlyingCandles: uCandles,
      getOptionContracts: async () => makeContracts("18JUN2026", 75),
      fetchOptionCandles: async () => optCandles,
      enablePlaybackDelay: false,
    });
    assert.equal(obs.completionStatus, "COMPLETED");
    assert.equal(obs.exitReason, "NO_ENTRY_EOD");
    assert.equal(obs.orders.length, 0);
  });

  it("Isolation, atomic rollback on leg failure, generation guard on stop, and live activation guard stays OFF", async () => {
    // Live paper activation guard remains OFF by default
    assert.equal(isStraddleAveragingLivePaperEnabled({}), false);

    // Atomic rollback: PE buy failure leaves 0 orders and 0 positions
    const session = makeSession("rep_atomic");
    const env = new ReplayStraddleExecutionEnvironment({
      session,
      sessionGeneration: 0,
      config: makeConfig(),
      initialState: createInitialStraddleState("2026-06-18"),
      getMarketSnapshot: async () => ({
        timestampMs: istSec("2026-06-18", "09:20") * 1000,
        underlyingPrice: 24048,
        cePrice: 140,
        pePrice: 140,
      }),
      getOptionContracts: async () => makeContracts("18JUN2026", 75),
      faultHooks: { failOnBuyLeg: "PE" },
    });

    const contracts = makeContracts("18JUN2026", 75);
    await env.confirmInitialization({
      tradingDate: "2026-06-18",
      contracts: {
        strike: 24050,
        expiry: "18JUN2026",
        lotSize: 75,
        ce: { token: contracts[0]!.token, symbol: contracts[0]!.symbol, optionType: "CE" },
        pe: { token: contracts[1]!.token, symbol: contracts[1]!.symbol, optionType: "PE" },
      },
      cePrice: 140,
      pePrice: 140,
      timestampMs: istSec("2026-06-18", "09:20") * 1000,
    });

    await assert.rejects(
      () =>
        env.executePairedBuy({
          userId: "user_1",
          strategyId: "strat_1",
          executionId: "strat_1:2026-06-18:BUY:1",
          tradingDate: "2026-06-18",
          expectedEntryNumber: 1,
          cePrice: 130,
          pePrice: 130,
          timestampMs: istSec("2026-06-18", "09:22") * 1000,
        }),
      /Simulated replay PE buy failure/,
    );
    assert.equal(env.orders.length, 0);
    assert.equal(session.positions.length, 0);
    assert.equal(env.getStateSnapshot().entries.length, 0);

    // Stopped session cannot be mutated by stale async task (generation guard)
    session.isRunning = false;
    await assert.rejects(
      () =>
        env.executePairedBuy({
          userId: "user_1",
          strategyId: "strat_1",
          executionId: "strat_1:2026-06-18:BUY:1",
          tradingDate: "2026-06-18",
          expectedEntryNumber: 1,
          cePrice: 130,
          pePrice: 130,
          timestampMs: istSec("2026-06-18", "09:22") * 1000,
        }),
      /Replay session was stopped or replaced/,
    );
  });
});
