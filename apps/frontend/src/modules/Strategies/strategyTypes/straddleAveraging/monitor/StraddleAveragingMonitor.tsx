import React from "react";
import { Briefcase, Layers, Radio, History } from "lucide-react";
import { Card } from "../../../../../components/ui/Card";
import { Badge } from "../../../../../components/ui/Badge";
import { StrategyLogs } from "../../../StrategyDetails/components/StrategyLogs";
import { StraddleRuntimeStatus } from "./StraddleRuntimeStatus";
import { StraddlePremiumChart } from "./StraddlePremiumChart";
import { StraddleTradingLevels } from "./StraddleTradingLevels";
import { StraddleQuantityProgression } from "./StraddleQuantityProgression";
import { StraddleEntryHistory } from "./StraddleEntryHistory";
import { StraddleReplaySummary } from "./StraddleReplaySummary";
import { useStraddleAveragingMonitor } from "./useStraddleAveragingMonitor";
import {
  formatInrAmount,
  formatIstTimeMs,
  formatPoints,
} from "./utils";

export interface StraddleAveragingMonitorProps {
  strategy: any;
  runtimeStatus: any;
  positions: any[];
  orders: any[];
  logs: any[];
  realtimeConnected: boolean;
  replaySession: any | null;
  chartHeight?: number;
}

export const StraddleAveragingMonitor: React.FC<
  StraddleAveragingMonitorProps
> = ({
  strategy,
  runtimeStatus,
  positions,
  orders,
  logs,
  realtimeConnected,
  replaySession,
  chartHeight = 380,
}) => {
  const { viewModel, selectedSource, setSelectedSource, hasReplaySession } =
    useStraddleAveragingMonitor({
      strategy,
      runtimeStatus,
      positions,
      orders,
      logs,
      realtimeConnected,
      replaySession,
    });

  return (
    <div className="space-y-6">
      {/* Explicit Live vs Replay Data Isolation Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-slate-900/60 border border-slate-800 rounded-xl px-4 py-2.5">
        <div className="flex items-center gap-2 text-xs">
          {selectedSource === "REPLAY" ? (
            <>
              <History className="h-4 w-4 text-amber-400" />
              <span className="font-bold text-amber-300">
                Viewing Isolated Market Replay Session
              </span>
              <span className="text-slate-400 hidden sm:inline">
                (1m historical candles — live paper data is completely separated)
              </span>
            </>
          ) : (
            <>
              <Radio className="h-4 w-4 text-indigo-400" />
              <span className="font-bold text-slate-200">
                Viewing Live Paper Runtime
              </span>
              <span className="text-slate-400 hidden sm:inline">
                (Persisted strategy state &amp; live coordinator observability)
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1 bg-slate-950 border border-slate-800 rounded-lg p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setSelectedSource("LIVE")}
            className={`px-3 py-1 rounded-md font-semibold transition-colors ${
              selectedSource === "LIVE"
                ? "bg-indigo-500/20 text-indigo-300 border border-indigo-500/30"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            Live Paper
          </button>
          <button
            type="button"
            disabled={!hasReplaySession}
            onClick={() => setSelectedSource("REPLAY")}
            className={`px-3 py-1 rounded-md font-semibold transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
              selectedSource === "REPLAY"
                ? "bg-amber-500/20 text-amber-300 border border-amber-500/30"
                : "text-slate-400 hover:text-slate-200"
            }`}
          >
            Market Replay
          </button>
        </div>
      </div>

      {/* 1. Above-the-fold KPIs, Phase, Metadata & Explanation */}
      <StraddleRuntimeStatus vm={viewModel} />

      {/* 2. Primary Combined Premium Chart */}
      <StraddlePremiumChart chartModel={viewModel.chart} height={chartHeight} />

      {/* 3. Trading Levels & Quantity Progression */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
        <StraddleTradingLevels vm={viewModel} />
        <StraddleQuantityProgression vm={viewModel} />
      </div>

      {/* 4. Replay Summary (only in Replay view) */}
      {viewModel.source === "REPLAY" && viewModel.replaySummary && (
        <StraddleReplaySummary summary={viewModel.replaySummary} />
      )}

      {/* 5. Confirmed Entry History */}
      <StraddleEntryHistory entries={viewModel.entryHistory} />

      {/* 6. Paired Positions (CE & PE together, no individual leg close action) */}
      <Card className="border-slate-800 bg-slate-950 p-4 space-y-3">
        <div className="flex items-center justify-between border-b border-slate-800/80 pb-2.5">
          <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
            <Briefcase className="h-4 w-4 text-indigo-400" />
            Paired Straddle Positions ({viewModel.positions.length})
          </h3>
          <span className="text-[10px] text-slate-500">
            CE &amp; PE legs are always managed as a single paired unit
          </span>
        </div>

        {viewModel.positions.length === 0 ? (
          <div className="text-center py-6 text-slate-500 text-xs">
            No {viewModel.source === "REPLAY" ? "simulated replay" : "paper"} positions yet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs font-mono text-slate-200">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 uppercase tracking-wider text-[10px] font-sans">
                  <th className="py-2 px-2">Leg</th>
                  <th className="py-2 px-2">Symbol</th>
                  <th className="py-2 px-2 text-right">Qty</th>
                  <th className="py-2 px-2 text-right">Avg Entry</th>
                  <th className="py-2 px-2 text-right">Current</th>
                  <th className="py-2 px-2 text-right">Unrealized P&amp;L</th>
                  <th className="py-2 px-2 text-right">Realized P&amp;L</th>
                  <th className="py-2 px-2 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/50">
                {viewModel.positions.map((pos) => (
                  <tr key={pos.id} className="hover:bg-slate-900/40">
                    <td className="py-2.5 px-2">
                      <Badge
                        variant={pos.leg === "CE" ? "info" : pos.leg === "PE" ? "warning" : "neutral"}
                        className="text-[9px] !px-1.5 !py-0"
                      >
                        {pos.leg}
                      </Badge>
                    </td>
                    <td className="py-2.5 px-2 font-bold text-slate-100">{pos.symbol}</td>
                    <td className="py-2.5 px-2 text-right">{pos.quantity}</td>
                    <td className="py-2.5 px-2 text-right">{formatPoints(pos.avgPrice)}</td>
                    <td className="py-2.5 px-2 text-right">{formatPoints(pos.currentPrice)}</td>
                    <td
                      className={`py-2.5 px-2 text-right font-semibold ${
                        (pos.unrealizedPnl ?? 0) > 0
                          ? "text-emerald-400"
                          : (pos.unrealizedPnl ?? 0) < 0
                            ? "text-rose-400"
                            : "text-slate-300"
                      }`}
                    >
                      {formatInrAmount(pos.unrealizedPnl)}
                    </td>
                    <td
                      className={`py-2.5 px-2 text-right font-semibold ${
                        pos.realizedPnl > 0
                          ? "text-emerald-400"
                          : pos.realizedPnl < 0
                            ? "text-rose-400"
                            : "text-slate-300"
                      }`}
                    >
                      {formatInrAmount(pos.realizedPnl)}
                    </td>
                    <td className="py-2.5 px-2 text-right">
                      <Badge
                        variant={pos.status === "OPEN" ? "success" : "neutral"}
                        className="text-[9px]"
                      >
                        {pos.status}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* 7. Paired Orders & Strategy / Replay Logs */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card className="border-slate-800 bg-slate-950 p-4 space-y-3">
          <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2 border-b border-slate-800/80 pb-2">
            <Layers className="h-4 w-4 text-indigo-400" />
            Paired Executions ({viewModel.pairedOrders.length})
          </h3>

          {viewModel.pairedOrders.length === 0 ? (
            <div className="text-center py-10 text-slate-500 text-xs">
              No paired orders executed yet.
            </div>
          ) : (
            <div className="overflow-y-auto max-h-[320px] pr-1 custom-scrollbar">
              <table className="w-full text-left text-xs font-mono text-slate-300">
                <thead>
                  <tr className="border-b border-slate-800 text-slate-400 uppercase text-[9px] font-sans">
                    <th className="py-2 px-1">Time</th>
                    <th className="py-2 px-1">Type</th>
                    <th className="py-2 px-1 text-right">CE</th>
                    <th className="py-2 px-1 text-right">PE</th>
                    <th className="py-2 px-1 text-right">Combined</th>
                    <th className="py-2 px-1 text-right">Qty/Leg</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-900/60">
                  {viewModel.pairedOrders.map((grp) => (
                    <tr key={grp.executionId} className="hover:bg-slate-900/30">
                      <td className="py-2 px-1 text-slate-400">
                        {formatIstTimeMs(grp.timestampMs)}
                      </td>
                      <td className="py-2 px-1">
                        <Badge
                          variant={grp.kind === "BUY_PAIR" ? "success" : "danger"}
                          className="text-[9px] !px-1.5 !py-0"
                        >
                          {grp.kind === "BUY_PAIR" ? "BUY PAIR" : "EXIT PAIR"}
                        </Badge>
                      </td>
                      <td className="py-2 px-1 text-right text-sky-300">
                        {formatPoints(grp.ceOrder?.price)}
                      </td>
                      <td className="py-2 px-1 text-right text-pink-300">
                        {formatPoints(grp.peOrder?.price)}
                      </td>
                      <td className="py-2 px-1 text-right font-bold text-slate-100">
                        {formatPoints(grp.combinedPrice)}
                      </td>
                      <td className="py-2 px-1 text-right">
                        {grp.qtyPerLeg ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        <StrategyLogs
          logs={viewModel.logs as any}
          isPolling={
            viewModel.source === "LIVE"
              ? strategy.status === "RUNNING"
              : Boolean(viewModel.replayProgress?.isRunning)
          }
        />
      </div>
    </div>
  );
};
