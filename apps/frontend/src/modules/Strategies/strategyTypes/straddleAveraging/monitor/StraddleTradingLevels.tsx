import React from "react";
import { Sliders } from "lucide-react";
import { Card } from "../../../../../components/ui/Card";
import type { StraddleMonitorViewModel } from "./types";
import { formatPoints, formatSignedPoints } from "./utils";

interface StraddleTradingLevelsProps {
  vm: StraddleMonitorViewModel;
}

export const StraddleTradingLevels: React.FC<StraddleTradingLevelsProps> = ({
  vm,
}) => {
  const rows = [
    {
      label: "Initial 09:20 Observation",
      value: formatPoints(vm.initialCombinedPremium),
      tone: "text-slate-200",
    },
    {
      label: "Current Observation Ref",
      value: formatPoints(vm.observationReference),
      tone: "text-slate-200",
    },
    {
      label: "First Entry Combined",
      value: formatPoints(vm.firstEntryCombinedPremium),
      tone: "text-slate-200",
    },
    {
      label: "Last Entry Combined",
      value: formatPoints(vm.lastEntryCombinedPremium),
      tone: "text-slate-200",
    },
    {
      label: "Next Purchase Threshold",
      value: vm.additionalPurchasesDisabled
        ? "Disabled"
        : formatPoints(vm.nextPurchaseThreshold),
      tone: vm.additionalPurchasesDisabled ? "text-amber-400" : "text-sky-300",
    },
    {
      label: "Distance to Next Buy",
      value: vm.additionalPurchasesDisabled
        ? "—"
        : formatSignedPoints(vm.distanceToNextPurchase),
      tone: "text-slate-300",
    },
    {
      label: "Weighted Avg Entry",
      value:
        vm.entriesCount > 0 ? formatPoints(vm.weightedAvgCombinedEntry) : "—",
      tone: "text-amber-300",
    },
    {
      label: "Current Exit Target",
      value: vm.entriesCount > 0 ? formatPoints(vm.exitTarget) : "—",
      tone: "text-emerald-400",
    },
    {
      label: "Distance to Exit Target",
      value:
        vm.entriesCount > 0
          ? formatSignedPoints(vm.distanceToExitTarget)
          : "—",
      tone: "text-slate-300",
    },
  ];

  return (
    <Card className="border-slate-800 bg-slate-900/40 p-4 space-y-3 h-full">
      <div className="flex items-center justify-between border-b border-slate-800/80 pb-2">
        <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
          <Sliders className="h-4 w-4 text-indigo-400" />
          Trading Levels (Combined Premium)
        </h3>
        <span className="text-[10px] text-slate-500 font-mono">No Stop Loss</span>
      </div>

      <div className="divide-y divide-slate-800/50 text-xs">
        {rows.map((row) => (
          <div
            key={row.label}
            className="flex items-center justify-between py-2 gap-3"
          >
            <span className="text-slate-400">{row.label}</span>
            <span className={`font-mono font-semibold ${row.tone}`}>
              {row.value}
            </span>
          </div>
        ))}
      </div>
    </Card>
  );
};
