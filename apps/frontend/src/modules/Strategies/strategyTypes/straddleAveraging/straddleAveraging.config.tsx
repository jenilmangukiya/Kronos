import React from "react";
import { Sliders } from "lucide-react";
import { Card } from "../../../../components/ui/Card";
import { StraddleAveragingForm } from "./StraddleAveragingForm";
import { StraddleAveragingMonitor } from "./monitor/StraddleAveragingMonitor";
import {
  STRADDLE_AVERAGING_TYPE,
  STRADDLE_DEFAULTS,
  buildStraddlePayloads,
  computeQuantityProgression,
  validateStraddleForm,
} from "./straddleAveraging.utils";

export const StraddleAveragingConfig = {
  strategyType: STRADDLE_AVERAGING_TYPE,
  label: "Straddle Averaging",
  description:
    "Monitor the combined premium of an ATM call and put, average paired positions when the premium falls, and exit both legs at the configured profit target or square-off time.",
  locksOptionInstrument: true,
  usesDynamicAtmOptions: true,
  hidesGenericRiskForm: true,
  defaultValues: {
    instrumentType: "OPTION",
    squareOffTime: STRADDLE_DEFAULTS.squareOffTime,
    straddleEntryDropPoints: String(STRADDLE_DEFAULTS.entryDropPoints),
    straddleInitialLots: String(STRADDLE_DEFAULTS.initialLots),
    straddleQuantityMultiplier: String(STRADDLE_DEFAULTS.quantityMultiplier),
    straddleMaxDoublings: String(STRADDLE_DEFAULTS.maxDoublings),
    straddleSingleEntryTarget: String(STRADDLE_DEFAULTS.singleEntryTarget),
    straddleAveragedEntryTarget: String(STRADDLE_DEFAULTS.averagedEntryTarget),
  },
  FormComponent: ({ form, onChange }: { form: any; onChange: (field: any, value: any) => void }) => (
    <StraddleAveragingForm form={form} onChange={onChange} />
  ),
  MonitorComponent: StraddleAveragingMonitor,
  PreviewComponent: ({ strategy }: { strategy: any }) => {
    const rules = strategy?.rules || {};
    const trade = strategy?.trade || {};
    const progression = computeQuantityProgression(
      trade.initialLots,
      trade.quantityMultiplier,
      trade.maxDoublings,
    );

    return (
      <Card className="border-slate-800 bg-slate-900/40 p-4 space-y-3">
        <h4 className="text-sm font-bold text-slate-100 flex items-center gap-2">
          <Sliders className="h-4 w-4 text-indigo-400" />
          Straddle Averaging Configuration
        </h4>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-xs border-t border-slate-800/60 pt-3">
          <div>
            <span className="text-slate-400 block">Underlying</span>
            <span className="text-slate-200 font-semibold">{strategy?.symbol || "-"}</span>
          </div>
          <div>
            <span className="text-slate-400 block">Expiry</span>
            <span className="text-slate-200 font-mono font-semibold">{trade.expiry || "-"}</span>
          </div>
          <div>
            <span className="text-slate-400 block">Session (IST)</span>
            <span className="text-slate-200 font-mono">
              {rules.startTime || "09:20"} – {rules.squareOffTime || "15:15"}
            </span>
          </div>
          <div>
            <span className="text-slate-400 block">Entry Drop</span>
            <span className="text-slate-200 font-mono font-semibold">{rules.entryDropPoints ?? "-"} pts</span>
          </div>
          <div>
            <span className="text-slate-400 block">Lots / Multiplier / Max Doublings</span>
            <span className="text-slate-200 font-mono">
              {trade.initialLots ?? "-"} / {trade.quantityMultiplier ?? "-"}x / {trade.maxDoublings ?? "-"}
            </span>
          </div>
          <div>
            <span className="text-slate-400 block">Targets (Single / Avg)</span>
            <span className="text-emerald-400 font-mono font-semibold">
              +{rules.singleEntryTarget ?? "-"} / +{rules.averagedEntryTarget ?? "-"} pts
            </span>
          </div>
          {progression.valid && (
            <div className="col-span-2 sm:col-span-3 pt-2 border-t border-slate-800/60 text-slate-400">
              Max entries: <strong className="text-slate-200">{progression.maxTotalEntries}</strong>{" "}
              | Max per leg: <strong className="text-indigo-300">{progression.maxLotsPerLeg} lots</strong>{" "}
              | Mode: <strong className="text-blue-400">{strategy?.mode || "PAPER"}</strong>
            </div>
          )}
        </div>
      </Card>
    );
  },
  getSummaryText: (strategy: any) => {
    const rules = strategy?.rules || {};
    const trade = strategy?.trade || {};
    return `${strategy?.symbol || "NIFTY"} ${trade.expiry || ""} · Drop ${rules.entryDropPoints ?? 20}pt · ${trade.initialLots ?? 1}L ×${trade.quantityMultiplier ?? 2} (${trade.maxDoublings ?? 3} doublings) · Target +${rules.singleEntryTarget ?? 50}/+${rules.averagedEntryTarget ?? 10} · EOD ${rules.squareOffTime || "15:15"}`;
  },
  buildRulesPayload: (form: any) => buildStraddlePayloads(form).rules,
  buildTradePayload: (form: any) => buildStraddlePayloads(form).trade,
  buildRiskPayload: (form: any) => buildStraddlePayloads(form).risk,
  isFormValid: (form: any) => validateStraddleForm(form).valid,
};
