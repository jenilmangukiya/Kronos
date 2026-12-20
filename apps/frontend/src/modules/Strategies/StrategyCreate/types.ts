import { StrategyInstrumentType, StrategyRuleType, StrategyMode } from "../../../services/strategies/StrategyService";

export interface StrategyFormValues {
  name: string;
  symbol: "NIFTY" | "BANKNIFTY";
  instrumentType: StrategyInstrumentType;
  mode: StrategyMode;
  ruleType: StrategyRuleType;
  triggerPrice: number;
  tradeSide: "BUY" | "SELL";
  tradeQuantity: number;
  tradeToken: string;
  tradeSymbol: string;
  tradeExpiry?: string;
  maxTradesPerDay: number;
  stopLossPercent?: number;
  targetPercent?: number;
  reEntryMode: "NO_REENTRY" | "AFTER_EXIT" | "AFTER_NEW_SIGNAL";
  tradeStrike?: string;
  tradeOptionType?: "CE" | "PE";
  tradeLots?: number;
  strategyType?: string;
  squareOffTime?: string;
  rewardRatio?: number;
  straddleEntryDropPoints?: string | number;
  straddleInitialLots?: string | number;
  straddleQuantityMultiplier?: string | number;
  straddleMaxDoublings?: string | number;
  straddleSingleEntryTarget?: string | number;
  straddleAveragedEntryTarget?: string | number;
}
