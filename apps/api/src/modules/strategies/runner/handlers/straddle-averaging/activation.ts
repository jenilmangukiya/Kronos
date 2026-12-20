import { AppError } from "../../../../../errors/app-error.js";

/**
 * Explicit activation guard for STRADDLE_AVERAGING live paper execution.
 *
 * Remains DISABLED (false) by default until real PostgreSQL integration
 * verification (rollback + concurrent FOR UPDATE locking) is completed against
 * an isolated test database.
 */
export function isStraddleAveragingLivePaperEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.STRADDLE_AVERAGING_LIVE_PAPER_ENABLED === "true";
}

export function assertStraddleAveragingLivePaperEnabled(
  env: Record<string, string | undefined> = process.env,
): void {
  if (!isStraddleAveragingLivePaperEnabled(env)) {
    throw new AppError(
      "STRADDLE_AVERAGING live paper execution is disabled until real PostgreSQL transaction verification is completed (set STRADDLE_AVERAGING_LIVE_PAPER_ENABLED=true after verification)",
      403,
      "STRADDLE_LIVE_PAPER_DISABLED",
    );
  }
}
