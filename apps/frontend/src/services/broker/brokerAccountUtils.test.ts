import assert from "node:assert/strict";
import test from "node:test";
import { getActiveAngelOneAccount } from "./brokerAccountUtils.js";
import type { BrokerAccount } from "./BrokerService";

const angelAccount: BrokerAccount = {
  id: "angel",
  broker: "ANGEL_ONE",
  clientId: "angel-client",
  hasSession: true,
  sessionExpired: false,
  tokenExpiresAt: "2026-12-21T12:00:00.000Z",
  createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-20T00:00:00.000Z",
};

const fyersAccount: BrokerAccount = {
  ...angelAccount,
  id: "fyers",
  broker: "FYERS",
  clientId: "fyers-client",
};

test("selects Angel One when FYERS is listed first", () => {
  assert.equal(getActiveAngelOneAccount([fyersAccount, angelAccount])?.id, "angel");
});

test("selects Angel One when it is listed first", () => {
  assert.equal(getActiveAngelOneAccount([angelAccount, fyersAccount])?.id, "angel");
});

test("does not select inactive or expired Angel One sessions", () => {
  const inactive = { ...angelAccount, id: "inactive", hasSession: false };
  const expired = { ...angelAccount, id: "expired", sessionExpired: true };
  assert.equal(getActiveAngelOneAccount([fyersAccount, inactive, expired]), null);
});
