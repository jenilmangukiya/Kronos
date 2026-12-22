import assert from "node:assert/strict";
import test from "node:test";
import { HistoricalReplayCache } from "./historical-fetch.js";

const key = { brokerAccountId: "angel", exchange: "NSE", token: "NSE:OPT", interval: "ONE_MINUTE", fromDate: "2026-12-21 09:15", toDate: "2026-12-21 15:30", contractIdentity: "OPT:NSE:OPT" };
const candles = [{ time: 1, open: 1, high: 1, low: 1, close: 1 }];

test("historical cache isolates source, provider account, and user", () => {
  const cache = new HistoricalReplayCache();
  cache.set({ ...key, source: "FYERS", sourceAccountId: "provider-a", userId: "user-a" }, candles);
  assert.deepEqual(cache.get({ ...key, source: "FYERS", sourceAccountId: "provider-a", userId: "user-a" }), candles);
  assert.equal(cache.get({ ...key, source: "FYERS", sourceAccountId: "provider-b", userId: "user-a" }), null);
  assert.equal(cache.get({ ...key, source: "FYERS", sourceAccountId: "provider-a", userId: "user-b" }), null);
  assert.equal(cache.get({ ...key, source: "ANGEL_ONE", sourceAccountId: "angel", userId: "user-a" }), null);
  cache.clearProvider("provider-a");
  assert.equal(cache.get({ ...key, source: "FYERS", sourceAccountId: "provider-a", userId: "user-a" }), null);
});
