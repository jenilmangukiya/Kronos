import assert from "node:assert/strict";
import test from "node:test";
import { assertReplayMarketDataAccount } from "./replay-account.js";

const validAngelAccount = {
  broker: "ANGEL_ONE",
  apiKey: "api-key",
  accessToken: "access-token",
  tokenExpiresAt: new Date("2026-12-12T00:00:00.000Z"),
};

test("accepts an active Angel One account for replay history", () => {
  assert.doesNotThrow(() =>
    assertReplayMarketDataAccount(
      validAngelAccount,
      new Date("2026-12-11T00:00:00.000Z"),
    ),
  );
});

test("rejects a non-Angel account before replay history starts", () => {
  assert.throws(() => {
    try {
      assertReplayMarketDataAccount(
        { ...validAngelAccount, broker: "FYERS" },
        new Date("2026-12-11T00:00:00.000Z"),
      );
      assert.fail("Expected unsupported broker to be rejected");
    } catch (error: any) {
      assert.equal(error.code, "MARKET_DATA_BROKER_NOT_SUPPORTED");
      assert.equal(error.statusCode, 400);
      assert.match(error.message, /requires an Angel One account/);
    }
  });
});
