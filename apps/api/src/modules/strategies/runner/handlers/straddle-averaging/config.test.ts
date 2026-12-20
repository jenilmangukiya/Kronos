import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_STRADDLE_RULES,
  DEFAULT_STRADDLE_TRADE,
  areLotProgressionsSafe,
  isValidAngelExpiryFormat,
  validateStraddleAveragingConfig,
} from "./config.js";

function validNiftyInput() {
  return {
    name: "NIFTY Straddle Averaging",
    symbol: "NIFTY",
    instrumentType: "OPTION",
    rules: {
      ...DEFAULT_STRADDLE_RULES,
      underlyingToken: "99926000",
    },
    trade: {
      ...DEFAULT_STRADDLE_TRADE,
      expiry: "18JUN2026",
    },
    risk: {},
  };
}

describe("STRADDLE_AVERAGING — Config Validation", () => {
  it("accepts valid NIFTY and BANKNIFTY configurations", () => {
    const nifty = validateStraddleAveragingConfig(validNiftyInput());
    assert.equal(nifty.symbol, "NIFTY");
    assert.equal(nifty.trade.initialLots, 1);

    const banknifty = validateStraddleAveragingConfig({
      ...validNiftyInput(),
      name: "BANKNIFTY Straddle Averaging",
      symbol: "BANKNIFTY",
      rules: {
        ...DEFAULT_STRADDLE_RULES,
        underlyingToken: "99926009",
        squareOffTime: "15:00",
      },
    });
    assert.equal(banknifty.symbol, "BANKNIFTY");
    assert.equal(banknifty.rules.squareOffTime, "15:00");
  });

  it("rejects unsupported symbols and mismatched underlying tokens", () => {
    assert.throws(
      () => validateStraddleAveragingConfig({ ...validNiftyInput(), symbol: "FINNIFTY" }),
      /INVALID_STRATEGY_CONFIG|Invalid|NIFTY/,
    );
    assert.throws(
      () =>
        validateStraddleAveragingConfig({
          ...validNiftyInput(),
          rules: { ...DEFAULT_STRADDLE_RULES, underlyingToken: "99926009" },
        }),
      /99926000/,
    );
  });

  it("enforces startTime === 09:20 and squareOffTime in (09:20, 15:30]", () => {
    assert.throws(() =>
      validateStraddleAveragingConfig({
        ...validNiftyInput(),
        rules: { ...DEFAULT_STRADDLE_RULES, underlyingToken: "99926000", startTime: "09:25" },
      }),
    );
    assert.throws(() =>
      validateStraddleAveragingConfig({
        ...validNiftyInput(),
        rules: { ...DEFAULT_STRADDLE_RULES, underlyingToken: "99926000", squareOffTime: "09:20" },
      }),
    );
    assert.throws(() =>
      validateStraddleAveragingConfig({
        ...validNiftyInput(),
        rules: { ...DEFAULT_STRADDLE_RULES, underlyingToken: "99926000", squareOffTime: "15:31" },
      }),
    );
    // 15:30 exact market close is allowed
    const atClose = validateStraddleAveragingConfig({
      ...validNiftyInput(),
      rules: { ...DEFAULT_STRADDLE_RULES, underlyingToken: "99926000", squareOffTime: "15:30" },
    });
    assert.equal(atClose.rules.squareOffTime, "15:30");
  });

  it("rejects stop-loss or extra fields in risk", () => {
    assert.throws(() =>
      validateStraddleAveragingConfig({
        ...validNiftyInput(),
        risk: { stopLossPercent: 10 },
      }),
    );
  });

  it("validates Angel expiry format including real calendar dates", () => {
    assert.equal(isValidAngelExpiryFormat("18JUN2026"), true);
    assert.equal(isValidAngelExpiryFormat("29FEB2024"), true);
    assert.equal(isValidAngelExpiryFormat("29FEB2026"), false);
    assert.equal(isValidAngelExpiryFormat("31APR2026"), false);
    assert.equal(isValidAngelExpiryFormat("2026-06-18"), false);
  });

  it("rejects non-integer lots/multiplier/doublings and unsafe integer lot overflow", () => {
    assert.throws(() =>
      validateStraddleAveragingConfig({
        ...validNiftyInput(),
        trade: { ...DEFAULT_STRADDLE_TRADE, expiry: "18JUN2026", initialLots: 1.5 },
      }),
    );
    assert.throws(() =>
      validateStraddleAveragingConfig({
        ...validNiftyInput(),
        trade: { ...DEFAULT_STRADDLE_TRADE, expiry: "18JUN2026", quantityMultiplier: 0 },
      }),
    );
    assert.throws(() =>
      validateStraddleAveragingConfig({
        ...validNiftyInput(),
        trade: { ...DEFAULT_STRADDLE_TRADE, expiry: "18JUN2026", maxDoublings: -1 },
      }),
    );
    // No arbitrary cap on small safe doublings (e.g. 10 is safe: 2^10 = 1024)
    assert.equal(areLotProgressionsSafe(1, 2, 10), true);
    // Overflow beyond MAX_SAFE_INTEGER is rejected
    assert.equal(areLotProgressionsSafe(1, 2, 60), false);
    assert.throws(() =>
      validateStraddleAveragingConfig({
        ...validNiftyInput(),
        trade: { ...DEFAULT_STRADDLE_TRADE, expiry: "18JUN2026", maxDoublings: 60 },
      }),
    );
  });
});
