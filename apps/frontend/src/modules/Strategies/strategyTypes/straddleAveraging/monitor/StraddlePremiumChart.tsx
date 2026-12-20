import React, { useEffect, useRef, useState } from "react";
import {
  createChart,
  ColorType,
  LineSeries,
  LineStyle,
  LineType,
  IChartApi,
  ISeriesApi,
  IPriceLine,
  UTCTimestamp,
  createSeriesMarkers,
} from "lightweight-charts";
import { Activity, Info } from "lucide-react";
import { Card } from "../../../../../components/ui/Card";
import { Badge } from "../../../../../components/ui/Badge";
import { formatISTTime, formatISTDateTime } from "../../../../../utils/date/marketTime";
import type { StraddleChartModel } from "./types";

interface StraddlePremiumChartProps {
  chartModel: StraddleChartModel;
  height?: number;
}

export const StraddlePremiumChart: React.FC<StraddlePremiumChartProps> = ({
  chartModel,
  height = 380,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const combinedSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const ceSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const peSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const avgSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const targetSeriesRef = useRef<ISeriesApi<"Line"> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const lastSessionKeyRef = useRef<string | null>(null);
  const hasFittedRef = useRef(false);

  const [showLegSeries, setShowLegSeries] = useState(false);

  // Create chart once per height (never rebuild on every tick)
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const chart = createChart(container, {
      width: container.clientWidth || 640,
      height,
      layout: {
        background: { type: ColorType.Solid, color: "transparent" },
        textColor: "#94a3b8",
        fontSize: 11,
        fontFamily: "Inter, system-ui, sans-serif",
      },
      grid: {
        vertLines: { color: "rgba(51, 65, 85, 0.2)" },
        horzLines: { color: "rgba(51, 65, 85, 0.2)" },
      },
      rightPriceScale: {
        borderColor: "rgba(51, 65, 85, 0.4)",
        borderVisible: true,
      },
      timeScale: {
        borderColor: "rgba(51, 65, 85, 0.4)",
        borderVisible: true,
        timeVisible: true,
        secondsVisible: false,
        tickMarkFormatter: (time: unknown) =>
          typeof time === "number" ? formatISTTime(time) : String(time),
      },
      crosshair: {
        mode: 0,
        vertLine: { color: "rgba(148, 163, 184, 0.3)", style: 1 },
        horzLine: { color: "rgba(148, 163, 184, 0.3)", style: 1 },
      },
      localization: {
        timeFormatter: (time: unknown) =>
          typeof time === "number" ? formatISTDateTime(time) : String(time),
      },
    });

    const combinedSeries = chart.addSeries(LineSeries, {
      color: "#818cf8", // indigo-400
      lineWidth: 2,
      title: "Combined (CE+PE)",
      priceLineVisible: true,
    });

    const avgSeries = chart.addSeries(LineSeries, {
      color: "#f59e0b", // amber-500
      lineWidth: 2,
      lineType: LineType.WithSteps,
      lineStyle: LineStyle.Solid,
      title: "Weighted Avg",
      priceLineVisible: false,
      lastValueVisible: true,
    });

    const targetSeries = chart.addSeries(LineSeries, {
      color: "#10b981", // emerald-500
      lineWidth: 2,
      lineType: LineType.WithSteps,
      lineStyle: LineStyle.Dashed,
      title: "Exit Target",
      priceLineVisible: false,
      lastValueVisible: true,
    });

    const ceSeries = chart.addSeries(LineSeries, {
      color: "#38bdf8", // sky-400
      lineWidth: 1,
      title: "CE",
      visible: false,
      priceLineVisible: false,
      lastValueVisible: false,
    });

    const peSeries = chart.addSeries(LineSeries, {
      color: "#f472b6", // pink-400
      lineWidth: 1,
      title: "PE",
      visible: false,
      priceLineVisible: false,
      lastValueVisible: false,
    });

    chartRef.current = chart;
    combinedSeriesRef.current = combinedSeries;
    avgSeriesRef.current = avgSeries;
    targetSeriesRef.current = targetSeries;
    ceSeriesRef.current = ceSeries;
    peSeriesRef.current = peSeries;

    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const actualWidth = container.clientWidth || entry.contentRect.width || 640;
      if (actualWidth > 0) {
        chart.resize(actualWidth, height);
      }
    });
    resizeObserver.observe(container);

    return () => {
      resizeObserver.disconnect();
      priceLinesRef.current = [];
      chart.remove();
      chartRef.current = null;
      combinedSeriesRef.current = null;
      avgSeriesRef.current = null;
      targetSeriesRef.current = null;
      ceSeriesRef.current = null;
      peSeriesRef.current = null;
      hasFittedRef.current = false;
      lastSessionKeyRef.current = null;
    };
  }, [height]);

  // Toggle optional CE/PE leg series visibility without rebuilding chart
  useEffect(() => {
    ceSeriesRef.current?.applyOptions({
      visible: showLegSeries,
      lastValueVisible: showLegSeries,
    });
    peSeriesRef.current?.applyOptions({
      visible: showLegSeries,
      lastValueVisible: showLegSeries,
    });
  }, [showLegSeries]);

  // Update series data, markers, and price lines; clear completely on session switch
  useEffect(() => {
    const chart = chartRef.current;
    const combinedSeries = combinedSeriesRef.current;
    const avgSeries = avgSeriesRef.current;
    const targetSeries = targetSeriesRef.current;
    const ceSeries = ceSeriesRef.current;
    const peSeries = peSeriesRef.current;
    if (!chart || !combinedSeries || !avgSeries || !targetSeries || !ceSeries || !peSeries) {
      return;
    }

    const sessionChanged = lastSessionKeyRef.current !== chartModel.sessionKey;
    if (sessionChanged) {
      lastSessionKeyRef.current = chartModel.sessionKey;
      hasFittedRef.current = false;
      combinedSeries.setData([]);
      avgSeries.setData([]);
      targetSeries.setData([]);
      ceSeries.setData([]);
      peSeries.setData([]);
      createSeriesMarkers(combinedSeries, []);
    }

    const toLineData = (pts: { timeSec: number; value: number }[]) =>
      pts.map((p) => ({ time: p.timeSec as UTCTimestamp, value: p.value }));

    combinedSeries.setData(toLineData(chartModel.combinedPoints));
    avgSeries.setData(toLineData(chartModel.weightedAvgStepPoints));
    targetSeries.setData(toLineData(chartModel.exitTargetStepPoints));
    ceSeries.setData(toLineData(chartModel.cePoints));
    peSeries.setData(toLineData(chartModel.pePoints));

    if (chartModel.markers.length > 0 && chartModel.combinedPoints.length > 0) {
      createSeriesMarkers(
        combinedSeries,
        chartModel.markers.map((m) => ({
          time: m.timeSec as UTCTimestamp,
          position: m.position,
          shape: m.shape,
          color: m.color,
          text: m.text,
        })),
      );
    } else {
      createSeriesMarkers(combinedSeries, []);
    }

    // Refresh dashed reference price lines
    priceLinesRef.current.forEach((line) => combinedSeries.removePriceLine(line));
    priceLinesRef.current = [];

    if (chartModel.initialObservationRef !== null) {
      priceLinesRef.current.push(
        combinedSeries.createPriceLine({
          price: chartModel.initialObservationRef,
          color: "#94a3b8",
          lineWidth: 1,
          lineStyle: LineStyle.Dotted,
          axisLabelVisible: true,
          title: "09:20 Ref",
        }),
      );
    }

    if (chartModel.nextPurchaseThreshold !== null) {
      priceLinesRef.current.push(
        combinedSeries.createPriceLine({
          price: chartModel.nextPurchaseThreshold,
          color: "#38bdf8",
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: "Next Buy",
        }),
      );
    }

    if (chartModel.combinedPoints.length > 0 && !hasFittedRef.current) {
      chart.timeScale().fitContent();
      hasFittedRef.current = true;
    }
  }, [chartModel]);

  return (
    <Card className="border-slate-800 bg-slate-900/40 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-2.5">
        <div>
          <h3 className="text-sm font-bold text-slate-100 flex items-center gap-2">
            <Activity className="h-4 w-4 text-indigo-400" />
            Combined Premium Chart (CE + PE)
            <Badge variant={chartModel.isReplay ? "warning" : "info"} className="text-[10px]">
              {chartModel.isReplay ? "Replay 1m Close" : "Live Snapshots"}
            </Badge>
          </h3>
          <p className="text-[11px] text-slate-500 mt-0.5">
            {chartModel.isReplay
              ? "Plots evaluated 09:20 open + completed 1-minute CE/PE close sums up to the current virtual clock (no future data, no synthetic OHLC)."
              : "Plots genuine live CE + PE quote snapshots observed in this browser session (historical live ticks are not persisted)."}
          </p>
        </div>

        <div className="flex items-center gap-3 text-[11px]">
          <label className="flex items-center gap-1.5 text-slate-400 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={showLegSeries}
              onChange={(e) => setShowLegSeries(e.target.checked)}
              className="rounded border-slate-700 bg-slate-900 text-indigo-500 h-3.5 w-3.5"
            />
            Show CE / PE legs
          </label>
        </div>
      </div>

      {/* Legend */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400">
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-4 rounded-sm bg-indigo-400 inline-block" /> Combined (CE+PE)
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-4 rounded-sm bg-amber-500 inline-block" /> Weighted Avg (step)
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-2 w-4 rounded-sm bg-emerald-500 inline-block" /> Exit Target (step)
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-0.5 w-4 border-t border-dashed border-sky-400 inline-block" /> Next Buy Threshold
        </span>
        <span className="flex items-center gap-1.5">
          <span className="h-0.5 w-4 border-t border-dotted border-slate-400 inline-block" /> 09:20 Ref
        </span>
      </div>

      <div className="relative w-full border border-slate-800 rounded-xl bg-slate-950/30 p-2">
        <div ref={containerRef} className="w-full" style={{ height }} />

        {chartModel.combinedPoints.length === 0 && (
          <div
            style={{ height }}
            className="absolute inset-0 flex flex-col items-center justify-center bg-slate-950/80 rounded-xl text-slate-400 text-xs text-center px-6 gap-1.5 z-10"
          >
            <Info className="h-5 w-5 text-slate-500" />
            <p className="font-semibold text-slate-300">No Combined Premium Data Yet</p>
            <p className="text-[11px] text-slate-500 max-w-md">
              {chartModel.isReplay
                ? "Start or advance Market Replay past 09:20 IST to plot synchronized historical CE + PE combined premiums."
                : "Live combined premium points appear here once the strategy is running and fresh CE & PE quotes arrive."}
            </p>
          </div>
        )}
      </div>
    </Card>
  );
};
