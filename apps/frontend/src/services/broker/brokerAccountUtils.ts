import type { BrokerAccount } from "./BrokerService";

export const getActiveAngelOneAccount = (
  accounts: BrokerAccount[],
): BrokerAccount | null =>
  accounts.find(
    (account) =>
      account.broker === "ANGEL_ONE" &&
      account.hasSession &&
      !account.sessionExpired,
  ) ?? null;
