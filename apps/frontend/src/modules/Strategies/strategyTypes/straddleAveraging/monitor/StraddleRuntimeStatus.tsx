import React from "react";
import {
  Activity,
  AlertTriangle,
  Clock,
  Info,
  ShieldAlert,
  Target,
  TrendingDown,
  Wallet,
} from "lucide-react";
import { Card } from "../../../../../components/ui/Card";
import { Badge } from "../../../../../components/ui/Badge";
import type { StraddleMonitorViewModel } from "./types";
import {
  formatInrAmount,
  formatIstTimeMs,
  formatPoints,
  formatSignedPoints,
} from "./utils";

interface StraddleRuntimeStatusProps {
  vm: StraddleMonitorViewModel;
}

export const StraddleRuntimeStatus: React.FC<StraddleRuntimeStatusProps> = ({
  vm,
}) => {
  return (
    <div className="space-y-4">
      {/* Live activation guard notice (Live mode only, when gated OFF) */}
      {vm.source === "LIVE" && !vm.livePaperEnabled && (
        <div className="bg-amber-500/10 border border-amber-500/20 text-amber-300 text-xs p-3.5 rounded-xl flex items-start gap-2.5">
          <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-amber-400" />
          <div>
            <p className="font-semibold text-amber-200">
              Live Paper Execution Gated OFF
            </p>
            <p className="text-slate-300 mt-0.5">
              Live paper execution remains disabled on the backend pending real PostgreSQL verification. Market Replay is independently usable below to simulate historical sessions.
            </p>
          </div>
        </div>
      )}

      {/* Critical health banners */}
      {(vm.recoveryRequired || vm.degraded || vm.pendingExit) && (
        <div className="bg-rose-500/10 border border-rose-500/25 text-rose-300 text-xs p-3.5 rounded-xl flex items-start gap-2.5">
          <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-rose-400" />
          <div className="space-y-0.5">
            <p className="font-bold text-rose-200">
              {vm.recoveryRequired
                ? "Recovery Required"
                : vm.degraded
                  ? "Execution Degraded"
                  : "Exit Pending"}
            </p>
            <p>{vm.explanation}</p>
          </div>
        </div>
      )}

      {/* Human-readable current state explanation */}
      <div className="bg-indigo-500/10 border border-indigo-500/20 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-start gap-2.5 text-xs">
          <Info className="h-4 w-4 text-indigo-400 shrink-0 mt-0.5" />
          <div>
            <span className="text-[10px] uppercase tracking-wider font-bold text-indigo-300 block">
              Current Strategy State
            </span>
            <p className="text-slate-100 font-medium mt-0.5">{vm.explanation}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Badge variant={vm.phase.variant} className="font-semibold">
            {vm.phase.label}
          </Badge>
          <span className="text-[11px] font-mono text-slate-400 flex items-center gap-1">
            <Clock className="h-3.5 w-3.5" />
            {formatIstTimeMs(vm.currentTimestampMs)} IST
          </span>
        </div>
      </div>

      {/* Top Priority KPI Cards (visible above the fold) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {/* 1. Current Combined Premium */}
        <Card className="border-slate-800 bg-slate-900/50 p-4 flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[10px] uppercase font-bold tracking-wider text-slate-400 flex items-center gap-1.5">
              <Activity className="h-3.5 w-3.5 text-indigo-400" />
              Combined Premium (pts)
            </span>
            {vm.isQuoteStaleOrMissing && (
              <Badge variant="warning" className="text-[9px]">
                {vm.quoteFreshness}
              </Badge>
            )}
          </div>
          <div className="mt-2">
            <div className="text-2xl font-extrabold font-mono text-white">
              {formatPoints(vm.currentCombinedPremium)}
              {vm.currentCombinedPremium !== null && (
                <span className="text-xs font-normal text-slate-400 ml-1">pts</span>
              )}
            </div>
            <div className="flex items-center gap-3 mt-1.5 text-[11px] font-mono text-slate-400">
              <span>CE: <strong className="text-sky-400">{formatPoints(vm.currentCePrice)}</strong></span>
              <span>PE: <strong className="text-pink-400">{formatPoints(vm.currentPePrice)}</strong></span>
            </div>
          </div>
        </Card>

        {/* 2. Gross P&L */}
        <Card className="border-slate-800 bg-slate-900/50 p-4 flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[10px] uppercase font-bold tracking-wider text-slate-400 flex items-center gap-1.5">
              <Wallet className="h-3.5 w-3.5 text-emerald-400" />
              Gross P&amp;L (INR)
            </span>
            <span className="text-[10px] text-slate-500">Excl. fees</span>
          </div>
          <div className="mt-2">
            <div
              className={`text-2xl font-extrabold font-mono ${
                vm.totalPnl > 0
                  ? "text-emerald-400"
                  : vm.totalPnl < 0
                    ? "text-rose-400"
                    : "text-slate-200"
              }`}
            >
              {formatInrAmount(vm.totalPnl)}
            </div>
            <div className="flex items-center gap-3 mt-1.5 text-[11px] font-mono text-slate-400">
              <span>
                Unrl:{" "}
                <strong
                  className={
                    (vm.unrealizedPnl ?? 0) > 0
                      ? "text-emerald-400"
                      : (vm.unrealizedPnl ?? 0) < 0
                        ? "text-rose-400"
                        : "text-slate-300"
                  }
                >
                  {formatInrAmount(vm.unrealizedPnl)}
                </strong>
              </span>
              <span>
                Real:{" "}
                <strong
                  className={
                    vm.realizedPnl > 0
                      ? "text-emerald-400"
                      : vm.realizedPnl < 0
                        ? "text-rose-400"
                        : "text-slate-300"
                  }
                >
                  {formatInrAmount(vm.realizedPnl)}
                </strong>
              </span>
            </div>
          </div>
        </Card>

        {/* 3. Next Purchase Threshold & Qty */}
        <Card className="border-slate-800 bg-slate-900/50 p-4 flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[10px] uppercase font-bold tracking-wider text-slate-400 flex items-center gap-1.5">
              <TrendingDown className="h-3.5 w-3.5 text-sky-400" />
              Next Purchase
            </span>
            <span className="text-[10px] font-mono text-slate-400">
              {vm.entriesCount}/{vm.maxTotalEntries} entries
            </span>
          </div>
          <div className="mt-2">
            {vm.additionalPurchasesDisabled ? (
              <div className="text-sm font-bold text-amber-400">
                {vm.phase.rawPhase === "COMPLETED"
                  ? "Cycle Completed"
                  : "Max Doublings Reached"}
              </div>
            ) : (
              <div className="text-2xl font-extrabold font-mono text-sky-300">
                {formatPoints(vm.nextPurchaseThreshold)}
                {vm.nextPurchaseThreshold !== null && (
                  <span className="text-xs font-normal text-slate-400 ml-1">pts</span>
                )}
              </div>
            )}
            <div className="flex items-center justify-between mt-1.5 text-[11px] font-mono text-slate-400">
              <span>
                {vm.nextEligibleLotsPerLeg !== null
                  ? `Next: ${vm.nextEligibleLotsPerLeg}L/leg${vm.nextEligibleQtyPerLeg !== null ? ` (${vm.nextEligibleQtyPerLeg})` : ""}`
                  : "Additional buys disabled"}
              </span>
              {vm.distanceToNextPurchase !== null && (
                <span className="text-slate-300">
                  {formatSignedPoints(vm.distanceToNextPurchase)}
                </span>
              )}
            </div>
          </div>
        </Card>

        {/* 4. Exit Target */}
        <Card className="border-slate-800 bg-slate-900/50 p-4 flex flex-col justify-between">
          <div className="flex items-center justify-between">
            <span className="text-[10px] uppercase font-bold tracking-wider text-slate-400 flex items-center gap-1.5">
              <Target className="h-3.5 w-3.5 text-emerald-400" />
              Exit Target
            </span>
            <span className="text-[10px] font-mono text-slate-500">
              EOD {vm.squareOffTime}
            </span>
          </div>
          <div className="mt-2">
            <div className="text-2xl font-extrabold font-mono text-emerald-400">
              {formatPoints(vm.exitTarget)}
              {vm.exitTarget !== null && (
                <span className="text-xs font-normal text-slate-400 ml-1">pts</span>
              )}
            </div>
            <div className="flex items-center justify-between mt-1.5 text-[11px] font-mono text-slate-400">
              <span>
                W.Avg:{" "}
                <strong className="text-amber-300">
                  {formatPoints(vm.weightedAvgCombinedEntry)}
                </strong>
              </span>
              {vm.distanceToExitTarget !== null && (
                <span className="text-slate-300">
                  {formatSignedPoints(vm.distanceToExitTarget)}
                </span>
              )}
            </div>
          </div>
        </Card>
      </div>

      {/* Compact Runtime Metadata Strip */}
      <Card className="border-slate-800 bg-slate-900/30 px-4 py-3">
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3 text-xs">
          <div>
            <span className="text-[10px] uppercase text-slate-500 font-semibold block">Underlying</span>
            <span className="text-slate-200 font-bold">{vm.underlying}</span>
          </div>
          <div>
            <span className="text-[10px] uppercase text-slate-500 font-semibold block">Expiry</span>
            <span className="text-slate-200 font-mono font-semibold">{vm.selectedExpiry || "—"}</span>
          </div>
          <div>
            <span className="text-[10px] uppercase text-slate-500 font-semibold block">Mode</span>
            <span className="text-blue-400 font-semibold">{vm.executionMode}</span>
          </div>
          <div>
            <span className="text-[10px] uppercase text-slate-500 font-semibold block">Locked Strike</span>
            <span className="text-indigo-300 font-mono font-bold">
              {vm.lockedStrike !== null ? vm.lockedStrike : "Not locked"}
            </span>
          </div>
          <div>
            <span className="text-[10px] uppercase text-slate-500 font-semibold block">Locked CE</span>
            <span className="text-sky-300 font-mono truncate block" title={vm.ceSymbol || ""}>
              {vm.ceSymbol || "—"}
            </span>
          </div>
          <div>
            <span className="text-[10px] uppercase text-slate-500 font-semibold block">Locked PE</span>
            <span className="text-pink-300 font-mono truncate block" title={vm.peSymbol || ""}>
              {vm.peSymbol || "—"}
            </span>
          </div>
          <div>
            <span className="text-[10px] uppercase text-slate-500 font-semibold block">Lot Size</span>
            <span className="text-slate-200 font-mono font-semibold">
              {vm.lotSize !== null ? vm.lotSize : "—"}
            </span>
          </div>
          <div>
            <span className="text-[10px] uppercase text-slate-500 font-semibold block">Session (IST)</span>
            <span className="text-slate-200 font-mono">
              {vm.startTime} – {vm.squareOffTime}
            </span>
          </div>
        </div>
      </Card>
    </div>
  );
};
