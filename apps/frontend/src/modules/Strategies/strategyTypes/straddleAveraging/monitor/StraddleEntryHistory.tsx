import React from "react";
import { ListOrdered } from "lucide-react";
import { Card } from "../../../../../components/ui/Card";
import type { StraddleEntryHistoryRow } from "./types";
import { formatIstTimeMs, formatPoints } from "./utils";

interface StraddleEntryHistoryProps {
  entries: StraddleEntryHistoryRow[];
}

export const StraddleEntryHistory: React.FC<StraddleEntryHistoryProps> = ({
  entries,
}) => {
  return (
    <Card className="border-slate-800 bg-slate-900/40 p-4 space-y-3">
      <div className="flex items-center justify-between border-b border-slate-800/80 pb-2">
        <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
          <ListOrdered className="h-4 w-4 text-indigo-400" />
          Confirmed Paired Entry History ({entries.length})
        </h3>
        <span className="text-[10px] text-slate-500">
          Historical weighted average &amp; target reflect state immediately after each entry
        </span>
      </div>

      {entries.length === 0 ? (
        <div className="text-center py-8 text-xs text-slate-500">
          No confirmed paired purchases yet.
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs font-mono text-slate-200 border-collapse">
            <thead>
              <tr className="border-b border-slate-800 text-slate-400 text-[10px] font-sans uppercase tracking-wider">
                <th className="py-2 pr-3">Entry #</th>
                <th className="py-2 px-2">Time (IST)</th>
                <th className="py-2 px-2 text-right">CE Price</th>
                <th className="py-2 px-2 text-right">PE Price</th>
                <th className="py-2 px-2 text-right">Combined</th>
                <th className="py-2 px-2 text-right">Add Lots/Leg</th>
                <th className="py-2 px-2 text-right">Qty/Leg</th>
                <th className="py-2 px-2 text-right">Cum Lots/Leg</th>
                <th className="py-2 px-2 text-right">W.Avg After</th>
                <th className="py-2 pl-2 text-right">Target After</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/50">
              {entries.map((row) => (
                <tr key={row.executionId} className="hover:bg-slate-900/50">
                  <td className="py-2 pr-3 font-bold text-indigo-300">
                    #{row.entryNumber}
                  </td>
                  <td className="py-2 px-2 text-slate-400">
                    {formatIstTimeMs(row.executedAtMs)}
                  </td>
                  <td className="py-2 px-2 text-right text-sky-300">
                    {formatPoints(row.cePrice)}
                  </td>
                  <td className="py-2 px-2 text-right text-pink-300">
                    {formatPoints(row.pePrice)}
                  </td>
                  <td className="py-2 px-2 text-right font-bold text-white">
                    {formatPoints(row.combinedPremium)}
                  </td>
                  <td className="py-2 px-2 text-right">{row.lotsPerLeg}</td>
                  <td className="py-2 px-2 text-right text-slate-300">
                    {row.qtyPerLeg}
                  </td>
                  <td className="py-2 px-2 text-right font-semibold text-indigo-200">
                    {row.cumulativeLotsPerLeg}
                  </td>
                  <td className="py-2 px-2 text-right text-amber-300">
                    {formatPoints(row.weightedAvgAfterEntry)}
                  </td>
                  <td className="py-2 pl-2 text-right text-emerald-400 font-semibold">
                    {formatPoints(row.exitTargetAfterEntry)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
};
