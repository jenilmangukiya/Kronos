import React from "react";
import { PriceBreakoutConfig } from "./priceBreakout.config";
import { HighLowBreakoutReversalConfig } from "./highLowBreakoutReversal.config";
import { StraddleAveragingConfig } from "./straddleAveraging/straddleAveraging.config";

export interface StrategyTypeConfig {
  strategyType: string;
  label: string;
  description: string;
  defaultValues: Record<string, any>;
  locksOptionInstrument?: boolean;
  usesDynamicAtmOptions?: boolean;
  hidesGenericRiskForm?: boolean;
  FormComponent: React.FC<{
    form: any;
    onChange: (field: any, value: any) => void;
    underlyingLtp?: number;
    triggerPriceWarning: string | null;
  }>;
  PreviewComponent: React.FC<{
    strategy: any;
  }>;
  RuntimeSignalComponent?: React.FC<{
    runtimeStatus: any;
    strategy: any;
    candles?: any[];
    positions?: any[];
  }>;
  MonitorComponent?: React.FC<{
    strategy: any;
    runtimeStatus: any;
    positions: any[];
    orders: any[];
    logs: any[];
    realtimeConnected: boolean;
    replaySession: any | null;
    chartHeight?: number;
  }>;
  getSummaryText: (strategy: any) => string;
  buildRulesPayload: (form: any) => any;
  buildTradePayload?: (form: any) => any;
  buildRiskPayload?: (form: any) => any;
  isFormValid: (form: any) => boolean;
}

const registry: Record<string, StrategyTypeConfig> = {
  PRICE_BREAKOUT: PriceBreakoutConfig as StrategyTypeConfig,
  HIGH_LOW_BREAKOUT_REVERSAL: HighLowBreakoutReversalConfig as StrategyTypeConfig,
  STRADDLE_AVERAGING: StraddleAveragingConfig as StrategyTypeConfig,
};

export const getStrategyTypeConfig = (type: string): StrategyTypeConfig | undefined => {
  return registry[type];
};

export const getAllStrategyConfigs = (): StrategyTypeConfig[] => {
  return Object.values(registry);
};
