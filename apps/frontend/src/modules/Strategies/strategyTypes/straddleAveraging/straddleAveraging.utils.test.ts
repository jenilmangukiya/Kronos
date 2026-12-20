import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  STRADDLE_DEFAULTS,
  computeQuantityProgression,
  validateStraddleForm,
  buildStraddlePayloads,
  prefillStraddleFormValues,
  isValidAngelExpiryFormat,
  isStraddleActiveCyclePhase,
  StraddleFormInput,
} from "./straddleAveraging.utils";

const baseValidForm = (): StraddleFormInput => ({
  name: "NIFTY Straddle Averaging",
  symbol: "NIFTY",
  instrumentType: "OPTION",
  mode: "PAPER",
  tradeExpiry: "18JUN2026",
  squareOffTime: "15:15",
  straddleEntryDropPoints: STRADDLE_DEFAULTS.entryDropPoints,
  straddleInitialLots: STRADDLE_DEFAULTS.initialLots,
  straddleQuantityMultiplier: STRADDLE_DEFAULTS.quantityMultiplier,
  straddleMaxDoublings: STRADDLE_DEFAULTS.maxDoublings,
  straddleSingleEntryTarget: STRADDLE_DEFAULTS.singleEntryTarget,
  straddleAveragedEntryTarget: STRADDLE_DEFAULTS.averagedEntryTarget,
});

describe("straddleAveraging.utils — computeQuantityProgression", () => {
  it("computes default progression 1, 2, 4, 8 -> 15 lots/leg, 30 combined", () => {
    const res = computeQuantityProgression(1, 2, 3);
    assert.equal(res.valid, true);
    assert.equal(res.error, null);
    assert.equal(res.maxTotalEntries, 4);
    assert.equal(res.maxLotsPerLeg, 15);
    assert.equal(res.maxCombinedLots, 30);
    assert.equal(res.truncated, false);
    assert.deepEqual(res.rows, [
      { entryNumber: 1, additionalLotsPerLeg: 1, cumulativeLotsPerLeg: 1 },
      { entryNumber: 2, additionalLotsPerLeg: 2, cumulativeLotsPerLeg: 3 },
      { entryNumber: 3, additionalLotsPerLeg: 4, cumulativeLotsPerLeg: 7 },
      { entryNumber: 4, additionalLotsPerLeg: 8, cumulativeLotsPerLeg: 15 },
    ]);
  });

  it("supports maxDoublings = 0 (single entry only, no averaging)", () => {
    const res = computeQuantityProgression(2, 2, 0);
    assert.equal(res.valid, true);
    assert.equal(res.maxTotalEntries, 1);
    assert.equal(res.maxLotsPerLeg, 2);
    assert.equal(res.maxCombinedLots, 4);
    assert.deepEqual(res.rows, [
      { entryNumber: 1, additionalLotsPerLeg: 2, cumulativeLotsPerLeg: 2 },
    ]);
  });

  it("supports custom initialLots and multiplier (2, 3, 2 -> 2, 6, 18 = 26/leg, 52 combined)", () => {
    const res = computeQuantityProgression(2, 3, 2);
    assert.equal(res.valid, true);
    assert.equal(res.maxTotalEntries, 3);
    assert.equal(res.maxLotsPerLeg, 26);
    assert.equal(res.maxCombinedLots, 52);
  });

  it("supports multiplier = 1 with large maxDoublings and caps rendered rows safely", () => {
    const res = computeQuantityProgression(1, 1, 100, 16);
    assert.equal(res.valid, true);
    assert.equal(res.maxTotalEntries, 101);
    assert.equal(res.maxLotsPerLeg, 101);
    assert.equal(res.maxCombinedLots, 202);
    assert.equal(res.rows.length, 16);
    assert.equal(res.truncated, true);
  });

  it("rejects safe-integer overflow cleanly", () => {
    const res = computeQuantityProgression(1, 2, 60);
    assert.equal(res.valid, false);
    assert.ok(res.error?.includes("safe integer"));
  });

  it("rejects empty, decimal, zero/negative invalid inputs", () => {
    assert.equal(computeQuantityProgression("", 2, 3).valid, false);
    assert.equal(computeQuantityProgression(0, 2, 3).valid, false);
    assert.equal(computeQuantityProgression(1.5, 2, 3).valid, false);
    assert.equal(computeQuantityProgression(1, 0, 3).valid, false);
    assert.equal(computeQuantityProgression(1, 2, -1).valid, false);
  });
});

describe("straddleAveraging.utils — validateStraddleForm & isValidAngelExpiryFormat", () => {
  it("accepts valid default form", () => {
    const res = validateStraddleForm(baseValidForm());
    assert.equal(res.valid, true);
    assert.equal(res.firstError, null);
    assert.deepEqual(res.errors, {});
  });

  it("validates DDMMMYYYY expiry dates including real calendar dates", () => {
    assert.equal(isValidAngelExpiryFormat("18JUN2026"), true);
    assert.equal(isValidAngelExpiryFormat("29FEB2024"), true);
    assert.equal(isValidAngelExpiryFormat("29FEB2026"), false);
    assert.equal(isValidAngelExpiryFormat("2026-06-18"), false);
    assert.equal(isValidAngelExpiryFormat(""), false);
  });

  it("rejects invalid squareOffTime (<= 09:20 or > 15:30 or malformed)", () => {
    assert.equal(validateStraddleForm({ ...baseValidForm(), squareOffTime: "09:20" }).valid, false);
    assert.equal(validateStraddleForm({ ...baseValidForm(), squareOffTime: "09:15" }).valid, false);
    assert.equal(validateStraddleForm({ ...baseValidForm(), squareOffTime: "15:31" }).valid, false);
    assert.equal(validateStraddleForm({ ...baseValidForm(), squareOffTime: "15:30" }).valid, true);
    assert.equal(validateStraddleForm({ ...baseValidForm(), squareOffTime: "invalid" }).valid, false);
  });

  it("rejects non-OPTION instrument, unsupported symbol, LIVE mode, and non-positive numeric rules", () => {
    assert.equal(validateStraddleForm({ ...baseValidForm(), instrumentType: "FUTURE" }).valid, false);
    assert.equal(validateStraddleForm({ ...baseValidForm(), symbol: "FINNIFTY" }).valid, false);
    assert.equal(validateStraddleForm({ ...baseValidForm(), mode: "LIVE" }).valid, false);
    assert.equal(validateStraddleForm({ ...baseValidForm(), straddleEntryDropPoints: "" }).valid, false);
    assert.equal(validateStraddleForm({ ...baseValidForm(), straddleEntryDropPoints: 0 }).valid, false);
    assert.equal(validateStraddleForm({ ...baseValidForm(), straddleSingleEntryTarget: -5 }).valid, false);
    assert.equal(validateStraddleForm({ ...baseValidForm(), straddleAveragedEntryTarget: "abc" }).valid, false);
  });

  it("allows maxDoublings = 0 as valid", () => {
    const res = validateStraddleForm({ ...baseValidForm(), straddleMaxDoublings: "0" });
    assert.equal(res.valid, true);
  });
});

describe("straddleAveraging.utils — buildStraddlePayloads", () => {
  it("builds exact backend-compatible payload with strict empty risk and no foreign fields", () => {
    const { rules, trade, risk } = buildStraddlePayloads(baseValidForm());
    assert.deepEqual(rules, {
      type: "STRADDLE_AVERAGING",
      underlyingToken: "99926000",
      underlyingExchange: "NSE",
      underlyingExchangeType: 1,
      startTime: "09:20",
      squareOffTime: "15:15",
      entryDropPoints: 20,
      singleEntryTarget: 50,
      averagedEntryTarget: 10,
    });
    assert.deepEqual(trade, {
      instrumentType: "OPTION",
      exchange: "NFO",
      exchangeType: 2,
      expiry: "18JUN2026",
      initialLots: 1,
      quantityMultiplier: 2,
      maxDoublings: 3,
    });
    assert.deepEqual(risk, {});
  });

  it("maps BANKNIFTY to underlying token 99926009", () => {
    const { rules } = buildStraddlePayloads({ ...baseValidForm(), symbol: "BANKNIFTY" });
    assert.equal(rules.underlyingToken, "99926009");
  });
});

describe("straddleAveraging.utils — prefillStraddleFormValues & isStraddleActiveCyclePhase", () => {
  it("preserves maxDoublings = 0 and custom values on edit prefill", () => {
    const prefilled = prefillStraddleFormValues({
      name: "Custom BankNifty Straddle",
      symbol: "BANKNIFTY",
      instrumentType: "OPTION",
      mode: "PAPER",
      strategyType: "STRADDLE_AVERAGING",
      rules: {
        type: "STRADDLE_AVERAGING",
        startTime: "09:20",
        squareOffTime: "15:00",
        entryDropPoints: 25.5,
        singleEntryTarget: 60,
        averagedEntryTarget: 12.5,
      },
      trade: {
        instrumentType: "OPTION",
        exchange: "NFO",
        exchangeType: 2,
        expiry: "25JUN2026",
        initialLots: 2,
        quantityMultiplier: 3,
        maxDoublings: 0,
      },
    });

    assert.equal(prefilled.name, "Custom BankNifty Straddle");
    assert.equal(prefilled.symbol, "BANKNIFTY");
    assert.equal(prefilled.instrumentType, "OPTION");
    assert.equal(prefilled.mode, "PAPER");
    assert.equal(prefilled.strategyType, "STRADDLE_AVERAGING");
    assert.equal(prefilled.tradeExpiry, "25JUN2026");
    assert.equal(prefilled.squareOffTime, "15:00");
    assert.equal(prefilled.straddleEntryDropPoints, "25.5");
    assert.equal(prefilled.straddleSingleEntryTarget, "60");
    assert.equal(prefilled.straddleAveragedEntryTarget, "12.5");
    assert.equal(prefilled.straddleInitialLots, "2");
    assert.equal(prefilled.straddleQuantityMultiplier, "3");
    assert.equal(prefilled.straddleMaxDoublings, "0");
  });

  it("identifies active cycle phases accurately", () => {
    assert.equal(isStraddleActiveCyclePhase("INITIALIZING"), true);
    assert.equal(isStraddleActiveCyclePhase("OBSERVING"), true);
    assert.equal(isStraddleActiveCyclePhase("POSITION_OPEN"), true);
    assert.equal(isStraddleActiveCyclePhase("EXITING"), true);
    assert.equal(isStraddleActiveCyclePhase("IDLE"), false);
    assert.equal(isStraddleActiveCyclePhase("COMPLETED"), false);
    assert.equal(isStraddleActiveCyclePhase("BLOCKED_LATE_START"), false);
    assert.equal(isStraddleActiveCyclePhase(undefined), false);
  });
});
