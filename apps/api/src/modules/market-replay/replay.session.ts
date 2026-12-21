import { ReplaySession } from "./replay.types.js";
import { liveTickStore } from "../market-data/live/live-tick.store.js";

export const replaySessions = new Map<string, ReplaySession>();

export function getReplaySessionForUser(
  userId: string,
  strategyId: string,
): ReplaySession | null {
  const session = replaySessions.get(strategyId);
  return session?.userId === userId ? session : null;
}

export function stopReplaySession(session: ReplaySession): void {
  session.isRunning = false;
  session.generation = (session.generation ?? 0) + 1;
  session.logs = [];
  session.positions = [];
  liveTickStore.clearBroker(`replay_${session.strategyId}`);
  replaySessions.delete(session.strategyId);
}
