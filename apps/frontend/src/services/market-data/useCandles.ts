import { useQuery, UseQueryOptions } from "@tanstack/react-query";
import { AxiosError } from "axios";
import { getStrategyCandles, Candle } from "./candles";
import { Strategy } from "../strategies/StrategyService";

export const useStrategyCandles = (
  strategy: Strategy | null | undefined,
  options?: Partial<UseQueryOptions<Candle[], AxiosError>>
) => {
  const brokerAccountId = strategy?.brokerAccountId;
  const usesUnderlyingCandles =
    strategy?.strategyType === "HIGH_LOW_BREAKOUT_REVERSAL" ||
    strategy?.strategyType === "STRADDLE_AVERAGING";
  const token = usesUnderlyingCandles ? strategy?.rules?.underlyingToken : strategy?.trade?.token;
  const exchange = usesUnderlyingCandles ? strategy?.rules?.underlyingExchange : strategy?.trade?.exchange;

  const isEnabled = Boolean(
    brokerAccountId &&
    token &&
    exchange &&
    // Straddle detail no longer displays the underlying candle chart, and this
    // underlying series is not a valid fallback price for its option legs.
    strategy?.strategyType !== "STRADDLE_AVERAGING"
  );

  return useQuery<Candle[], AxiosError>({
    queryKey: ["market-data", "strategy-candles", strategy?.id],
    queryFn: () => {
      if (!brokerAccountId || !token || !exchange) {
        throw new Error("Missing required strategy trade data for candles");
      }
      return getStrategyCandles({
        brokerAccountId,
        exchange,
        symboltoken: token,
        interval: "FIVE_MINUTE",
      });
    },
    enabled: isEnabled && (options?.enabled ?? true),
    refetchInterval: 30000, // Poll every 30 seconds
    refetchOnWindowFocus: false, // Avoid rate-limiting on tab switches
    retry: 1, // Minimize retry spam on failure
    ...options,
  });
};
