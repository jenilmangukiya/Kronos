import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  BrokerRequestThrottler,
  HistoricalFetchError,
  HistoricalReplayCache,
  classifyHistoricalFetchError,
  fetchHistoricalWithRetry,
} from "../../../../market-replay/historical-fetch.js";
import type {
  ReplayCandle,
  ReplaySession,
} from "../../../../market-replay/replay.types.js";
import { validateStraddleAveragingConfig } from "./config.js";
import { runStraddleReplaySession } from "./replay-runner.js";
import type { OptionContractCandidate } from "./types.js";

const REPLAY_DATE = "2026-12-04";
const EXPIRY = "08DEC2026";
const tSec = (hhmm: string) =>
  Math.floor(new Date(`${REPLAY_DATE}T${hhmm}:00+05:30`).getTime() / 1000);

function makeConfig() {
  return validateStraddleAveragingConfig({
    name: "Historical Fetch Regression",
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
      expiry: EXPIRY,
      initialLots: 1,
      quantityMultiplier: 2,
      maxDoublings: 3,
    },
    risk: {},
  });
}

function makeSession(id: string, speed = 100): ReplaySession {
  return {
    id,
    userId: "u1",
    strategyId: "s1",
    brokerAccountId: "broker-1",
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

const contracts: OptionContractCandidate[] = [
  {
    token: "42745",
    symbol: "NIFTY08DEC2625600CE",
    strike: 25600,
    optionType: "CE",
    expiry: EXPIRY,
    lotSize: 65,
  },
  {
    token: "42746",
    symbol: "NIFTY08DEC2625600PE",
    strike: 25600,
    optionType: "PE",
    expiry: EXPIRY,
    lotSize: 65,
  },
];

describe("Phase 9.2.1 — DEFECT-R1 Throttling, Retry, Classification & Cache (#1–#17)", () => {
  it("#1, #2, #3, #4, #16: Per-broker throttler spaces underlying/CE/PE sequentially, independent of playback speed & enablePlaybackDelay, without blocking unrelated brokers", async () => {
    let fakeNow = 10_000;
    const sleeps: number[] = [];
    const throttler = new BrokerRequestThrottler({
      minSpacingMs: 400,
      now: () => fakeNow,
      sleep: async (ms) => {
        sleeps.push(ms);
        fakeNow += ms;
      },
    });

    const startTimes: Record<string, number[]> = { "broker-1": [], "broker-2": [] };
    let activeForBroker1 = 0;
    let maxConcurrentBroker1 = 0;

    // Simulate underlying + concurrent CE/PE + unrelated broker-2
    await Promise.all([
      throttler.schedule("broker-1", async () => {
        activeForBroker1++;
        maxConcurrentBroker1 = Math.max(maxConcurrentBroker1, activeForBroker1);
        startTimes["broker-1"]!.push(fakeNow);
        activeForBroker1--;
      }),
      throttler.schedule("broker-1", async () => {
        activeForBroker1++;
        maxConcurrentBroker1 = Math.max(maxConcurrentBroker1, activeForBroker1);
        startTimes["broker-1"]!.push(fakeNow);
        activeForBroker1--;
      }),
      throttler.schedule("broker-1", async () => {
        activeForBroker1++;
        maxConcurrentBroker1 = Math.max(maxConcurrentBroker1, activeForBroker1);
        startTimes["broker-1"]!.push(fakeNow);
        activeForBroker1--;
      }),
      throttler.schedule("broker-2", async () => {
        startTimes["broker-2"]!.push(fakeNow);
      }),
    ]);

    assert.equal(maxConcurrentBroker1, 1);
    assert.deepEqual(startTimes["broker-1"], [10_000, 10_400, 10_800]);
    // Unrelated broker-2 was NOT blocked behind broker-1
    assert.equal(startTimes["broker-2"]![0], 10_000);

    // Also verify runStraddleReplaySession fetches CE and PE strictly sequentially
    // even when speed = 100 and enablePlaybackDelay = false
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchOrder: string[] = [];
    const session = makeSession("seq-check", 100);
    await runStraddleReplaySession({
      session,
      config: makeConfig(),
      replayDate: REPLAY_DATE,
      selectedExpiry: EXPIRY,
      underlyingCandles: [
        { time: tSec("09:20"), open: 25580.95, high: 25600, low: 25570, close: 25590 },
      ],
      getOptionContracts: async () => contracts,
      fetchOptionCandles: async ({ token }) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        fetchOrder.push(token);
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
        return [
          { time: tSec("09:20"), open: 180, high: 190, low: 170, close: 180 },
        ];
      },
      enablePlaybackDelay: false,
    });

    assert.equal(maxInFlight, 1, "CE and PE fetches must be sequential, never concurrent");
    assert.deepEqual(fetchOrder, ["42745", "42746"]);
  });

  it("#5, #6, #7: Retries rate-limit 403/429 with bounded backoff & Retry-After, fails explicitly on exhaustion, and NEVER retries auth/permission 403", async () => {
    let fakeNow = 1000;
    const backoffSleeps: number[] = [];
    const throttler = new BrokerRequestThrottler({
      minSpacingMs: 0,
      now: () => fakeNow,
      sleep: async (ms) => {
        fakeNow += ms;
      },
    });

    // #5: Retryable burst 403 -> succeeds on attempt 2
    let attempts5 = 0;
    const ok = await fetchHistoricalWithRetry(
      async () => {
        attempts5++;
        if (attempts5 === 1) {
          const e: any = new Error("Request failed with status code 403");
          e.providerMeta = { httpStatus: 403, retryAfterHeader: "1" };
          throw e;
        }
        return "SUCCESS";
      },
      {
        throttler,
        brokerAccountId: "b1",
        maxRetries: 2,
        backoffMs: [600, 1200],
        sleep: async (ms) => {
          backoffSleeps.push(ms);
        },
      },
    );
    assert.equal(ok, "SUCCESS");
    assert.equal(attempts5, 2);
    assert.deepEqual(backoffSleeps, [1000]); // honored Retry-After: 1

    // #6: Exhausting retries throws explicit HistoricalFetchError(RATE_LIMITED)
    let attempts6 = 0;
    const sleeps6: number[] = [];
    await assert.rejects(
      () =>
        fetchHistoricalWithRetry(
          async () => {
            attempts6++;
            const e: any = new Error("Request failed with status code 403");
            e.providerMeta = { httpStatus: 403 };
            throw e;
          },
          {
            throttler,
            brokerAccountId: "b1",
            maxRetries: 2,
            backoffMs: [600, 1200],
            sleep: async (ms) => {
              sleeps6.push(ms);
            },
          },
        ),
      (err: any) => err instanceof HistoricalFetchError && err.kind === "RATE_LIMITED",
    );
    assert.equal(attempts6, 3); // 1 initial + 2 retries
    assert.deepEqual(sleeps6, [600, 1200]);

    // #7: Auth / permission 403 is NEVER retried
    let attempts7 = 0;
    await assert.rejects(
      () =>
        fetchHistoricalWithRetry(
          async () => {
            attempts7++;
            const e: any = new Error("Invalid Token");
            e.providerMeta = { httpStatus: 403, providerErrorCode: "AG8001" };
            throw e;
          },
          {
            throttler,
            brokerAccountId: "b1",
            maxRetries: 2,
            sleep: async () => {},
          },
        ),
      (err: any) => err instanceof HistoricalFetchError && err.kind === "AUTH_ERROR",
    );
    assert.equal(attempts7, 1);

    const permErr = classifyHistoricalFetchError({
      message: "Account does not have permission for historical data",
      providerMeta: { httpStatus: 403 },
    });
    assert.equal(permErr.kind, "PERMISSION_DENIED");
    assert.equal(permErr.retryable, false);
  });

  it("#8, #9, #10, #11, #12, #13: Failed fetch produces HISTORICAL_DATA_FETCH_FAILED (NEVER LATE_START_BLOCKED), zero orders, unchanged virtual clock, and never poisons cache", async () => {
    const cache = new HistoricalReplayCache();
    // #9: Empty / failed arrays are never cached
    cache.set(
      {
        brokerAccountId: "b1",
        exchange: "NFO",
        token: "42745",
        interval: "ONE_MINUTE",
        fromDate: "2026-12-04 09:15",
        toDate: "2026-12-04 15:30",
      },
      [],
    );
    assert.equal(cache.size, 0);

    // #10, #11, #12, #13: CE succeeds, PE throws RATE_LIMITED -> partial dataset NOT marked complete,
    // completionStatus === HISTORICAL_DATA_FETCH_FAILED, NEVER LATE_START_BLOCKED, 0 orders, virtual clock stays at 09:20
    const session = makeSession("fetch-fail-1", 10);
    const obs = await runStraddleReplaySession({
      session,
      config: makeConfig(),
      replayDate: REPLAY_DATE,
      selectedExpiry: EXPIRY,
      underlyingCandles: [
        { time: tSec("09:20"), open: 25580.95, high: 25600, low: 25570, close: 25590 },
        { time: tSec("09:21"), open: 25590, high: 25600, low: 25580, close: 25595 },
      ],
      getOptionContracts: async () => contracts,
      fetchOptionCandles: async ({ token }) => {
        if (token === "42745") {
          return [{ time: tSec("09:20"), open: 187.7, high: 190, low: 185, close: 188 }];
        }
        throw new HistoricalFetchError({
          kind: "RATE_LIMITED",
          message: "Historical data provider burst throttle (HTTP 403)",
          retryable: true,
          httpStatus: 403,
        });
      },
      enablePlaybackDelay: false,
    });

    assert.equal(obs.completionStatus, "HISTORICAL_DATA_FETCH_FAILED");
    assert.notEqual(obs.phase, "LATE_START_BLOCKED");
    assert.ok(obs.fetchError?.includes("HTTP 403"));
    assert.equal(obs.orders.length, 0);
    assert.equal(obs.entriesCount, 0);
    // Virtual clock did not advance past 09:20:00 IST
    assert.equal(obs.virtualTimestampMs, tSec("09:20") * 1000);
    assert.equal(session.optionCandles?.size ?? 0, 0); // partial CE dataset not committed as complete
  });

  it("#14, #15: Stopping or replacing session during fetch/retry cancels cleanly without mutating newer session", async () => {
    const throttler = new BrokerRequestThrottler({ minSpacingMs: 0 });
    let cancelled = false;
    let attempts = 0;

    await assert.rejects(
      () =>
        fetchHistoricalWithRetry(
          async () => {
            attempts++;
            const e: any = new Error("Request failed with status code 403");
            e.providerMeta = { httpStatus: 403 };
            throw e;
          },
          {
            throttler,
            brokerAccountId: "b1",
            maxRetries: 2,
            sleep: async () => {
              // Session stopped during retry backoff!
              cancelled = true;
            },
            isCancelled: () => cancelled,
          },
        ),
      (err: any) => err instanceof HistoricalFetchError && err.kind === "CANCELLED",
    );
    assert.equal(attempts, 1);

    // #15: Replaced session generation prevents old fetch from mutating session.straddleReplay
    const session = makeSession("replace-test", 10);
    const obs = await runStraddleReplaySession({
      session,
      config: makeConfig(),
      replayDate: REPLAY_DATE,
      selectedExpiry: EXPIRY,
      underlyingCandles: [
        { time: tSec("09:20"), open: 25580.95, high: 25600, low: 25570, close: 25590 },
      ],
      getOptionContracts: async () => contracts,
      fetchOptionCandles: async () => {
        // Simulate newer session replacing generation mid-fetch
        session.generation = (session.generation ?? 0) + 1;
        return [{ time: tSec("09:20"), open: 187.7, high: 190, low: 185, close: 188 }];
      },
      enablePlaybackDelay: false,
    });
    assert.equal(obs.completionStatus, "STOPPED_MANUALLY");
    assert.equal(session.straddleReplay, undefined);
  });

  it("#17: Identical cached/fetched historical datasets produce identical execution histories", async () => {
    const uCandles: ReplayCandle[] = [
      { time: tSec("09:20"), open: 25580.95, high: 25600, low: 25570, close: 25590 },
      { time: tSec("12:33"), open: 25610, high: 25620, low: 25600, close: 25615 },
      { time: tSec("15:14"), open: 25740, high: 25750, low: 25730, close: 25742.25 },
    ];
    const ceCandles: ReplayCandle[] = [
      { time: tSec("09:20"), open: 187.7, high: 190, low: 185, close: 188 },
      { time: tSec("12:33"), open: 226, high: 227, low: 224, close: 225 },
      { time: tSec("15:14"), open: 253, high: 255, low: 252, close: 254.15 },
    ];
    const peCandles: ReplayCandle[] = [
      { time: tSec("09:20"), open: 159.7, high: 161, low: 158, close: 160 },
      { time: tSec("12:33"), open: 102, high: 103, low: 100, close: 101.05 },
      { time: tSec("15:14"), open: 66, high: 67, low: 64, close: 65.15 },
    ];

    const run = async (id: string, speed: number) =>
      runStraddleReplaySession({
        session: makeSession(id, speed),
        config: makeConfig(),
        replayDate: REPLAY_DATE,
        selectedExpiry: EXPIRY,
        underlyingCandles: uCandles,
        getOptionContracts: async () => contracts,
        fetchOptionCandles: async ({ token }) =>
          token === "42745" ? ceCandles : peCandles,
        enablePlaybackDelay: false,
      });

    const r1 = await run("det-1x", 1);
    const r100 = await run("det-100x", 100);
    assert.equal(r1.initialCombinedPremium, 347.4);
    assert.equal(r1.entriesCount, 1);
    assert.equal(r1.exitReason, "EOD_SQUARE_OFF");
    assert.ok(Math.abs(r1.realizedPnl - -438.75) < 1e-6);
    assert.deepEqual(
      { entries: r1.entries.map((e) => e.combinedPrice), pnl: r1.realizedPnl, exit: r1.exitReason },
      { entries: r100.entries.map((e) => e.combinedPrice), pnl: r100.realizedPnl, exit: r100.exitReason },
    );
  });
});
