import { AppError } from "../../errors/app-error.js";

export interface ReplayMarketDataAccount {
  broker: string;
  apiKey: string | null;
  accessToken: string | null;
  tokenExpiresAt: Date | null;
}

export function assertReplayMarketDataAccount(
  account: ReplayMarketDataAccount,
  now = new Date(),
): void {
  if (account.broker !== "ANGEL_ONE") {
    throw new AppError(
      "Historical replay candles currently require an Angel One account. Select an active Angel One account before starting replay.",
      400,
      "MARKET_DATA_BROKER_NOT_SUPPORTED",
    );
  }

  if (!account.apiKey || !account.accessToken) {
    throw new AppError(
      "Angel One session is missing. Reconnect the account before starting replay.",
      400,
      "BROKER_SESSION_MISSING",
    );
  }

  if (!account.tokenExpiresAt || account.tokenExpiresAt <= now) {
    throw new AppError(
      "Angel One session expired. Reconnect the account before starting replay.",
      401,
      "BROKER_SESSION_EXPIRED",
    );
  }
}
