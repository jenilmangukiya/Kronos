import assert from "node:assert/strict";
import test from "node:test";
import { resolveFyersHistoricalLotSize } from "./fyers-lot-size.js";

test("resolves the NSE NIFTY 65 lot rule for the December 2026 expiry with its source", () => {
  const rule = resolveFyersHistoricalLotSize("NIFTY", "2026-12-15");
  assert.equal(rule.lotSize, 65);
  assert.match(rule.source, /NSE\/FAOP\/70616/);
});

test("does not guess when no date-specific authoritative lot rule exists", () => {
  assert.throws(
    () => resolveFyersHistoricalLotSize("BANKNIFTY", "2026-12-15"),
    { code: "HISTORICAL_LOT_SIZE_UNAVAILABLE" },
  );
  assert.throws(() => resolveFyersHistoricalLotSize("NIFTY", "2025-12-30"), {
    code: "HISTORICAL_LOT_SIZE_UNAVAILABLE",
  });
});
