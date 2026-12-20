import React from "react";
import { AlertTriangle, CheckCircle2, History } from "lucide-react";
import { Card } from "../../../../../components/ui/Card";
import { Badge } from "../../../../../components/ui/Badge";
import type { StraddleReplaySummaryModel } from "./types";
import {
  formatInrAmount,
  formatIstDateTimeMs,
  formatPoints,
} from "./utils";

interface StraddleReplaySummaryProps {
  summary: StraddleReplaySummaryModel;
}

export const StraddleReplaySummary: React.FC<StraddleReplaySummaryProps> = ({
  summary,
}) => {
  const isFinished = summary.completionStatus !== "RUNNING";

  return (
    <Card className="border-amber-500/25 bg-slate-950/70 p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-2.5">
        <div className="flex items-center gap-2">
          {isFinished ? (
            <CheckCircle2 className="h-4 w-4 text-amber-400" />
          ) : (
            <History className="h-4 w-4 text-amber-400" />
          )}
          <h3 className="text-sm font-bold text-slate-100">
            {isFinished ? "Replay Session Summary" : "Active Replay Session Overview"}
          </h3>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant={summary.outcomeVariant} className="text-[10px] font-semibold">
            {summary.outcomeLabel}
          </Badge>
          <span className="text-[10px] font-mono text-slate-500">
            1m Historical Candles (Non-Tick)
          </span>
        </div>
      </div>

      {/* Explicit historical data fetch error alert */}
      {summary.fetchError && (
        <div className="bg-rose-500/10 border border-rose-500/25 text-rose-300 text-xs p-3 rounded-lg flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-rose-400" />
          <div>
            <p className="font-bold text-rose-200">Historical Data Fetch Failed</p>
            <p className="mt-0.5">{summary.fetchError}</p>
          </div>
        </div>
      )}

      {/* Warning if replay ended with unresolved positions */}
      {isFinished && summary.remainingOpenPositionsCount > 0 && (
        <div className="bg-rose-500/10 border border-rose-500/25 text-rose-300 text-xs p-3 rounded-lg flex items-start gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-rose-400" />
          <span>
            Replay ended with <strong>{summary.remainingOpenPositionsCount}</strong> unresolved open position(s). No exit fill was fabricated.
          </span>
        </div>
      )}

      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3 text-xs font-mono">
        <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-2.5">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Replay Date</span>
          <strong className="text-slate-100">{summary.replayDate || "—"}</strong>
        </div>
        <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-2.5">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Expiry</span>
          <strong className="text-slate-100">{summary.selectedExpiry || "—"}</strong>
        </div>
        <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-2.5">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Locked Strike</span>
          <strong className="text-indigo-300">
            {summary.lockedStrike !== null ? summary.lockedStrike : "—"}
          </strong>
        </div>
        <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-2.5">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Initial Combined</span>
          <strong className="text-slate-100">{formatPoints(summary.initialCombinedPremium)}</strong>
        </div>
        <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-2.5">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Paired Buys / Max Lots</span>
          <strong className="text-slate-100">
            {summary.pairedPurchasesCount} ({summary.maxAccumulatedLotsPerLeg}L/leg)
          </strong>
        </div>
        <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-2.5">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Orders (Buy / Sell)</span>
          <strong className="text-slate-100">
            {summary.totalBuyOrders} / {summary.totalSellOrders}
          </strong>
        </div>
        <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-2.5">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Final Weighted Avg</span>
          <strong className="text-amber-300">{formatPoints(summary.finalWeightedAverage)}</strong>
        </div>
        <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-2.5">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Exit Target</span>
          <strong className="text-emerald-400">{formatPoints(summary.exitTargetAtCompletion)}</strong>
        </div>
        <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-2.5">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Actual Exit Combined</span>
          <strong className="text-slate-100">{formatPoints(summary.actualExitCombinedPremium)}</strong>
        </div>
        <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-2.5">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Exit Reason</span>
          <strong className="text-slate-200">{summary.exitReason || "—"}</strong>
        </div>
        <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-2.5">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Exit Timestamp (IST)</span>
          <strong className="text-slate-300 text-[10px]">
            {formatIstDateTimeMs(summary.exitTimestampMs)}
          </strong>
        </div>
        <div className="bg-slate-900/50 border border-slate-800 rounded-lg p-2.5">
          <span className="text-[9px] uppercase text-slate-500 block font-sans">Gross Realized P&amp;L</span>
          <strong
            className={
              summary.grossRealizedPnl > 0
                ? "text-emerald-400"
                : summary.grossRealizedPnl < 0
                  ? "text-rose-400"
                  : "text-slate-200"
            }
          >
            {formatInrAmount(summary.grossRealizedPnl)}
          </strong>
        </div>
      </div>

      {/* Data coverage & warnings */}
      {summary.dataQuality && (
        <div className="text-[11px] text-slate-400 flex flex-wrap gap-x-5 gap-y-1 border-t border-slate-800/70 pt-2.5 font-mono">
          <span>
            Evaluated: <strong className="text-slate-200">{summary.dataQuality.evaluatedEvents}/{summary.dataQuality.totalLogicalEvents}</strong>
          </span>
          <span>
            Missing Option Bars: <strong className={summary.dataQuality.missingOptionEvents > 0 ? "text-amber-400" : "text-slate-200"}>{summary.dataQuality.missingOptionEvents}</strong>
          </span>
          <span>
            Duplicates Removed: <strong className="text-slate-200">{summary.dataQuality.duplicateCandlesRemoved}</strong>
          </span>
          <span>
            Invalid Dropped: <strong className="text-slate-200">{summary.dataQuality.invalidCandlesDropped}</strong>
          </span>
          <span>
            Open Remaining: <strong className={summary.remainingOpenPositionsCount > 0 ? "text-rose-400" : "text-emerald-400"}>{summary.remainingOpenPositionsCount}</strong>
          </span>
        </div>
      )}

      {summary.warnings.length > 0 && (
        <div className="bg-amber-500/10 border border-amber-500/20 rounded-lg p-3 space-y-1">
          <p className="text-[11px] font-bold text-amber-300">
            Historical Data Warnings ({summary.warnings.length})
          </p>
          <ul className="list-disc list-inside text-[11px] text-amber-200/90 space-y-0.5 max-h-28 overflow-y-auto">
            {summary.warnings.slice(0, 20).map((w, idx) => (
              <li key={idx}>{w}</li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
};
