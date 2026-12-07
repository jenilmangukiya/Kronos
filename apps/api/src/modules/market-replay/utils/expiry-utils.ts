const MONTHS = [
  "JAN",
  "FEB",
  "MAR",
  "APR",
  "MAY",
  "JUN",
  "JUL",
  "AUG",
  "SEP",
  "OCT",
  "NOV",
  "DEC",
];

/**
 * Calculates the nearest active weekly/monthly option expiry date (formatted as DDMMMYYYY, e.g. 18JUN2026)
 * on or immediately following the target date.
 */
export function getNearestExpiryDate(targetDate: Date, symbol = "NIFTY"): string {
  const d = new Date(targetDate);
  const day = d.getDay(); // 0 = Sun, 1 = Mon, ..., 4 = Thu, ..., 6 = Sat

  // NIFTY options expire on Thursday (day 4).
  // If target date is Fri/Sat, shift to next week's Thursday.
  const daysUntilThursday = (4 - day + 7) % 7;
  d.setDate(d.getDate() + daysUntilThursday);

  const dayStr = String(d.getDate()).padStart(2, "0");
  const monthStr = MONTHS[d.getMonth()];
  const yearStr = d.getFullYear();

  return `${dayStr}${monthStr}${yearStr}`;
}
