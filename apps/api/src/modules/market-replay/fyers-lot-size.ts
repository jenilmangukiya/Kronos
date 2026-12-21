import { AppError } from "../../errors/app-error.js";

export interface HistoricalLotSizeRule {
  underlying: "NIFTY";
  effectiveFromExpiry: string;
  effectiveThroughExpiry: string;
  lotSize: number;
  source: string;
}

// This rule is limited to the calendar year documented here and records its
// official NSE source. Add a later effective-dated rule when NSE changes it.
export const FYERS_HISTORICAL_LOT_RULES: readonly HistoricalLotSizeRule[] = [
  {
    underlying: "NIFTY",
    effectiveFromExpiry: "2026-01-06",
    effectiveThroughExpiry: "2026-12-31",
    lotSize: 65,
    source:
      "https://nsearchives.nseindia.com/content/circulars/FAOP70616.pdf (NSE/FAOP/70616, 2025-10-03; effective from 2026-01-06 weekly expiry)",
  },
];

export function resolveFyersHistoricalLotSize(
  underlying: string,
  expiryDate: string,
) {
  const rule = FYERS_HISTORICAL_LOT_RULES.find(
    (item) =>
      item.underlying === underlying.toUpperCase() &&
      expiryDate >= item.effectiveFromExpiry &&
      expiryDate <= item.effectiveThroughExpiry,
  );
  if (!rule) {
    throw new AppError(
      `No authoritative historical lot size is configured for ${underlying} expiry ${expiryDate}. Replay stopped rather than guessing.`,
      422,
      "HISTORICAL_LOT_SIZE_UNAVAILABLE",
    );
  }
  return rule;
}
