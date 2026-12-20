import React from "react";
import { Layers } from "lucide-react";
import { Card } from "../../../../../components/ui/Card";
import { Badge } from "../../../../../components/ui/Badge";
import { computeQuantityProgression } from "../straddleAveraging.utils";
import type { StraddleMonitorViewModel } from "./types";

interface StraddleQuantityProgressionProps {
  vm: StraddleMonitorViewModel;
}

export const StraddleQuantityProgression: React.FC<
  StraddleQuantityProgressionProps
> = ({ vm }) => {
  const progression = computeQuantityProgression(
    vm.initialLots,
    vm.quantityMultiplier,
    vm.maxDoublings,
    16,
  );

  return (
    <Card className="border-slate-800 bg-slate-900/40 p-4 space-y-3 h-full">
      <div className="flex items-center justify-between border-b border-slate-800/80 pb-2 gap-2">
        <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
          <Layers className="h-4 w-4 text-indigo-400" />
          Quantity Progression
        </h3>
        <Badge
          variant={
            vm.doublingsUsed >= vm.maxDoublings
              ? "warning"
              : vm.entriesCount > 0
                ? "success"
                : "neutral"
          }
          className="text-[10px]"
        >
          {vm.doublingsUsed}/{vm.maxDoublings} doublings
        </Badge>
      </div>

      {/* Summary metrics */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[11px] font-mono">
        <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-2">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Entries</span>
          <strong className="text-slate-100">
            {vm.entriesCount} / {vm.maxTotalEntries}
          </strong>
        </div>
        <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-2">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Current / Leg</span>
          <strong className="text-indigo-300">
            {vm.currentLotsPerLeg}L
            {vm.currentQtyPerLeg > 0 ? ` (${vm.currentQtyPerLeg})` : ""}
          </strong>
        </div>
        <div className="bg-slate-950/60 border border-slate-800/80 rounded-lg p-2 col-span-2 sm:col-span-1">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Max / Leg</span>
          <strong className="text-slate-200">{vm.maxLotsPerLeg}L</strong>
        </div>
      </div>

      {/* Progression table */}
      {progression.valid ? (
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left border-collapse font-mono">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 text-[10px] font-sans uppercase">
                <th className="py-1.5 pr-2">Entry</th>
                <th className="py-1.5 px-2 text-right">Add / Leg</th>
                <th className="py-1.5 px-2 text-right">Cum / Leg</th>
                {vm.lotSize !== null && (
                  <th className="py-1.5 px-2 text-right">Qty / Leg</th>
                )}
                <th className="py-1.5 pl-2 text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/50">
              {progression.rows.map((row) => {
                const isExecuted = row.entryNumber <= vm.entriesCount;
                const isNext =
                  !vm.additionalPurchasesDisabled &&
                  row.entryNumber === vm.entriesCount + 1;

                return (
                  <tr
                    key={row.entryNumber}
                    className={
                      isExecuted
                        ? "bg-emerald-500/5 text-slate-100"
                        : isNext
                          ? "bg-sky-500/5 text-sky-200"
                          : "text-slate-500"
                    }
                  >
                    <td className="py-1.5 pr-2">#{row.entryNumber}</td>
                    <td className="py-1.5 px-2 text-right">
                      {row.additionalLotsPerLeg}L
                    </td>
                    <td className="py-1.5 px-2 text-right font-semibold">
                      {row.cumulativeLotsPerLeg}L
                    </td>
                    {vm.lotSize !== null && (
                      <td className="py-1.5 px-2 text-right">
                        {row.additionalLotsPerLeg * vm.lotSize}
                      </td>
                    )}
                    <td className="py-1.5 pl-2 text-right font-sans">
                      {isExecuted ? (
                        <Badge variant="success" className="text-[9px] !px-1.5 !py-0">
                          Executed
                        </Badge>
                      ) : isNext ? (
                        <Badge variant="info" className="text-[9px] !px-1.5 !py-0">
                          Next
                        </Badge>
                      ) : (
                        <span className="text-[10px] text-slate-500">
                          {vm.additionalPurchasesDisabled ? "Disabled" : "Remaining"}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {progression.truncated && (
            <p className="text-[10px] text-amber-400 mt-2">
              Showing first {progression.rows.length} of {progression.maxTotalEntries} configured entries.
            </p>
          )}
        </div>
      ) : (
        <p className="text-xs text-rose-400">{progression.error}</p>
      )}
    </Card>
  );
};
