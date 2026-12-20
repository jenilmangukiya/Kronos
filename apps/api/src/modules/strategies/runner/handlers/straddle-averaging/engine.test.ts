import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_INITIALIZATION_WINDOW_SECONDS,
  applyDayCompletedWithoutTrades,
  applyExecutionFailed,
  applyInitializationBlocked,
  applyInitializationConfirmed,
  applyPairedBuyConfirmed,
  applyPairedExitConfirmed,
  calculateCombinedPremium,
  calculateEntryQuantity,
  calculateExitTarget,
  calculateWeightedAverageCombinedEntry,
  createInitialStraddleState,
  deriveStraddleMetrics,
  evaluateManualStart,
  evaluateStraddleTick,
  getIstTradingDate,
  isAfterInitializationWindow,
  isAtOrAfterSquareOff,
  isBeforeStrategyStart,
  isWithinInitializationWindow,
  prepareStateForTradingDay,
  selectAtmStraddleContracts,
  validateQuantityProgressionForLotSize,
} from "./engine.js";
import {
  DEFAULT_STRADDLE_RULES,
  DEFAULT_STRADDLE_TRADE,
  PRISMA_INT32_MAX,
} from "./config.js";
import type {
  OptionContractCandidate,
  StraddleAveragingConfig,
  StraddleAveragingState,
} from "./types.js";

function istMs(dateStr: string, timeStr: string): number {
  return new Date(`${dateStr}T${timeStr}+05:30`).getTime();
}

function makeConfig(
  overrides?: {
    rules?: Partial<StraddleAveragingConfig["rules"]>;
    trade?: Partial<StraddleAveragingConfig["trade"]>;
  },
): Pick<StraddleAveragingConfig, "rules" | "trade"> {
  return {
    rules: {
      ...DEFAULT_STRADDLE_RULES,
      underlyingToken: "99926000",
      ...overrides?.rules,
    },
    trade: {
      ...DEFAULT_STRADDLE_TRADE,
      expiry: "18JUN2026",
      ...overrides?.trade,
    },
  };
}

function makeContracts(
  expiry = "18JUN2026",
  lotSize = 75,
): OptionContractCandidate[] {
  return [
    { token: "1001", symbol: "NIFTY18JUN2624000CE", strike: 24000, optionType: "CE", expiry, lotSize },
    { token: "1002", symbol: "NIFTY18JUN2624000PE", strike: 24000, optionType: "PE", expiry, lotSize },
    { token: "1003", symbol: "NIFTY18JUN2624050CE", strike: 24050, optionType: "CE", expiry, lotSize },
    { token: "1004", symbol: "NIFTY18JUN2624050PE", strike: 24050, optionType: "PE", expiry, lotSize },
    { token: "1005", symbol: "NIFTY18JUN2624100CE", strike: 24100, optionType: "CE", expiry, lotSize },
    { token: "1006", symbol: "NIFTY18JUN2624100PE", strike: 24100, optionType: "PE", expiry, lotSize },
  ];
}

function makeObservingState(
  initialCombined = 280,
  lotSize = 75,
  tradingDate = "2026-06-18",
): StraddleAveragingState {
  const contracts = selectAtmStraddleContracts(24040, "18JUN2026", makeContracts("18JUN2026", lotSize));
  const half = initialCombined / 2;
  return applyInitializationConfirmed(createInitialStraddleState(tradingDate), {
    tradingDate,
    contracts,
    cePrice: half,
    pePrice: half,
    timestampMs: istMs(tradingDate, "09:20:00"),
  });
}

describe("STRADDLE_AVERAGING — Initialization & Time", () => {
  it("1. Before 09:20 IST, produces WAIT and no entry", () => {
    const config = makeConfig();
    const state = createInitialStraddleState("2026-06-18");
    const ts = istMs("2026-06-18", "09:19:59");

    assert.equal(isBeforeStrategyStart(ts, "09:20"), true);
    const decision = evaluateStraddleTick(state, config, {
      timestampMs: ts,
      underlyingPrice: 24050,
      cePrice: 120,
      pePrice: 120,
    });
    assert.equal(decision.type, "WAIT");
  });

  it("2. Initializes at 09:20 IST when underlying price is available", () => {
    const config = makeConfig();
    const state = createInitialStraddleState("2026-06-18");
    const ts = istMs("2026-06-18", "09:20:00");

    assert.equal(isBeforeStrategyStart(ts, "09:20"), false);
    const decision = evaluateStraddleTick(state, config, {
      timestampMs: ts,
      underlyingPrice: 24048,
    });
    assert.equal(decision.type, "INITIALIZE");
    assert.equal(decision.underlyingPrice, 24048);
  });

  it("3. Initial combined premium capture transitions to OBSERVING and does not buy immediately", () => {
    const config = makeConfig();
    const observing = makeObservingState(280);

    assert.equal(observing.phase, "OBSERVING");
    assert.equal(observing.initialCombinedPremium, 280);
    assert.equal(observing.observationReference, 280);
    assert.equal(observing.entries.length, 0);

    const decision = evaluateStraddleTick(observing, config, {
      timestampMs: istMs("2026-06-18", "09:20:01"),
      cePrice: 140,
      pePrice: 140,
    });
    assert.equal(decision.type, "WAIT");
  });

  it("4. Computes IST trading date correctly across UTC midnight boundary", () => {
    const utcJustBeforeIstMidnight = new Date("2026-06-17T18:29:59Z").getTime();
    const utcAtIstMidnight = new Date("2026-06-17T18:30:00Z").getTime();

    assert.equal(getIstTradingDate(utcJustBeforeIstMidnight), "2026-06-17");
    assert.equal(getIstTradingDate(utcAtIstMidnight), "2026-06-18");
  });

  it("5. Correctly handles square-off times containing :00 (e.g. 15:00)", () => {
    const before = istMs("2026-06-18", "14:59:59");
    const at = istMs("2026-06-18", "15:00:00");
    const after = istMs("2026-06-18", "15:00:30");

    assert.equal(isAtOrAfterSquareOff(before, "15:00"), false);
    assert.equal(isAtOrAfterSquareOff(at, "15:00"), true);
    assert.equal(isAtOrAfterSquareOff(after, "15:00"), true);
  });

  it("6. Produces no new entry at or after square-off even if premium dropped > entryDropPoints", () => {
    const config = makeConfig({ rules: { squareOffTime: "15:00" } });
    const observing = makeObservingState(280);

    const decision = evaluateStraddleTick(observing, config, {
      timestampMs: istMs("2026-06-18", "15:00:00"),
      cePrice: 100,
      pePrice: 100,
    });
    assert.equal(decision.type, "COMPLETE_DAY");
    assert.equal(decision.reason, "NO_ENTRY_EOD");
  });

  it("Late manual start after 09:20 produces warning and blocks, while already-running strategy is not blocked", () => {
    const config = makeConfig();
    const fresh = createInitialStraddleState("2026-06-18");

    const late = evaluateManualStart(istMs("2026-06-18", "09:25:00"), config.rules, fresh);
    assert.equal(late.isLateStart, true);
    assert.ok(late.warning);
    assert.equal(late.nextState.phase, "LATE_START_BLOCKED");

    const lateTick = evaluateStraddleTick(late.nextState, config, {
      timestampMs: istMs("2026-06-18", "09:26:00"),
      underlyingPrice: 24050,
      cePrice: 100,
      pePrice: 100,
    });
    assert.equal(lateTick.type, "WAIT");

    const observing = makeObservingState(280);
    const recheck = evaluateManualStart(istMs("2026-06-18", "10:00:00"), config.rules, observing);
    assert.equal(recheck.isLateStart, false);
    assert.equal(recheck.nextState.phase, "OBSERVING");
  });
});

describe("STRADDLE_AVERAGING — ATM Strike Selection", () => {
  it("7. Selects the closest available ATM strike without assuming fixed intervals", () => {
    const contracts: OptionContractCandidate[] = [
      { token: "1", symbol: "BN24100CE", strike: 48100, optionType: "CE", expiry: "18JUN2026", lotSize: 30 },
      { token: "2", symbol: "BN24100PE", strike: 48100, optionType: "PE", expiry: "18JUN2026", lotSize: 30 },
      { token: "3", symbol: "BN48350CE", strike: 48350, optionType: "CE", expiry: "18JUN2026", lotSize: 30 },
      { token: "4", symbol: "BN48350PE", strike: 48350, optionType: "PE", expiry: "18JUN2026", lotSize: 30 },
    ];
    const selected = selectAtmStraddleContracts(48290, "18JUN2026", contracts);
    assert.equal(selected.strike, 48350);
    assert.equal(selected.ce.token, "3");
    assert.equal(selected.pe.token, "4");
    assert.equal(selected.lotSize, 30);
  });

  it("8. Equidistant strikes select the higher strike", () => {
    const selected = selectAtmStraddleContracts(24025, "18JUN2026", makeContracts());
    assert.equal(selected.strike, 24050);
  });

  it("9. Rejects when CE or PE contract is missing for all strikes", () => {
    const incomplete: OptionContractCandidate[] = [
      { token: "1001", symbol: "NIFTY18JUN2624000CE", strike: 24000, optionType: "CE", expiry: "18JUN2026", lotSize: 75 },
    ];
    assert.throws(
      () => selectAtmStraddleContracts(24000, "18JUN2026", incomplete),
      /No valid matching CE\/PE/,
    );
  });

  it("10. Rejects mismatched expiry or incompatible lot size", () => {
    const wrongExpiry = makeContracts("25JUN2026", 75);
    assert.throws(
      () => selectAtmStraddleContracts(24050, "18JUN2026", wrongExpiry),
      /No valid matching CE\/PE/,
    );

    const mismatchedLotSize: OptionContractCandidate[] = [
      { token: "1", symbol: "NIFTY18JUN2624050CE", strike: 24050, optionType: "CE", expiry: "18JUN2026", lotSize: 75 },
      { token: "2", symbol: "NIFTY18JUN2624050PE", strike: 24050, optionType: "PE", expiry: "18JUN2026", lotSize: 50 },
    ];
    assert.throws(
      () => selectAtmStraddleContracts(24050, "18JUN2026", mismatchedLotSize),
      /No valid matching CE\/PE/,
    );
  });
});

describe("STRADDLE_AVERAGING — Entry Conditions & Lot Progression", () => {
  it("11. Initial reference 280, premium 261: no purchase", () => {
    const config = makeConfig();
    const state = makeObservingState(280);
    const decision = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "09:25:00"),
      cePrice: 130.5,
      pePrice: 130.5,
    });
    assert.equal(decision.type, "WAIT");
  });

  it("12. Initial reference 280, premium 260: purchase 1 lot per leg", () => {
    const config = makeConfig();
    const state = makeObservingState(280, 75);
    const decision = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "09:25:00"),
      cePrice: 130,
      pePrice: 130,
    });
    assert.equal(decision.type, "BUY_PAIR");
    assert.equal(decision.entryNumber, 1);
    assert.equal(decision.lotsPerLeg, 1);
    assert.equal(decision.qtyPerLeg, 75);
    assert.equal(decision.triggerThreshold, 260);
  });

  it("13. Initial reference 280, sudden drop to 220: purchases ONLY 1 lot per leg", () => {
    const config = makeConfig();
    const state = makeObservingState(280, 75);
    const decision = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "09:25:00"),
      cePrice: 110,
      pePrice: 110,
    });
    assert.equal(decision.type, "BUY_PAIR");
    assert.equal(decision.entryNumber, 1);
    assert.equal(decision.lotsPerLeg, 1);
    assert.equal(decision.qtyPerLeg, 75);
  });

  it("14. After successful fill at 220, next entry threshold is 200", () => {
    const config = makeConfig();
    let state = makeObservingState(280, 75);
    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 110,
        pePrice: 110,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        cePositionId: "ce1",
        pePositionId: "pe1",
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );

    assert.equal(state.observationReference, 220);

    const noBuy = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "09:26:00"),
      cePrice: 100.5,
      pePrice: 100,
    });
    assert.equal(noBuy.type, "WAIT");

    const buy2 = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "09:27:00"),
      cePrice: 100,
      pePrice: 100,
    });
    assert.equal(buy2.type, "BUY_PAIR");
    assert.equal(buy2.entryNumber, 2);
    assert.equal(buy2.lotsPerLeg, 2);
    assert.equal(buy2.triggerThreshold, 200);
  });

  it("15. Actual fill price differs from trigger price: uses actual fill price as new reference", () => {
    const config = makeConfig();
    let state = makeObservingState(280, 75);
    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 128,
        pePrice: 129,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );
    assert.equal(state.observationReference, 257);

    assert.equal(
      evaluateStraddleTick(state, config, {
        timestampMs: istMs("2026-06-18", "09:26:00"),
        cePrice: 119,
        pePrice: 119,
      }).type,
      "WAIT",
    );
    const next = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "09:27:00"),
      cePrice: 118.5,
      pePrice: 118.5,
    });
    assert.equal(next.type, "BUY_PAIR");
    assert.equal(next.triggerThreshold, 237);
  });

  it("16-18. Entry quantities progress 1, 2, 4, 8 (total 15 lots); no 5th entry after 3 doublings", () => {
    const config = makeConfig();
    const lotSize = 75;
    let state = makeObservingState(280, lotSize);
    const expectedLots = [1, 2, 4, 8];
    const fillCombined = [260, 240, 220, 200];

    for (let i = 0; i < 4; i++) {
      const price = fillCombined[i]!;
      const decision = evaluateStraddleTick(state, config, {
        timestampMs: istMs("2026-06-18", `09:${30 + i}:00`),
        cePrice: price / 2,
        pePrice: price / 2,
      });
      assert.equal(decision.type, "BUY_PAIR");
      assert.equal(decision.lotsPerLeg, expectedLots[i]);
      assert.equal(decision.qtyPerLeg, expectedLots[i]! * lotSize);

      state = applyPairedBuyConfirmed(
        state,
        {
          executionId: `s1:2026-06-18:BUY:${i + 1}`,
          cePrice: price / 2,
          pePrice: price / 2,
          ceQty: decision.qtyPerLeg,
          peQty: decision.qtyPerLeg,
          lotsPerLeg: decision.lotsPerLeg,
          cePositionId: "ce-pos",
          pePositionId: "pe-pos",
          executedAtMs: istMs("2026-06-18", `09:${30 + i}:00`),
        },
        config,
      );
    }

    const metrics = deriveStraddleMetrics(state, config.rules);
    assert.equal(metrics.entriesCount, 4);
    assert.equal(metrics.doublingsUsed, 3);
    assert.equal(metrics.totalLotsPerLeg, 15);
    assert.equal(metrics.totalQtyPerLeg, 15 * lotSize);

    const afterMax = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "10:00:00"),
      cePrice: 75,
      pePrice: 75,
    });
    assert.equal(afterMax.type, "WAIT");
  });

  it("19. maxDoublings = 0 permits only the initial entry", () => {
    const config = makeConfig({ trade: { maxDoublings: 0 } });
    let state = makeObservingState(280, 75);

    const first = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "09:25:00"),
      cePrice: 130,
      pePrice: 130,
    });
    assert.equal(first.type, "BUY_PAIR");

    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );

    const second = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "09:30:00"),
      cePrice: 100,
      pePrice: 100,
    });
    assert.equal(second.type, "WAIT");
  });

  it("20. Custom initialLots, quantityMultiplier, and entryDropPoints are respected", () => {
    const config = makeConfig({
      rules: { entryDropPoints: 15 },
      trade: { initialLots: 2, quantityMultiplier: 3, maxDoublings: 2 },
    });
    let state = makeObservingState(300, 30);

    const d1 = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "09:25:00"),
      cePrice: 142.5,
      pePrice: 142.5,
    });
    assert.equal(d1.type, "BUY_PAIR");
    assert.equal(d1.lotsPerLeg, 2);
    assert.equal(d1.qtyPerLeg, 60);

    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 142.5,
        pePrice: 142.5,
        ceQty: 60,
        peQty: 60,
        lotsPerLeg: 2,
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );

    const d2 = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "09:30:00"),
      cePrice: 135,
      pePrice: 135,
    });
    assert.equal(d2.type, "BUY_PAIR");
    assert.equal(d2.lotsPerLeg, 6);
    assert.equal(d2.qtyPerLeg, 180);
  });
});

describe("STRADDLE_AVERAGING — Exit Conditions & Weighted Average", () => {
  it("21-23. Single entry at 260 has target 310; 309.99 waits, 310 exits", () => {
    const config = makeConfig();
    let state = makeObservingState(280, 75);
    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );

    assert.equal(calculateExitTarget(state.entries, config.rules), 310);

    const almost = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "10:00:00"),
      cePrice: 155,
      pePrice: 154.99,
    });
    assert.equal(almost.type, "WAIT");

    const hit = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "10:01:00"),
      cePrice: 155,
      pePrice: 155,
    });
    assert.equal(hit.type, "EXIT_PAIR");
    assert.equal(hit.reason, "TARGET");
    assert.equal(hit.qtyPerLeg, 75);
    assert.equal(hit.targetPremium, 310);
  });

  it("24-25. Entries at 260, 240, 220 (lots 1, 2, 4) -> weighted avg ~231.428571, target ~241.428571", () => {
    const config = makeConfig();
    const lotSize = 75;
    let state = makeObservingState(280, lotSize);

    const fills = [
      { price: 260, lots: 1 },
      { price: 240, lots: 2 },
      { price: 220, lots: 4 },
    ];
    for (let i = 0; i < fills.length; i++) {
      const f = fills[i]!;
      state = applyPairedBuyConfirmed(
        state,
        {
          executionId: `s1:2026-06-18:BUY:${i + 1}`,
          cePrice: f.price / 2,
          pePrice: f.price / 2,
          ceQty: f.lots * lotSize,
          peQty: f.lots * lotSize,
          lotsPerLeg: f.lots,
          executedAtMs: istMs("2026-06-18", "09:30:00"),
        },
        config,
      );
    }

    const avg = calculateWeightedAverageCombinedEntry(state.entries)!;
    const target = calculateExitTarget(state.entries, config.rules)!;
    assert.ok(Math.abs(avg - 1620 / 7) < 1e-10);
    assert.ok(Math.abs(avg - 231.42857142857142) < 1e-10);
    assert.ok(Math.abs(target - 241.42857142857142) < 1e-10);
  });

  it("26-27. Entries at 260, 240, 220, 200 (lots 1, 2, 4, 8) -> weighted avg ~214.666667, target ~224.666667", () => {
    const config = makeConfig();
    const lotSize = 75;
    let state = makeObservingState(280, lotSize);

    const fills = [
      { price: 260, lots: 1 },
      { price: 240, lots: 2 },
      { price: 220, lots: 4 },
      { price: 200, lots: 8 },
    ];
    for (let i = 0; i < fills.length; i++) {
      const f = fills[i]!;
      state = applyPairedBuyConfirmed(
        state,
        {
          executionId: `s1:2026-06-18:BUY:${i + 1}`,
          cePrice: f.price / 2,
          pePrice: f.price / 2,
          ceQty: f.lots * lotSize,
          peQty: f.lots * lotSize,
          lotsPerLeg: f.lots,
          executedAtMs: istMs("2026-06-18", "09:30:00"),
        },
        config,
      );
    }

    const avg = calculateWeightedAverageCombinedEntry(state.entries)!;
    const target = calculateExitTarget(state.entries, config.rules)!;
    assert.ok(Math.abs(avg - 3220 / 15) < 1e-10);
    assert.ok(Math.abs(avg - 214.66666666666666) < 1e-10);
    assert.ok(Math.abs(target - 224.66666666666666) < 1e-10);
  });

  it("28. Custom single-entry and averaged-entry targets are respected", () => {
    const config = makeConfig({
      rules: { singleEntryTarget: 35, averagedEntryTarget: 12.5 },
    });
    let state = makeObservingState(280, 75);
    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );
    assert.equal(calculateExitTarget(state.entries, config.rules), 295);

    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:2",
        cePrice: 120,
        pePrice: 120,
        ceQty: 150,
        peQty: 150,
        lotsPerLeg: 2,
        executedAtMs: istMs("2026-06-18", "09:30:00"),
      },
      config,
    );
    assert.ok(
      Math.abs(calculateExitTarget(state.entries, config.rules)! - (740 / 3 + 12.5)) < 1e-10,
    );
  });

  it("29. End-of-day exits open positions regardless of profit or loss", () => {
    const config = makeConfig({ rules: { squareOffTime: "15:15" } });
    let state = makeObservingState(280, 75);
    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );

    const eodLoss = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "15:15:00"),
      cePrice: 75,
      pePrice: 75,
    });
    assert.equal(eodLoss.type, "EXIT_PAIR");
    assert.equal(eodLoss.reason, "EOD_SQUARE_OFF");
    assert.equal(eodLoss.qtyPerLeg, 75);
  });

  it("30. End-of-day with no purchases completes the day without orders", () => {
    const config = makeConfig({ rules: { squareOffTime: "15:15" } });
    const state = makeObservingState(280, 75);
    const ts = istMs("2026-06-18", "15:15:00");

    const decision = evaluateStraddleTick(state, config, {
      timestampMs: ts,
      cePrice: 140,
      pePrice: 140,
    });
    assert.equal(decision.type, "COMPLETE_DAY");
    assert.equal(decision.reason, "NO_ENTRY_EOD");

    const completed = applyDayCompletedWithoutTrades(state, ts);
    assert.equal(completed.phase, "COMPLETED");
    assert.equal(completed.exitReason, "NO_ENTRY_EOD");
    assert.equal(completed.completedAtMs, ts);
  });
});

describe("STRADDLE_AVERAGING — State Safety & Determinism", () => {
  it("31. Generating BUY_PAIR does not mutate state or increment entries", () => {
    const config = makeConfig();
    const state = makeObservingState(280, 75);
    const snapshot = JSON.stringify(state);

    const decision = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "09:25:00"),
      cePrice: 130,
      pePrice: 130,
    });
    assert.equal(decision.type, "BUY_PAIR");
    assert.equal(JSON.stringify(state), snapshot);
    assert.equal(state.entries.length, 0);
    assert.equal(state.observationReference, 280);
  });

  it("32-33. Failed execution leaves state intact; confirmed execution updates state", () => {
    const config = makeConfig();
    const state = makeObservingState(280, 75);

    const afterFailure = applyExecutionFailed(state);
    assert.equal(afterFailure.entries.length, 0);
    assert.equal(afterFailure.observationReference, 280);
    assert.equal(afterFailure.phase, "OBSERVING");

    const afterConfirm = applyPairedBuyConfirmed(
      afterFailure,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 129,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        cePositionId: "ce-1",
        pePositionId: "pe-1",
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );
    assert.equal(afterConfirm.phase, "POSITION_OPEN");
    assert.equal(afterConfirm.entries.length, 1);
    assert.equal(afterConfirm.observationReference, 259);
    assert.equal(afterConfirm.cePositionId, "ce-1");
    assert.equal(afterConfirm.pePositionId, "pe-1");
  });

  it("34. Mismatched CE and PE execution quantities are rejected on buy and exit", () => {
    const config = makeConfig();
    const state = makeObservingState(280, 75);

    assert.throws(
      () =>
        applyPairedBuyConfirmed(
          state,
          {
            executionId: "s1:2026-06-18:BUY:1",
            cePrice: 130,
            pePrice: 130,
            ceQty: 75,
            peQty: 150,
            lotsPerLeg: 1,
            executedAtMs: istMs("2026-06-18", "09:25:00"),
          },
          config,
        ),
      /Mismatched CE/,
    );

    const openState = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );

    assert.throws(
      () =>
        applyPairedExitConfirmed(openState, {
          executionId: "s1:2026-06-18:EXIT:TARGET",
          cePrice: 155,
          pePrice: 155,
          ceQty: 75,
          peQty: 50,
          exitReason: "TARGET",
          executedAtMs: istMs("2026-06-18", "10:00:00"),
        }),
      /Mismatched CE/,
    );
  });

  it("35. Failed exit does not mark the cycle completed", () => {
    const config = makeConfig();
    let state = makeObservingState(280, 75);
    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        cePositionId: "ce-1",
        pePositionId: "pe-1",
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );
    const exitingState: StraddleAveragingState = { ...state, phase: "EXITING" };
    const recovered = applyExecutionFailed(exitingState);

    assert.equal(recovered.phase, "POSITION_OPEN");
    assert.equal(recovered.completedAtMs, null);
    assert.equal(recovered.exitReason, null);

    assert.throws(
      () => applyDayCompletedWithoutTrades(recovered, istMs("2026-06-18", "15:15:00")),
      /Cannot complete trading day without trades/,
    );
  });

  it("36. Completed cycle prevents further same-day purchases and preserves completion on same-day prepare", () => {
    const config = makeConfig();
    let state = makeObservingState(280, 75);
    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );
    state = applyPairedExitConfirmed(state, {
      executionId: "s1:2026-06-18:EXIT:TARGET",
      cePrice: 155,
      pePrice: 155,
      ceQty: 75,
      peQty: 75,
      exitReason: "TARGET",
      executedAtMs: istMs("2026-06-18", "10:00:00"),
    });

    assert.equal(state.phase, "COMPLETED");
    assert.equal(state.exitReason, "TARGET");

    const sameDayPrepared = prepareStateForTradingDay(state, istMs("2026-06-18", "11:00:00"));
    assert.equal(sameDayPrepared.phase, "COMPLETED");

    const decision = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "11:05:00"),
      cePrice: 80,
      pePrice: 80,
    });
    assert.equal(decision.type, "WAIT");
  });

  it("37. New trading date resets completed state but NEVER discards unresolved open positions", () => {
    const config = makeConfig();
    let openState = makeObservingState(280, 75, "2026-06-18");
    openState = applyPairedBuyConfirmed(
      openState,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        cePositionId: "ce-open",
        pePositionId: "pe-open",
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );

    const nextDayWithOpen = prepareStateForTradingDay(
      openState,
      istMs("2026-06-19", "09:15:00"),
    );
    assert.equal(nextDayWithOpen.phase, "POSITION_OPEN");
    assert.equal(nextDayWithOpen.cePositionId, "ce-open");
    assert.equal(nextDayWithOpen.entries.length, 1);

    const closedState = applyPairedExitConfirmed(openState, {
      executionId: "s1:2026-06-18:EXIT:TARGET",
      cePrice: 155,
      pePrice: 155,
      ceQty: 75,
      peQty: 75,
      exitReason: "TARGET",
      executedAtMs: istMs("2026-06-18", "10:00:00"),
    });
    const nextDayClean = prepareStateForTradingDay(
      closedState,
      istMs("2026-06-19", "09:15:00"),
    );
    assert.equal(nextDayClean.tradingDate, "2026-06-19");
    assert.equal(nextDayClean.phase, "WAITING_FOR_START");
    assert.equal(nextDayClean.entries.length, 0);
  });

  it("38. Invalid or missing prices never produce fabricated fills", () => {
    const config = makeConfig();
    const state = makeObservingState(280, 75);

    assert.throws(() => calculateCombinedPremium(null, 100));
    assert.throws(() => calculateCombinedPremium(100, -1));
    assert.throws(() => calculateCombinedPremium(Number.NaN, 100));
    assert.throws(() => calculateCombinedPremium(Number.POSITIVE_INFINITY, 100));
    assert.throws(() => calculateCombinedPremium(0, 100));

    for (const bad of [
      { cePrice: null, pePrice: 120 },
      { cePrice: 120, pePrice: undefined },
      { cePrice: -5, pePrice: 120 },
      { cePrice: Number.NaN, pePrice: 120 },
      { cePrice: 0, pePrice: 120 },
    ]) {
      const decision = evaluateStraddleTick(state, config, {
        timestampMs: istMs("2026-06-18", "09:30:00"),
        ...bad,
      });
      assert.equal(decision.type, "WAIT");
    }
  });

  it("39. Unsafe integer quantities are rejected", () => {
    assert.throws(
      () =>
        calculateEntryQuantity({
          initialLots: 1,
          quantityMultiplier: 2,
          entriesCount: 60,
          lotSize: 75,
        }),
      /safe integer/,
    );
    assert.throws(
      () =>
        calculateEntryQuantity({
          initialLots: 1.5,
          quantityMultiplier: 2,
          entriesCount: 0,
          lotSize: 75,
        }),
      /positive safe integer/,
    );
  });

  it("40. Identical input event sequences produce identical decisions and JSON-serializable state", () => {
    const config = makeConfig();
    const contracts = makeContracts("18JUN2026", 75);

    function runSequence() {
      let state = createInitialStraddleState("2026-06-18");
      const decisions: unknown[] = [];

      const events = [
        { timestampMs: istMs("2026-06-18", "09:19:00"), underlyingPrice: 24040 },
        { timestampMs: istMs("2026-06-18", "09:20:00"), underlyingPrice: 24040 },
        { timestampMs: istMs("2026-06-18", "09:21:00"), cePrice: 135, pePrice: 135 },
        { timestampMs: istMs("2026-06-18", "09:25:00"), cePrice: 130, pePrice: 130 },
        { timestampMs: istMs("2026-06-18", "09:35:00"), cePrice: 120, pePrice: 120 },
        { timestampMs: istMs("2026-06-18", "10:15:00"), cePrice: 130, pePrice: 130 },
      ];

      for (const ev of events) {
        const d = evaluateStraddleTick(state, config, ev);
        decisions.push(d);
        if (d.type === "INITIALIZE") {
          const locked = selectAtmStraddleContracts(d.underlyingPrice, "18JUN2026", contracts);
          state = applyInitializationConfirmed(state, {
            tradingDate: "2026-06-18",
            contracts: locked,
            cePrice: 140,
            pePrice: 140,
            timestampMs: d.timestampMs,
          });
        } else if (d.type === "BUY_PAIR") {
          state = applyPairedBuyConfirmed(
            state,
            {
              executionId: `s1:2026-06-18:BUY:${d.entryNumber}`,
              cePrice: d.observedCePrice,
              pePrice: d.observedPePrice,
              ceQty: d.qtyPerLeg,
              peQty: d.qtyPerLeg,
              lotsPerLeg: d.lotsPerLeg,
              executedAtMs: d.timestampMs,
            },
            config,
          );
        } else if (d.type === "EXIT_PAIR") {
          state = applyPairedExitConfirmed(state, {
            executionId: `s1:2026-06-18:EXIT:${d.reason}`,
            cePrice: d.observedCePrice,
            pePrice: d.observedPePrice,
            ceQty: d.qtyPerLeg,
            peQty: d.qtyPerLeg,
            exitReason: d.reason,
            executedAtMs: d.timestampMs,
          });
        }
      }

      return { decisions, state: JSON.parse(JSON.stringify(state)) };
    }

    const run1 = runSequence();
    const run2 = runSequence();
    assert.deepEqual(run1, run2);
    assert.equal(run1.state.phase, "COMPLETED");
    assert.equal(run1.state.exitReason, "TARGET");
  });
});

describe("STRADDLE_AVERAGING — Phase 2.1 Safety Regressions", () => {
  it("R1. Repeated initialization cannot overwrite locked contracts or observation reference", () => {
    const observing = makeObservingState(280, 75, "2026-06-18");
    const otherContracts = selectAtmStraddleContracts(24100, "18JUN2026", makeContracts());

    assert.throws(
      () =>
        applyInitializationConfirmed(observing, {
          tradingDate: "2026-06-18",
          contracts: otherContracts,
          cePrice: 200,
          pePrice: 200,
          timestampMs: istMs("2026-06-18", "09:20:30"),
        }),
      /Invalid initialization transition/,
    );

    // Even if phase were artificially WAITING_FOR_START with lockedStrike already set
    const corrupted: StraddleAveragingState = { ...observing, phase: "WAITING_FOR_START" };
    assert.throws(
      () =>
        applyInitializationConfirmed(corrupted, {
          tradingDate: "2026-06-18",
          contracts: otherContracts,
          cePrice: 200,
          pePrice: 200,
          timestampMs: istMs("2026-06-18", "09:20:30"),
        }),
      /already locked/,
    );
  });

  it("R2. Initialization after a successful purchase is rejected", () => {
    const config = makeConfig();
    let state = makeObservingState(280, 75, "2026-06-18");
    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );
    const contracts = selectAtmStraddleContracts(24050, "18JUN2026", makeContracts());

    assert.throws(
      () =>
        applyInitializationConfirmed(state, {
          tradingDate: "2026-06-18",
          contracts,
          cePrice: 140,
          pePrice: 140,
          timestampMs: istMs("2026-06-18", "09:20:00"),
        }),
      /Invalid initialization transition/,
    );
  });

  it("R3. Initialization after completion or late-start-blocked is rejected", () => {
    const contracts = selectAtmStraddleContracts(24050, "18JUN2026", makeContracts());
    const completed = applyDayCompletedWithoutTrades(
      makeObservingState(280, 75, "2026-06-18"),
      istMs("2026-06-18", "15:15:00"),
    );
    assert.throws(
      () =>
        applyInitializationConfirmed(completed, {
          tradingDate: "2026-06-18",
          contracts,
          cePrice: 140,
          pePrice: 140,
          timestampMs: istMs("2026-06-18", "09:20:00"),
        }),
      /Invalid initialization transition/,
    );

    const blocked = applyInitializationBlocked(createInitialStraddleState("2026-06-18"), {
      reason: "Window missed",
      timestampMs: istMs("2026-06-18", "09:21:00"),
    });
    assert.throws(
      () =>
        applyInitializationConfirmed(blocked, {
          tradingDate: "2026-06-18",
          contracts,
          cePrice: 140,
          pePrice: 140,
          timestampMs: istMs("2026-06-18", "09:20:00"),
        }),
      /Invalid initialization transition/,
    );
  });

  it("R4. Invalid or mismatched initialization trading date is rejected", () => {
    const state = createInitialStraddleState("2026-06-18");
    const contracts = selectAtmStraddleContracts(24050, "18JUN2026", makeContracts());

    // tradingDate doesn't match timestampMs
    assert.throws(
      () =>
        applyInitializationConfirmed(state, {
          tradingDate: "2026-06-19",
          contracts,
          cePrice: 140,
          pePrice: 140,
          timestampMs: istMs("2026-06-18", "09:20:00"),
        }),
      /does not match timestamp IST date/,
    );

    // tradingDate matches timestampMs but differs from state.tradingDate
    assert.throws(
      () =>
        applyInitializationConfirmed(state, {
          tradingDate: "2026-06-19",
          contracts,
          cePrice: 140,
          pePrice: 140,
          timestampMs: istMs("2026-06-19", "09:20:00"),
        }),
      /does not match intended state tradingDate/,
    );
  });

  it("R5. Identical CE and PE tokens are rejected in strike selection and initialization", () => {
    const duplicateTokenContracts: OptionContractCandidate[] = [
      { token: "SAME", symbol: "NIFTY18JUN2624050CE", strike: 24050, optionType: "CE", expiry: "18JUN2026", lotSize: 75 },
      { token: "SAME", symbol: "NIFTY18JUN2624050PE", strike: 24050, optionType: "PE", expiry: "18JUN2026", lotSize: 75 },
    ];
    assert.throws(
      () => selectAtmStraddleContracts(24050, "18JUN2026", duplicateTokenContracts),
      /No valid matching CE\/PE/,
    );

    assert.throws(
      () =>
        applyInitializationConfirmed(createInitialStraddleState("2026-06-18"), {
          tradingDate: "2026-06-18",
          contracts: {
            strike: 24050,
            expiry: "18JUN2026",
            lotSize: 75,
            ce: { token: "SAME", symbol: "NIFTY18JUN2624050CE", optionType: "CE" },
            pe: { token: "SAME", symbol: "NIFTY18JUN2624050PE", optionType: "PE" },
          },
          cePrice: 140,
          pePrice: 140,
          timestampMs: istMs("2026-06-18", "09:20:00"),
        }),
      /tokens must be distinct/,
    );
  });

  it("R6. Incorrect confirmed entry quantity or lot progression is rejected", () => {
    const config = makeConfig();
    let state = makeObservingState(280, 75, "2026-06-18");

    // 1st entry expects 1 lot (75 qty), passing 2 lots (150 qty) must throw
    assert.throws(
      () =>
        applyPairedBuyConfirmed(
          state,
          {
            executionId: "s1:2026-06-18:BUY:1",
            cePrice: 130,
            pePrice: 130,
            ceQty: 150,
            peQty: 150,
            lotsPerLeg: 2,
            executedAtMs: istMs("2026-06-18", "09:25:00"),
          },
          config,
        ),
      /does not match expected progression/,
    );

    // Valid 1st entry
    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );

    // 2nd entry expects 2 lots (150 qty), passing 1 lot (75 qty) must throw
    assert.throws(
      () =>
        applyPairedBuyConfirmed(
          state,
          {
            executionId: "s1:2026-06-18:BUY:2",
            cePrice: 120,
            pePrice: 120,
            ceQty: 75,
            peQty: 75,
            lotsPerLeg: 1,
            executedAtMs: istMs("2026-06-18", "09:30:00"),
          },
          config,
        ),
      /does not match expected progression/,
    );

    // Mismatched trading date on buy is also rejected
    assert.throws(
      () =>
        applyPairedBuyConfirmed(
          state,
          {
            executionId: "s1:2026-06-19:BUY:2",
            cePrice: 120,
            pePrice: 120,
            ceQty: 150,
            peQty: 150,
            lotsPerLeg: 2,
            executedAtMs: istMs("2026-06-19", "09:30:00"),
          },
          config,
        ),
      /does not match state trading date/,
    );
  });

  it("R7. Purchase confirmation before initialization is rejected", () => {
    const config = makeConfig();
    const uninitialized = createInitialStraddleState("2026-06-18");

    assert.throws(
      () =>
        applyPairedBuyConfirmed(
          uninitialized,
          {
            executionId: "s1:2026-06-18:BUY:1",
            cePrice: 130,
            pePrice: 130,
            ceQty: 75,
            peQty: 75,
            lotsPerLeg: 1,
            executedAtMs: istMs("2026-06-18", "09:25:00"),
          },
          config,
        ),
      /Invalid paired buy transition from phase WAITING_FOR_START/,
    );
  });

  it("R8. Purchase confirmation while EXITING is rejected", () => {
    const config = makeConfig();
    let state = makeObservingState(280, 75, "2026-06-18");
    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );
    const exiting: StraddleAveragingState = { ...state, phase: "EXITING" };

    assert.throws(
      () =>
        applyPairedBuyConfirmed(
          exiting,
          {
            executionId: "s1:2026-06-18:BUY:2",
            cePrice: 120,
            pePrice: 120,
            ceQty: 150,
            peQty: 150,
            lotsPerLeg: 2,
            executedAtMs: istMs("2026-06-18", "09:30:00"),
          },
          config,
        ),
      /Invalid paired buy transition from phase EXITING/,
    );
  });

  it("R9. Duplicate buy confirmation cannot increase entry count or quantity", () => {
    const config = makeConfig();
    const observing = makeObservingState(280, 75, "2026-06-18");
    const confirmation = {
      executionId: "s1:2026-06-18:BUY:1",
      cePrice: 130,
      pePrice: 130,
      ceQty: 75,
      peQty: 75,
      lotsPerLeg: 1,
      cePositionId: "ce-1",
      pePositionId: "pe-1",
      executedAtMs: istMs("2026-06-18", "09:25:00"),
    };

    const afterFirst = applyPairedBuyConfirmed(observing, confirmation, config);
    const afterDuplicate = applyPairedBuyConfirmed(afterFirst, confirmation, config);

    assert.strictEqual(afterDuplicate, afterFirst);
    assert.equal(afterDuplicate.entries.length, 1);
    assert.equal(deriveStraddleMetrics(afterDuplicate, config.rules).totalQtyPerLeg, 75);
  });

  it("R10. Duplicate exit confirmation cannot reopen or modify a completed cycle", () => {
    const config = makeConfig();
    let state = makeObservingState(280, 75, "2026-06-18");
    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );
    const exitConf = {
      executionId: "s1:2026-06-18:EXIT:TARGET",
      cePrice: 155,
      pePrice: 155,
      ceQty: 75,
      peQty: 75,
      exitReason: "TARGET" as const,
      executedAtMs: istMs("2026-06-18", "10:00:00"),
    };

    const completed = applyPairedExitConfirmed(state, exitConf);
    const duplicateExit = applyPairedExitConfirmed(completed, exitConf);
    assert.strictEqual(duplicateExit, completed);
    assert.equal(duplicateExit.phase, "COMPLETED");
    assert.equal(duplicateExit.exitExecutionId, exitConf.executionId);

    // Different exit executionId on already-completed cycle must throw
    assert.throws(
      () =>
        applyPairedExitConfirmed(completed, {
          ...exitConf,
          executionId: "s1:2026-06-18:EXIT:EOD_SQUARE_OFF",
        }),
      /Invalid paired exit transition from phase COMPLETED/,
    );
  });

  it("R11. Full paired exit requires a valid open-position phase (POSITION_OPEN or EXITING)", () => {
    const observing = makeObservingState(280, 75, "2026-06-18");
    assert.throws(
      () =>
        applyPairedExitConfirmed(observing, {
          executionId: "s1:2026-06-18:EXIT:MANUAL",
          cePrice: 150,
          pePrice: 150,
          ceQty: 75,
          peQty: 75,
          exitReason: "MANUAL",
          executedAtMs: istMs("2026-06-18", "10:00:00"),
        }),
      /Invalid paired exit transition from phase OBSERVING/,
    );
  });

  it("R12-R13. Initialization works during 09:20:00-09:20:59 window and is blocked after", () => {
    const config = makeConfig();
    const state = createInitialStraddleState("2026-06-18");

    assert.equal(DEFAULT_INITIALIZATION_WINDOW_SECONDS, 59);
    assert.equal(isWithinInitializationWindow(istMs("2026-06-18", "09:20:00")), true);
    assert.equal(isWithinInitializationWindow(istMs("2026-06-18", "09:20:59")), true);
    assert.equal(isAfterInitializationWindow(istMs("2026-06-18", "09:20:59")), false);
    assert.equal(isAfterInitializationWindow(istMs("2026-06-18", "09:21:00")), true);

    const inside = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "09:20:59"),
      underlyingPrice: 24050,
    });
    assert.equal(inside.type, "INITIALIZE");

    const expired = evaluateStraddleTick(state, config, {
      timestampMs: istMs("2026-06-18", "09:21:00"),
      underlyingPrice: 24050,
    });
    assert.equal(expired.type, "BLOCK_LATE_INITIALIZATION");

    const blockedState = applyInitializationBlocked(state, {
      reason: expired.reason,
      timestampMs: expired.timestampMs,
    });
    assert.equal(blockedState.phase, "LATE_START_BLOCKED");
    assert.ok(blockedState.lateStartWarning);
  });

  it("R14. Previously initialized strategies continue operating normally after 09:20:59", () => {
    const config = makeConfig();
    const observing = makeObservingState(280, 75, "2026-06-18");

    const d = evaluateStraddleTick(observing, config, {
      timestampMs: istMs("2026-06-18", "11:30:00"),
      cePrice: 130,
      pePrice: 130,
    });
    assert.equal(d.type, "BUY_PAIR");
    assert.equal(d.entryNumber, 1);
  });

  it("R15-R16. Previous-day unresolved positions emit RECOVERY_REQUIRED, preserve state, and never buy", () => {
    const config = makeConfig();
    let prevDayOpen = makeObservingState(280, 75, "2026-06-18");
    prevDayOpen = applyPairedBuyConfirmed(
      prevDayOpen,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        cePositionId: "ce-prev",
        pePositionId: "pe-prev",
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );
    const snapshot = JSON.stringify(prevDayOpen);

    const decision = evaluateStraddleTick(prevDayOpen, config, {
      timestampMs: istMs("2026-06-19", "09:25:00"),
      underlyingPrice: 24050,
      cePrice: 80, // Huge drop that would normally trigger averaging
      pePrice: 80,
    });
    assert.equal(decision.type, "RECOVERY_REQUIRED");
    assert.equal(decision.previousTradingDate, "2026-06-18");
    assert.equal(decision.currentTradingDate, "2026-06-19");
    assert.equal(JSON.stringify(prevDayOpen), snapshot);
    assert.equal(prevDayOpen.phase, "POSITION_OPEN");
  });

  it("R17. Exact threshold comparisons with decimal prices absorb IEEE-754 artifacts without false triggers", () => {
    const config = makeConfig({
      rules: { entryDropPoints: 20, singleEntryTarget: 50, averagedEntryTarget: 10 },
    });
    // 140.05 + 140.05 = 280.1; 280.1 - 20 = 260.09999999999997 in IEEE-754
    const observing = makeObservingState(280.1, 75, "2026-06-18");

    // 130.05 + 130.05 = 260.1 (mathematically exact 280.1 - 20) MUST trigger BUY_PAIR
    const exactDrop = evaluateStraddleTick(observing, config, {
      timestampMs: istMs("2026-06-18", "09:25:00"),
      cePrice: 130.05,
      pePrice: 130.05,
    });
    assert.equal(exactDrop.type, "BUY_PAIR");

    // Confirm entry at 130.1 + 130.2 = 260.3 -> target 310.3
    const open = applyPairedBuyConfirmed(
      observing,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130.1,
        pePrice: 130.2,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );

    // 155.1 + 155.2 = 310.29999999999995 in IEEE-754 -> MUST trigger EXIT_PAIR
    const exactTarget = evaluateStraddleTick(open, config, {
      timestampMs: istMs("2026-06-18", "10:00:00"),
      cePrice: 155.1,
      pePrice: 155.2,
    });
    assert.equal(exactTarget.type, "EXIT_PAIR");
    assert.equal(exactTarget.reason, "TARGET");

    // Genuine 0.01 shortfall (310.29 vs 310.30) must still WAIT
    const genuineShortfall = evaluateStraddleTick(open, config, {
      timestampMs: istMs("2026-06-18", "10:00:00"),
      cePrice: 155.1,
      pePrice: 155.19,
    });
    assert.equal(genuineShortfall.type, "WAIT");
  });

  it("R18-R19. Full quantity progression validation includes actual lot size and rejects unsafe cumulative quantities", () => {
    const valid = validateQuantityProgressionForLotSize({
      initialLots: 1,
      quantityMultiplier: 2,
      maxDoublings: 3,
      lotSize: 75,
      maxSafeQuantity: PRISMA_INT32_MAX,
    });
    assert.deepEqual(valid.perEntryLots, [1, 2, 4, 8]);
    assert.deepEqual(valid.perEntryQuantities, [75, 150, 300, 600]);
    assert.equal(valid.totalLotsPerLeg, 15);
    assert.equal(valid.totalQuantityPerLeg, 1125);

    // Exceeds Prisma INT32_MAX when multiplied by lotSize = 75
    // 1 * 2^25 * 75 = 2,516,582,400 > 2,147,483,647
    assert.throws(
      () =>
        validateQuantityProgressionForLotSize({
          initialLots: 1,
          quantityMultiplier: 2,
          maxDoublings: 25,
          lotSize: 75,
          maxSafeQuantity: PRISMA_INT32_MAX,
        }),
      /exceeds maximum allowed quantity/,
    );

    // Exceeds JS MAX_SAFE_INTEGER when lotSize is large
    assert.throws(
      () =>
        validateQuantityProgressionForLotSize({
          initialLots: 1,
          quantityMultiplier: 2,
          maxDoublings: 50,
          lotSize: 75,
        }),
      /safe integer/,
    );
  });

  it("R20. Completed same-day state remains immutable to invalid execution confirmations", () => {
    const config = makeConfig();
    let state = makeObservingState(280, 75, "2026-06-18");
    state = applyPairedBuyConfirmed(
      state,
      {
        executionId: "s1:2026-06-18:BUY:1",
        cePrice: 130,
        pePrice: 130,
        ceQty: 75,
        peQty: 75,
        lotsPerLeg: 1,
        executedAtMs: istMs("2026-06-18", "09:25:00"),
      },
      config,
    );
    const completed = applyPairedExitConfirmed(state, {
      executionId: "s1:2026-06-18:EXIT:TARGET",
      cePrice: 155,
      pePrice: 155,
      ceQty: 75,
      peQty: 75,
      exitReason: "TARGET",
      executedAtMs: istMs("2026-06-18", "10:00:00"),
    });
    const snapshot = JSON.stringify(completed);

    // New buy confirmation with new executionId must throw
    assert.throws(
      () =>
        applyPairedBuyConfirmed(
          completed,
          {
            executionId: "s1:2026-06-18:BUY:2",
            cePrice: 120,
            pePrice: 120,
            ceQty: 150,
            peQty: 150,
            lotsPerLeg: 2,
            executedAtMs: istMs("2026-06-18", "10:05:00"),
          },
          config,
        ),
      /Invalid paired buy transition from phase COMPLETED/,
    );

    // Re-completing without trades must throw
    assert.throws(
      () => applyDayCompletedWithoutTrades(completed, istMs("2026-06-18", "15:15:00")),
      /Cannot complete trading day without trades from phase COMPLETED/,
    );

    assert.equal(JSON.stringify(completed), snapshot);
  });
});
