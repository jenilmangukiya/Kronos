import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { FyersHistoricalProvider } from "./fyers-historical.provider.js";

const originalFetch = globalThis.fetch;

test("exchanges FYERS authorization codes on the backend using the App ID hash", async () => {
  const bodies: Record<string, string>[] = [];
  globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, string>);
    return new Response(
      JSON.stringify({ s: "ok", access_token: "test-access-token" }),
    );
  };
  try {
    const result = await new FyersHistoricalProvider().exchangeAuthCode(
      "app-id",
      "secret-key",
      "auth-code",
    );
    const body = bodies[0]!;
    assert.equal(body.grant_type, "authorization_code");
    assert.equal(body.code, "auth-code");
    assert.equal(
      body.appIdHash,
      createHash("sha256").update("app-id:secret-key").digest("hex"),
    );
    assert.equal(result.accessToken, "test-access-token");
    assert.ok(result.tokenExpiresAt instanceof Date);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function candleResponse(date: string) {
  const start = Date.parse(`${date}T09:15:00+05:30`) / 1000;
  const candles = Array.from({ length: 390 }, (_, i) => [
    start + i * 60,
    100,
    102,
    99,
    101,
    50,
  ]);
  return {
    s: "ok",
    columns: ["timestamp", "open", "high", "low", "close", "volume"],
    candles,
  };
}

test("fetches FYERS-returned contract symbols and normalizes only 375 in-session candles", async () => {
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        s: "ok",
        data: {
          contracts: {
            options: ["NSE:NIFTY26D1525650CE", "NSE:NIFTY26D1525650PE"],
          },
        },
      }),
    );
  try {
    const provider = new FyersHistoricalProvider();
    const contracts = await provider.getOptionContracts({
      accountId: "account",
      userId: "user",
      appId: "app",
      accessToken: "token",
      expiry: "2026-12-15",
      replayExpiry: "15DEC2026",
    });
    assert.deepEqual(
      contracts.map((c) => [c.symbol, c.strike, c.optionType]),
      [
        ["NSE:NIFTY26D1525650CE", 25650, "CE"],
        ["NSE:NIFTY26D1525650PE", 25650, "PE"],
      ],
    );
    assert.ok(contracts.every((contract) => contract.expiry === "15DEC2026"));
    globalThis.fetch = async () =>
      new Response(JSON.stringify(candleResponse("2026-12-11")));
    let reservations = 0;
    const params = {
      accountId: "account",
      userId: "user",
      appId: "app",
      accessToken: "token",
      symbol: contracts[0]!.symbol,
      date: "2026-12-11",
      reserveRequest: async () => {
        reservations++;
      },
    };
    const [a, b] = await Promise.all([
      provider.getOptionCandles(params),
      provider.getOptionCandles(params),
    ]);
    assert.equal(a.length, 375);
    assert.equal(b.length, 375);
    assert.equal(
      new Date(a[0]!.time * 1000).toISOString(),
      "2026-12-11T03:45:00.000Z",
    );
    assert.equal(
      new Date(a.at(-1)!.time * 1000).toISOString(),
      "2026-12-11T09:59:00.000Z",
    );
    assert.equal(reservations, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not deduplicate in-flight requests across provider accounts or users", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return new Response(JSON.stringify(candleResponse("2026-12-11")));
  };
  try {
    const provider = new FyersHistoricalProvider();
    const base = { appId: "app", accessToken: "token", symbol: "NSE:NIFTY26D1525650CE", date: "2026-12-11", reserveRequest: async () => {} };
    await Promise.all([
      provider.getOptionCandles({ ...base, accountId: "a", userId: "u" }),
      provider.getOptionCandles({ ...base, accountId: "b", userId: "u" }),
      provider.getOptionCandles({ ...base, accountId: "a", userId: "v" }),
    ]);
    assert.equal(calls, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("stops on missing, malformed, duplicate, unordered and expired-auth responses", async () => {
  const provider = new FyersHistoricalProvider();
  try {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ s: "no_data", candles: [] }));
    await assert.rejects(
      provider.getOptionCandles({
        accountId: "account",
        userId: "user",
        appId: "a",
        accessToken: "t",
        symbol: "NSE:NIFTY26D1525650CE",
        date: "2026-12-11",
        reserveRequest: async () => {},
      }),
      { code: "FYERS_HISTORICAL_DATA_UNAVAILABLE" },
    );

    const incomplete = candleResponse("2026-12-11");
    incomplete.candles = incomplete.candles.slice(0, 370);
    globalThis.fetch = async () => new Response(JSON.stringify(incomplete));
    await assert.rejects(
      provider.getOptionCandles({
        accountId: "account",
        userId: "user",
        appId: "a",
        accessToken: "t",
        symbol: "NSE:NIFTY26D1525650CE",
        date: "2026-12-11",
        reserveRequest: async () => {},
      }),
      { code: "FYERS_INCOMPLETE_SESSION" },
    );

    const duplicate = candleResponse("2026-12-11");
    duplicate.candles[1] = duplicate.candles[0]!;
    globalThis.fetch = async () => new Response(JSON.stringify(duplicate));
    await assert.rejects(
      provider.getOptionCandles({
        accountId: "account",
        userId: "user",
        appId: "a",
        accessToken: "t",
        symbol: "NSE:NIFTY26D1525650CE",
        date: "2026-12-11",
        reserveRequest: async () => {},
      }),
      { code: "FYERS_DUPLICATE_CANDLES" },
    );

    const unordered = candleResponse("2026-12-11");
    [unordered.candles[1], unordered.candles[2]] = [
      unordered.candles[2]!,
      unordered.candles[1]!,
    ];
    globalThis.fetch = async () => new Response(JSON.stringify(unordered));
    await assert.rejects(
      provider.getOptionCandles({
        accountId: "account",
        userId: "user",
        appId: "a",
        accessToken: "t",
        symbol: "NSE:NIFTY26D1525650CE",
        date: "2026-12-11",
        reserveRequest: async () => {},
      }),
      { code: "FYERS_UNORDERED_CANDLES" },
    );

    const invalid = candleResponse("2026-12-11");
    invalid.candles[20] = [invalid.candles[20]![0]!, 100, 90, 95, 101, 50];
    globalThis.fetch = async () => new Response(JSON.stringify(invalid));
    await assert.rejects(
      provider.getOptionCandles({
        accountId: "account",
        userId: "user",
        appId: "a",
        accessToken: "t",
        symbol: "NSE:NIFTY26D1525650CE",
        date: "2026-12-11",
        reserveRequest: async () => {},
      }),
      { code: "FYERS_INVALID_CANDLE" },
    );

    globalThis.fetch = async () =>
      new Response(
        JSON.stringify({ s: "error", code: -8, message: "invalid token" }),
      );
    await assert.rejects(
      provider.getOptionContracts({
        accountId: "account",
        userId: "user",
        appId: "a",
        accessToken: "expired",
        expiry: "2026-12-15",
      }),
      { code: "FYERS_SESSION_EXPIRED" },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
