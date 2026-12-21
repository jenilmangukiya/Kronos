import { AppError } from "../../errors/app-error.js";

export const FYERS_EXPIRED_INTRADAY_DAILY_LIMIT = 10;

export interface FyersRequestUsageStore {
  fyersExpiredRequestUsage: {
    upsert(input: {
      where: {
        brokerAccountId_tradingDate: {
          brokerAccountId: string;
          tradingDate: string;
        };
      };
      create: { brokerAccountId: string; tradingDate: string };
      update: Record<string, never>;
    }): Promise<unknown>;
    updateMany(input: {
      where: {
        brokerAccountId: string;
        tradingDate: string;
        usedCount: { lt: number };
      };
      data: { usedCount: { increment: number } };
    }): Promise<{ count: number }>;
  };
}

export async function reserveFyersExpiredRequest(
  store: FyersRequestUsageStore,
  brokerAccountId: string,
  tradingDate: string,
) {
  const where = {
    brokerAccountId_tradingDate: { brokerAccountId, tradingDate },
  };
  await store.fyersExpiredRequestUsage.upsert({
    where,
    create: { brokerAccountId, tradingDate },
    update: {},
  });
  const reservation = await store.fyersExpiredRequestUsage.updateMany({
    where: {
      brokerAccountId,
      tradingDate,
      usedCount: { lt: FYERS_EXPIRED_INTRADAY_DAILY_LIMIT },
    },
    data: { usedCount: { increment: 1 } },
  });
  if (reservation.count !== 1)
    throw new AppError(
      "FYERS Standard plan limit of 10 expired intraday requests has been reached for today. Try again after the daily reset.",
      429,
      "FYERS_DAILY_LIMIT_REACHED",
    );
}
