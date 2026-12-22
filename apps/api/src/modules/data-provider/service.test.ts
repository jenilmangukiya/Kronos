import assert from "node:assert/strict";
import test from "node:test";
import { DataProviderService } from "./service.js";

test("FYERS OAuth state is scoped to its provider account and consumed once without touching broker sessions", async () => {
  const account = { id: "provider-1", userId: "user-1", provider: "FYERS", clientId: "fyers-app", apiKey: "secret", accessToken: null, tokenExpiresAt: null };
  let state: any = { state: "single-use", userId: "user-1", dataProviderAccountId: account.id, expiresAt: new Date(Date.now() + 60_000) };
  const angelSession = { id: "angel-1", accessToken: "angel-session", feedToken: "angel-feed" };
  const db: any = {
    dataProviderOAuthState: {},
    dataProviderAccount: { async findFirst() { return account; }, async update({ data }: any) { Object.assign(account, data); return account; } },
    brokerAccount: { async findUnique() { return angelSession; } },
    async $transaction(run: any) {
      return run({
        dataProviderOAuthState: {
          async findUnique() { return state; },
          async deleteMany({ where }: any) { if (!state || state.state !== where.state || state.dataProviderAccountId !== where.dataProviderAccountId) return { count: 0 }; state = null; return { count: 1 }; },
        },
        dataProviderAccount: { async findFirst() { return account; } },
      });
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ s: "ok", access_token: "fyers-session" }));
  try {
    const service = new DataProviderService(db);
    assert.equal(await service.completeLogin({ state: "single-use", authCode: "mock-code" }), "FYERS is connected. You can close this tab and return to Kronos.");
    assert.equal(account.accessToken, "fyers-session");
    assert.equal((await db.brokerAccount.findUnique()).accessToken, "angel-session");
    await assert.rejects(service.completeLogin({ state: "single-use", authCode: "mock-code" }), { code: "DATA_PROVIDER_OAUTH_STATE_INVALID" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
