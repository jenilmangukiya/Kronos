import React from "react";
import { Input } from "../../../../components/ui/Input";
import { Select } from "../../../../components/ui/Select";
import { StrategyFormValues } from "../types";
import { SYMBOL_OPTIONS, INSTRUMENT_TYPE_OPTIONS } from "../constants";
import { getAllStrategyConfigs, getStrategyTypeConfig } from "../../strategyTypes";

interface StrategyBasicFormProps {
  form: StrategyFormValues;
  onChange: (field: keyof StrategyFormValues, value: any) => void;
  isEditMode?: boolean;
}

export const StrategyBasicForm: React.FC<StrategyBasicFormProps> = ({ form, onChange, isEditMode }) => {
  const allConfigs = getAllStrategyConfigs();
  const currentConfig = getStrategyTypeConfig(form.strategyType || "PRICE_BREAKOUT");
  const locksOption = Boolean(
    currentConfig?.locksOptionInstrument || form.strategyType === "HIGH_LOW_BREAKOUT_REVERSAL"
  );

  return (
    <div className="space-y-4">
      <h3 className="text-base font-bold text-slate-200 border-b border-slate-800 pb-2">
        1. General Settings
      </h3>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Input
          label="Strategy Name"
          placeholder="e.g. NIFTY Straddle Averaging"
          value={form.name}
          onChange={(e) => onChange("name", e.target.value)}
        />

        <Select
          label="Base Index Symbol"
          value={form.symbol}
          options={SYMBOL_OPTIONS}
          onChange={(e) => onChange("symbol", e.target.value)}
        />

        <div className="w-full">
          <Select
            label="Strategy Type"
            value={form.strategyType || "PRICE_BREAKOUT"}
            disabled={isEditMode}
            options={allConfigs.map((cfg) => ({
              value: cfg.strategyType,
              label: cfg.label,
            }))}
            onChange={(e) => {
              const val = e.target.value;
              const nextConfig = getStrategyTypeConfig(val);
              onChange("strategyType", val);
              if (nextConfig?.locksOptionInstrument || val === "HIGH_LOW_BREAKOUT_REVERSAL") {
                onChange("instrumentType", "OPTION");
              }
              if (nextConfig?.defaultValues) {
                for (const [k, v] of Object.entries(nextConfig.defaultValues)) {
                  onChange(k as keyof StrategyFormValues, v);
                }
              }
            }}
          />
          {currentConfig?.description && (
            <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
              {currentConfig.description}
            </p>
          )}
        </div>

        {!locksOption ? (
          <Select
            label="Instrument Type"
            value={form.instrumentType}
            options={INSTRUMENT_TYPE_OPTIONS}
            onChange={(e) => onChange("instrumentType", e.target.value)}
          />
        ) : (
          <div className="w-full">
            <label className="block text-sm font-medium text-slate-400 mb-1.5">
              Instrument Type
            </label>
            <div className="w-full bg-slate-900/60 border border-slate-800 rounded-lg px-3.5 py-2 text-sm text-slate-400 select-none font-semibold">
              OPTION (Required for {currentConfig?.label || form.strategyType})
            </div>
          </div>
        )}

        <div className="w-full">
          <label className="block text-sm font-medium text-slate-400 mb-1.5">
            Trading Mode
          </label>
          <div className="w-full bg-slate-900/60 border border-slate-800 rounded-lg px-3.5 py-2 text-sm text-slate-400 select-none">
            PAPER (Live trading is currently locked)
          </div>
        </div>
      </div>
    </div>
  );
};
