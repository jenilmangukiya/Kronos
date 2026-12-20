import React from "react";
import { AlertTriangle, Layers } from "lucide-react";
import { computeQuantityProgression } from "./straddleAveraging.utils";

interface QuantityProgressionPreviewProps {
  initialLots: string | number | undefined;
  quantityMultiplier: string | number | undefined;
  maxDoublings: string | number | undefined;
  /** Optional known instrument lot size; never hardcoded if unknown. */
  lotSize?: number | null;
}

export const QuantityProgressionPreview: React.FC<
  QuantityProgressionPreviewProps
> = ({ initialLots, quantityMultiplier, maxDoublings, lotSize }) => {
  const progression = computeQuantityProgression(
    initialLots,
    quantityMultiplier,
    maxDoublings,
  );
  const hasLotSize = typeof lotSize === "number" && Number.isSafeInteger(lotSize) && lotSize > 0;

  return (
    <div className="bg-slate-950/70 border border-slate-800 rounded-xl p-4 space-y-3">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h4 className="text-xs font-bold uppercase tracking-wider text-slate-200 flex items-center gap-2">
          <Layers className="h-4 w-4 text-indigo-400" />
          Dynamic Quantity Progression Preview
        </h4>
        {progression.valid && (
          <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
            <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-300">
              Max entries: <strong className="text-white">{progression.maxTotalEntries}</strong>
            </span>
            <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-300">
              Max / leg: <strong className="text-indigo-400">{progression.maxLotsPerLeg.toLocaleString("en-IN")} lots</strong>
            </span>
            <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-800 text-slate-300">
              Combined (CE+PE): <strong className="text-amber-400">{progression.maxCombinedLots.toLocaleString("en-IN")} lots</strong>
            </span>
          </div>
        )}
      </div>

      {!progression.valid ? (
        <div className="flex items-start gap-2 text-xs text-rose-400 bg-rose-500/10 border border-rose-500/20 rounded-lg p-3">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
          <span>{progression.error}</span>
        </div>
      ) : (
        <>
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400">
                  <th className="py-1.5 pr-3 font-semibold">Entry</th>
                  <th className="py-1.5 px-3 font-semibold text-right">Additional lots / leg</th>
                  <th className="py-1.5 pl-3 font-semibold text-right">Cumulative lots / leg</th>
                  {hasLotSize && (
                    <th className="py-1.5 pl-3 font-semibold text-right">Cumulative qty / leg</th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 font-mono text-slate-200">
                {progression.rows.map((row) => (
                  <tr key={row.entryNumber}>
                    <td className="py-1.5 pr-3 text-slate-300">
                      #{row.entryNumber} {row.entryNumber === 1 ? "(Initial)" : `(Doubling ${row.entryNumber - 1})`}
                    </td>
                    <td className="py-1.5 px-3 text-right">
                      {row.additionalLotsPerLeg.toLocaleString("en-IN")}
                    </td>
                    <td className="py-1.5 pl-3 text-right text-indigo-300 font-semibold">
                      {row.cumulativeLotsPerLeg.toLocaleString("en-IN")}
                    </td>
                    {hasLotSize && (
                      <td className="py-1.5 pl-3 text-right text-slate-400">
                        {(row.cumulativeLotsPerLeg * lotSize!).toLocaleString("en-IN")}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {progression.truncated && (
            <p className="text-[11px] text-amber-400">
              Showing first {progression.rows.length} of {progression.maxTotalEntries} scheduled entries.
            </p>
          )}

          <p className="text-[11px] text-slate-400 leading-relaxed">
            Each averaging purchase multiplies the previous entry quantity for both CE and PE equally.
            {!hasLotSize && " Actual instrument lot size is resolved automatically from the selected option contract at 09:20 IST."}
          </p>
        </>
      )}
    </div>
  );
};
