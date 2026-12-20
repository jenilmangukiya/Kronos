import { useEffect, useMemo, useRef, useState } from "react";
import type {
  StraddleMonitorSource,
  StraddleMonitorViewModel,
  StraddlePremiumPoint,
} from "./types";
import {
  buildStraddleLiveViewModel,
  buildStraddleReplayViewModel,
  isFiniteNumber,
} from "./utils";

const MAX_LIVE_HISTORY_POINTS = 2000;

export interface UseStraddleAveragingMonitorParams {
  strategy: any;
  runtimeStatus: any;
  positions: any[];
  orders: any[];
  logs: any[];
  realtimeConnected: boolean;
  /** Replay session strictly scoped to this strategyId (or null). */
  replaySession: any | null;
}

export const useStraddleAveragingMonitor = ({
  strategy,
  runtimeStatus,
  positions,
  orders,
  logs,
  realtimeConnected,
  replaySession,
}: UseStraddleAveragingMonitorParams) => {
  // Strictly ensure replaySession belongs to THIS strategy only
  const scopedReplaySession =
    replaySession && replaySession.strategyId === strategy?.id
      ? replaySession
      : null;

  const [selectedSource, setSelectedSource] = useState<StraddleMonitorSource>(
    scopedReplaySession ? "REPLAY" : "LIVE",
  );
  const lastReplayIdRef = useRef<string | null>(scopedReplaySession?.id ?? null);

  // Auto-switch to REPLAY when a new replay session starts for this strategy;
  // fall back to LIVE if replay session is cleared.
  useEffect(() => {
    const nextReplayId = scopedReplaySession?.id ?? null;
    if (nextReplayId && nextReplayId !== lastReplayIdRef.current) {
      setSelectedSource("REPLAY");
    } else if (!nextReplayId && selectedSource === "REPLAY") {
      setSelectedSource("LIVE");
    }
    lastReplayIdRef.current = nextReplayId;
  }, [scopedReplaySession?.id, selectedSource]);

  // In-memory live quote snapshot buffer (per strategyId; never mixes with replay)
  const [liveHistory, setLiveHistory] = useState<StraddlePremiumPoint[]>([]);
  const lastStrategyIdRef = useRef<string | null>(strategy?.id ?? null);

  useEffect(() => {
    if (strategy?.id !== lastStrategyIdRef.current) {
      setLiveHistory([]);
      lastStrategyIdRef.current = strategy?.id ?? null;
    }
  }, [strategy?.id]);

  const liveObs = runtimeStatus?.straddleObservability;
  const liveCePrice = liveObs?.cePrice;
  const livePePrice = liveObs?.pePrice;
  const liveCombined = liveObs?.combinedPremium;
  const liveFreshness = liveObs?.quoteFreshness;

  useEffect(() => {
    if (
      !strategy?.id ||
      strategy.status !== "RUNNING" ||
      liveFreshness !== "VALID" ||
      !isFiniteNumber(liveCePrice) ||
      !isFiniteNumber(livePePrice) ||
      !isFiniteNumber(liveCombined)
    ) {
      return;
    }

    const nowMs = Date.now();
    setLiveHistory((prev) => {
      const last = prev[prev.length - 1];
      if (
        last &&
        Math.floor(last.timestampMs / 1000) === Math.floor(nowMs / 1000) &&
        last.combinedPremium === liveCombined
      ) {
        return prev;
      }
      const next = [
        ...prev,
        {
          timestampMs: nowMs,
          cePrice: liveCePrice,
          pePrice: livePePrice,
          combinedPremium: liveCombined,
        },
      ];
      return next.length > MAX_LIVE_HISTORY_POINTS
        ? next.slice(next.length - MAX_LIVE_HISTORY_POINTS)
        : next;
    });
  }, [
    strategy?.id,
    strategy?.status,
    liveFreshness,
    liveCePrice,
    livePePrice,
    liveCombined,
  ]);

  const livePaperEnabled = Boolean(
    liveObs?.livePaperEnabled ?? runtimeStatus?.straddleLivePaperEnabled ?? false,
  );

  const effectiveSource: StraddleMonitorSource =
    selectedSource === "REPLAY" && scopedReplaySession ? "REPLAY" : "LIVE";

  const viewModel: StraddleMonitorViewModel = useMemo(() => {
    if (effectiveSource === "REPLAY" && scopedReplaySession) {
      return buildStraddleReplayViewModel({
        strategy,
        replaySession: scopedReplaySession,
        livePaperEnabled,
      });
    }
    return buildStraddleLiveViewModel({
      strategy,
      runtimeStatus,
      positions,
      orders,
      logs,
      livePremiumHistory: liveHistory,
      realtimeConnected,
    });
  }, [
    effectiveSource,
    scopedReplaySession,
    strategy,
    runtimeStatus,
    positions,
    orders,
    logs,
    liveHistory,
    realtimeConnected,
    livePaperEnabled,
  ]);

  return {
    viewModel,
    selectedSource: effectiveSource,
    setSelectedSource,
    hasReplaySession: Boolean(scopedReplaySession),
  };
};
