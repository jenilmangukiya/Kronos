import assert from "node:assert/strict";
import test from "node:test";
import { reserveFyersExpiredRequest } from "./fyers-request-quota.js";

function makeStore(initial = 0) {
  let usedCount = initial;
  const store = {
    fyersExpiredRequestUsage: {
      async upsert() {},
      async updateMany(input: {
        where: { usedCount: { lt: number }; dataProviderAccountId: string; tradingDate: string };
        data: { usedCount: { increment: number } };
      }) {
        if (usedCount >= input.where.usedCount.lt) return { count: 0 };
        usedCount += input.data.usedCount.increment;
        return { count: 1 };
      },
    },
  };
  return {
    store,
    get usedCount() {
      return usedCount;
    },
  };
}

test("reserves each of the ten permitted daily expired intraday requests", async () => {
  const tracker = makeStore();
  for (let i = 0; i < 10; i++)
    await reserveFyersExpiredRequest(tracker.store, "account", "2026-12-21");
  assert.equal(tracker.usedCount, 10);
  await assert.rejects(
    reserveFyersExpiredRequest(tracker.store, "account", "2026-12-21"),
    { code: "FYERS_DAILY_LIMIT_REACHED" },
  );
});

test("allows requests on a new FYERS India date", async () => {
  const tracker = makeStore(10);
  await assert.rejects(
    reserveFyersExpiredRequest(tracker.store, "account", "2026-12-21"),
  );
  const nextDay = makeStore();
  await reserveFyersExpiredRequest(nextDay.store, "account", "2026-12-22");
  assert.equal(nextDay.usedCount, 1);
});

test("concurrent quota reservations never exceed ten", async () => {
  const tracker = makeStore();
  const results = await Promise.allSettled(
    Array.from({ length: 25 }, () =>
      reserveFyersExpiredRequest(tracker.store, "account", "2026-12-21"),
    ),
  );
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    10,
  );
  assert.equal(tracker.usedCount, 10);
});
