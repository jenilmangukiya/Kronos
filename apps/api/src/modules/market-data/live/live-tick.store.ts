import type { AngelTick } from "./types.js";

export type LiveTickListener = (
  brokerAccountId: string,
  tick: AngelTick,
) => void;

export class LiveTickStore {
  private readonly ticks = new Map<string, AngelTick>();
  private readonly listeners = new Set<LiveTickListener>();

  private getKey(brokerAccountId: string, token: string) {
    return `${brokerAccountId}:${token}`;
  }

  onTick(listener: LiveTickListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setTick(brokerAccountId: string, tick: AngelTick): boolean {
    const key = this.getKey(brokerAccountId, tick.token);
    const existing = this.ticks.get(key);

    // Reject out-of-order ticks when both have valid exchange timestamps.
    if (
      existing &&
      existing.exchangeTimestamp > 0 &&
      tick.exchangeTimestamp > 0 &&
      tick.exchangeTimestamp < existing.exchangeTimestamp
    ) {
      return false;
    }

    const normalized: AngelTick = {
      ...tick,
      receivedAt: tick.receivedAt ?? Date.now(),
    };

    this.ticks.set(key, normalized);

    for (const listener of this.listeners) {
      try {
        listener(brokerAccountId, normalized);
      } catch {
        // Tick listeners must never crash the WebSocket ingest path.
      }
    }

    return true;
  }

  getTick(brokerAccountId: string, token: string) {
    return this.ticks.get(this.getKey(brokerAccountId, token)) ?? null;
  }

  getMany(brokerAccountId: string, tokens: string[]) {
    return tokens.map((token) => ({
      token,
      tick: this.getTick(brokerAccountId, token),
    }));
  }

  clearBroker(brokerAccountId: string) {
    for (const key of this.ticks.keys()) {
      if (key.startsWith(`${brokerAccountId}:`)) {
        this.ticks.delete(key);
      }
    }
  }

  clear() {
    this.ticks.clear();
  }
}

export const liveTickStore = new LiveTickStore();
