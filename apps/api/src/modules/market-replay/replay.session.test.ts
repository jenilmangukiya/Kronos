import assert from "node:assert/strict";
import test from "node:test";
import type { ReplaySession } from "./replay.types.js";
import { getReplaySessionForUser, replaySessions } from "./replay.session.js";

const makeSession = (userId: string, strategyId: string) =>
  ({ userId, strategyId }) as ReplaySession;

test("looks up each replay by its strategy instead of returning another strategy's session", () => {
  replaySessions.clear();
  const first = makeSession("user-1", "strategy-1");
  const second = makeSession("user-1", "strategy-2");
  replaySessions.set(first.strategyId, first);
  replaySessions.set(second.strategyId, second);

  assert.equal(getReplaySessionForUser("user-1", "strategy-1"), first);
  assert.equal(getReplaySessionForUser("user-1", "strategy-2"), second);
  assert.equal(getReplaySessionForUser("user-1", "missing-strategy"), null);
  assert.equal(getReplaySessionForUser("another-user", "strategy-1"), null);

  replaySessions.clear();
});
