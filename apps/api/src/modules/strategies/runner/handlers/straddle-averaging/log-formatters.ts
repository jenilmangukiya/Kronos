import type { StraddleAveragingConfig, StraddleDerivedMetrics } from "./types.js";

function formatSignedRupees(value: number): string {
  const sign = value >= 0 ? "+" : "-";
  return `${sign}₹${Math.abs(value).toFixed(2)}`;
}

export function formatStraddleInitLog(params: {
  startTime: string;
  cePrice: number;
  pePrice: number;
  combinedPremium: number;
  entryDropPoints?: number | null;
}): string {
  const { startTime, cePrice, pePrice, combinedPremium, entryDropPoints } = params;
  const priceText = `CE ₹${cePrice.toFixed(2)} + PE ₹${pePrice.toFixed(2)} = ₹${combinedPremium.toFixed(2)}`;

  if (typeof entryDropPoints === "number" && Number.isFinite(entryDropPoints) && entryDropPoints > 0) {
    const firstTrigger = combinedPremium - entryDropPoints;
    return `[INIT] ${startTime} start: ${priceText} | Watching for ₹${entryDropPoints} drop to ≤ ₹${firstTrigger.toFixed(2)} to buy`;
  }

  return `[INIT] ${startTime} start: ${priceText} | Watching for entry drop`;
}

export function formatStraddleEntryLog(params: {
  entryNumber: number;
  lotsPerLeg: number;
  qtyPerLeg: number;
  cePrice: number;
  pePrice: number;
  combinedPrice: number;
  previousReference: number | null;
  entryDropPoints: number;
  maxDoublings: number;
  metrics: StraddleDerivedMetrics;
}): string {
  const {
    entryNumber,
    lotsPerLeg,
    qtyPerLeg,
    cePrice,
    pePrice,
    combinedPrice,
    previousReference,
    entryDropPoints,
    maxDoublings,
    metrics,
  } = params;

  const lotWord = lotsPerLeg === 1 ? "lot" : "lots";
  const totalLotWord = metrics.totalLotsPerLeg === 1 ? "lot" : "lots";

  const reasonPart =
    previousReference !== null
      ? ` (dropped ₹${Math.max(0, previousReference - combinedPrice).toFixed(2)} from ₹${previousReference.toFixed(2)}, trigger ≤ ₹${(previousReference - entryDropPoints).toFixed(2)})`
      : "";

  const avgText =
    metrics.weightedAvgCombinedEntry !== null
      ? `₹${metrics.weightedAvgCombinedEntry.toFixed(2)}`
      : `₹${combinedPrice.toFixed(2)}`;
  const targetText =
    metrics.exitTarget !== null ? `₹${metrics.exitTarget.toFixed(2)}` : "—";

  const canBuyMore = metrics.doublingsUsed < maxDoublings;
  const nextBuyPart = canBuyMore
    ? ` | Next buy: ≤ ₹${(combinedPrice - entryDropPoints).toFixed(2)}`
    : ` | Max buys reached (no more averaging)`;

  return `[ENTRY #${entryNumber}] Bought ${lotsPerLeg} ${lotWord} (${qtyPerLeg} qty/leg) at CE ₹${cePrice.toFixed(2)} + PE ₹${pePrice.toFixed(2)} = ₹${combinedPrice.toFixed(2)}${reasonPart} | Holding ${metrics.totalLotsPerLeg} ${totalLotWord} (${metrics.totalQtyPerLeg} qty/leg) | Avg: ${avgText} | Sell target: ${targetText}${nextBuyPart}`;
}

export function formatStraddleExitLog(params: {
  exitReason: "TARGET" | "EOD_SQUARE_OFF" | "MANUAL";
  totalLotsPerLeg: number;
  qtyPerLeg: number;
  cePrice: number;
  pePrice: number;
  combinedPrice: number;
  weightedAvgCombinedEntry: number | null;
  exitTarget: number | null;
  squareOffTime: StraddleAveragingConfig["rules"]["squareOffTime"];
  ceRealizedPnl: number;
  peRealizedPnl: number;
  totalRealizedPnl: number;
}): string {
  const {
    exitReason,
    totalLotsPerLeg,
    qtyPerLeg,
    cePrice,
    pePrice,
    combinedPrice,
    weightedAvgCombinedEntry,
    exitTarget,
    squareOffTime,
    ceRealizedPnl,
    peRealizedPnl,
    totalRealizedPnl,
  } = params;

  const lotWord = totalLotsPerLeg === 1 ? "lot" : "lots";
  const reasonText =
    exitReason === "TARGET"
      ? exitTarget !== null
        ? `hit target ≥ ₹${exitTarget.toFixed(2)}`
        : "hit profit target"
      : exitReason === "EOD_SQUARE_OFF"
        ? `${squareOffTime} EOD square-off`
        : "manual stop & exit";

  const avgPart =
    weightedAvgCombinedEntry !== null
      ? ` | Avg cost: ₹${weightedAvgCombinedEntry.toFixed(2)} → Sold: ₹${combinedPrice.toFixed(2)}`
      : "";

  return `[EXIT:${exitReason}] Sold all ${totalLotsPerLeg} ${lotWord} (${qtyPerLeg} qty/leg) at CE ₹${cePrice.toFixed(2)} + PE ₹${pePrice.toFixed(2)} = ₹${combinedPrice.toFixed(2)} (${reasonText})${avgPart} | PnL: CE ${formatSignedRupees(ceRealizedPnl)} + PE ${formatSignedRupees(peRealizedPnl)} = ${formatSignedRupees(totalRealizedPnl)}`;
}
