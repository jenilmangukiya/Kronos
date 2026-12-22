import type { FastifyInstance } from "fastify";
import { getReplaySessionForUser, replaySessions, stopReplaySession } from "./replay.session.js";
import { ReplaySession, StartReplayInput, ReplayCandle, ReplayPosition, ReplayLog } from "./replay.types.js";
import { AppError } from "../../errors/app-error.js";
import { AngelMarketDataProvider } from "../market-data/providers/angel.provider.js";
import { angelInstrumentProvider } from "../market-data/providers/angel-instrument.provider.js";
import { liveTickStore } from "../market-data/live/live-tick.store.js";
import { strategyRegistry } from "../strategies/runner/strategy-registry.js";
import { CreatePaperOrderInput, ExitPaperPositionInput } from "../paper-trading/types.js";
import { getNearestExpiryDate } from "./utils/expiry-utils.js";
import { validateStraddleAveragingConfig } from "../strategies/runner/handlers/straddle-averaging/config.js";
import { getIstTradingDate } from "../strategies/runner/handlers/straddle-averaging/engine.js";
import { runStraddleReplaySession } from "../strategies/runner/handlers/straddle-averaging/replay-runner.js";
import { STRADDLE_AVERAGING_STRATEGY_TYPE } from "../strategies/runner/handlers/straddle-averaging/types.js";
import {
  fetchHistoricalWithRetry,
  historicalReplayCache,
  historicalRequestThrottler,
} from "./historical-fetch.js";
import { fyersHistoricalProvider } from "../data-provider/providers/fyers-historical.provider.js";
import { resolveFyersHistoricalLotSize } from "./fyers-lot-size.js";
import { reserveFyersExpiredRequest } from "./fyers-request-quota.js";
import { assertReplayMarketDataAccount } from "./replay-account.js";

function formatReplayTime(timestamp: number | string | null | undefined): string {
  if (!timestamp) return "";
  const date = new Date(Number(timestamp) * 1000);
  return date.toLocaleTimeString("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function updateSessionStats(session: ReplaySession, pnl: number) {
  session.totalTrades = (session.totalTrades ?? 0) + 1;
  if (pnl > 0) {
    session.winningTrades = (session.winningTrades ?? 0) + 1;
  } else {
    session.losingTrades = (session.losingTrades ?? 0) + 1;
  }
  session.totalPnl = (session.totalPnl ?? 0) + pnl;
  session.maxProfit = Math.max(session.maxProfit ?? 0, pnl);
  session.maxLoss = Math.min(session.maxLoss ?? 0, pnl);
}

function toFyersExpiryDate(expiry: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(expiry)) return expiry;
  const match = expiry.toUpperCase().match(/^(\d{2})([A-Z]{3})(\d{4})$/);
  const months: Record<string, string> = {
    JAN: "01", FEB: "02", MAR: "03", APR: "04", MAY: "05", JUN: "06",
    JUL: "07", AUG: "08", SEP: "09", OCT: "10", NOV: "11", DEC: "12",
  };
  if (!match || !months[match[2]!]) {
    throw new AppError(`Unsupported expiry format: ${expiry}`, 400, "REPLAY_EXPIRY_INVALID");
  }
  return `${match[3]}-${months[match[2]!]}-${match[1]}`;
}

function todayIst() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

export class ReplayPaperService {
  constructor(private readonly session: ReplaySession) {}

  async createOrder(userId: string, input: CreatePaperOrderInput) {
    const session = this.session;
    const price = input.price;
    if (!price || price <= 0) {
      throw new AppError(
        "Valid price not available for paper order",
        400,
        "PAPER_ORDER_PRICE_MISSING",
      );
    }

    // Add log
    const timeStr = formatReplayTime(session.currentTime);
    const prefix = timeStr ? `[${timeStr}] ` : "";
    session.logs.push({
      id: `log_${Math.random().toString(36).substring(2, 11)}`,
      message: `${prefix}[ENTRY] Entered ${input.side} at ₹${price} for ${input.symbol}`,
      meta: {
        symbol: input.symbol,
        side: input.side,
        price,
        quantity: input.quantity,
      },
      createdAt: new Date(),
    });

    const existingPosition = session.positions.find(
      (pos) => pos.token === input.token && pos.status === "OPEN"
    );

    if (!existingPosition) {
      const newPos: ReplayPosition = {
        id: `pos_${Math.random().toString(36).substring(2, 11)}`,
        symbol: input.symbol,
        token: input.token,
        quantity: input.quantity,
        avgPrice: price,
        entryPrice: price,
        currentPrice: price,
        status: "OPEN",
        side: input.side === "BUY" ? "LONG" : "SHORT",
        realizedPnl: 0,
        pnl: 0,
        openedAt: new Date(),
        closedAt: null,
        openedAtMarketTime: session.currentTime ? Number(session.currentTime) : undefined,
      };
      session.positions.push(newPos);
      return newPos;
    }

    if (existingPosition.side === (input.side === "BUY" ? "LONG" : "SHORT")) {
      const totalCost = existingPosition.entryPrice * existingPosition.quantity + price * input.quantity;
      existingPosition.quantity += input.quantity;
      existingPosition.avgPrice = totalCost / existingPosition.quantity;
      existingPosition.entryPrice = existingPosition.avgPrice;
      return existingPosition;
    } else {
      if (existingPosition.quantity === input.quantity) {
        existingPosition.status = "CLOSED";
        existingPosition.closedAt = new Date();
        existingPosition.closedAtMarketTime = session.currentTime ? Number(session.currentTime) : undefined;
        const pnl =
          existingPosition.side === "LONG"
            ? (price - existingPosition.entryPrice) * existingPosition.quantity
            : (existingPosition.entryPrice - price) * existingPosition.quantity;
        existingPosition.realizedPnl = pnl;
        existingPosition.pnl = pnl;
        updateSessionStats(session, pnl);
        return existingPosition;
      } else {
        const pnl =
          existingPosition.side === "LONG"
            ? (price - existingPosition.entryPrice) * input.quantity
            : (existingPosition.entryPrice - price) * input.quantity;
        existingPosition.realizedPnl += pnl;
        existingPosition.pnl += pnl;
        existingPosition.quantity -= input.quantity;
        return existingPosition;
      }
    }
  }

  async exitPosition(userId: string, positionId: string, input: ExitPaperPositionInput) {
    const session = this.session;
    const position = session.positions.find((pos) => pos.id === positionId);

    if (!position) {
      throw new AppError("Position not found", 404, "POSITION_NOT_FOUND");
    }

    if (position.status === "CLOSED") {
      return position;
    }

    const price = input.price;
    if (!price || price <= 0) {
      throw new AppError("Valid price not available for exit", 400, "PAPER_ORDER_PRICE_MISSING");
    }

    position.status = "CLOSED";
    position.closedAt = new Date();
    position.closedAtMarketTime = session.currentTime ? Number(session.currentTime) : undefined;

    const pnl =
      position.side === "LONG"
        ? (price - position.entryPrice) * position.quantity
        : (position.entryPrice - price) * position.quantity;
    position.realizedPnl = pnl;
    position.pnl = pnl;
    position.currentPrice = price;
    updateSessionStats(session, pnl);

    const timeStr = formatReplayTime(session.currentTime);
    const prefix = timeStr ? `[${timeStr}] ` : "";
    session.logs.push({
      id: `log_${Math.random().toString(36).substring(2, 11)}`,
      message: `${prefix}[EXIT] Exited at ₹${price} (PnL: ₹${pnl})`,
      meta: {
        price,
        pnl,
      },
      createdAt: new Date(),
    });

    return position;
  }
}

export class ReplayService {
  constructor(private readonly app: FastifyInstance) {}

  private async getYesterdayHighLow(
    brokerAccountId: string,
    exchange: string,
    symbolToken: string,
    currentDate: Date,
  ): Promise<{ high: number; low: number }> {
    const brokerAccount = await this.app.db.brokerAccount.findUnique({
      where: { id: brokerAccountId },
    });
    if (!brokerAccount || !brokerAccount.apiKey || !brokerAccount.accessToken) {
      throw new AppError("Broker account session is missing", 400, "BROKER_SESSION_ERROR");
    }

    const toDate = new Date(currentDate);
    toDate.setDate(toDate.getDate() - 1);
    const fromDate = new Date(currentDate);
    fromDate.setDate(fromDate.getDate() - 10);

    const getKolkataDateOnly = (date: Date) => {
      const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      const parts = formatter.formatToParts(date);
      const getVal = (type: string) => parts.find((p) => p.type === type)?.value || "";
      return `${getVal("year")}-${getVal("month")}-${getVal("day")}`;
    };

    const fromDateStr = `${getKolkataDateOnly(fromDate)} 09:15`;
    const toDateStr = `${getKolkataDateOnly(toDate)} 15:30`;

    const provider = new AngelMarketDataProvider();
    const response = await provider.getCandles({
      apiKey: brokerAccount.apiKey,
      accessToken: brokerAccount.accessToken,
      query: {
        brokerAccountId,
        exchange,
        symboltoken: symbolToken,
        interval: "ONE_DAY",
        fromDate: fromDateStr,
        toDate: toDateStr,
      },
    });

    if (!response || !response.status || !response.data || response.data.length === 0) {
      throw new AppError("Failed to fetch yesterday's candle data", 502, "CANDLE_FETCH_ERROR");
    }

    const candles = response.data.map((item: any) => {
      let isoString = String(item[0]);
      if (!isoString.includes("+") && !isoString.includes("Z")) {
        const cleanTime = isoString.replace(" ", "T");
        isoString = cleanTime.includes("T") ? `${cleanTime}+05:30` : `${cleanTime}T00:00:00+05:30`;
      }
      return {
        time: new Date(isoString).getTime(),
        high: Number(item[2]),
        low: Number(item[3]),
      };
    }).sort((a: any, b: any) => b.time - a.time);

    return {
      high: candles[0].high,
      low: candles[0].low,
    };
  }
  private getSessionForUser(userId: string, strategyId: string): ReplaySession | null {
    return getReplaySessionForUser(userId, strategyId);
  }

  async startReplay(userId: string, input: StartReplayInput): Promise<ReplaySession> {
    const strategy = await this.app.db.strategy.findFirst({
      where: { id: input.strategyId, userId },
    });
    if (!strategy) {
      throw new AppError("Strategy not found", 404, "STRATEGY_NOT_FOUND");
    }

    const brokerAccount = await this.app.db.brokerAccount.findFirst({
      where: { id: input.brokerAccountId, userId },
    });
    if (!brokerAccount) {
      throw new AppError("Broker account not found", 404, "BROKER_ACCOUNT_NOT_FOUND");
    }
    assertReplayMarketDataAccount(brokerAccount);

    const existingSession = replaySessions.get(input.strategyId);
    if (existingSession) {
      if (existingSession.isRunning) {
        throw new AppError(
          "Active replay session already exists for this strategy",
          400,
          "REPLAY_SESSION_ALREADY_EXISTS",
        );
      }
      // Cleanly replace a previously completed (non-running) session when starting a new replay
      replaySessions.delete(input.strategyId);
    }

    let yesterdayHigh = input.yesterdayHigh ?? 0;
    let yesterdayLow = input.yesterdayLow ?? 0;

    if (strategy.strategyType === "HIGH_LOW_BREAKOUT_REVERSAL") {
      if (!yesterdayHigh || !yesterdayLow) {
        if (!input.date) {
          throw new AppError("Replay date is required to fetch yesterday's High/Low.", 400, "INVALID_INPUT");
        }
        const rules = strategy.rules as any;
        const underlyingToken = rules?.underlyingToken;
        const exchange = rules?.underlyingExchange || "NSE";
        if (!underlyingToken) {
          throw new AppError(
            "Strategy configuration is missing 'underlyingToken'. Cannot fetch yesterday's High/Low.",
            400,
            "INVALID_STRATEGY_CONFIG"
          );
        }
        try {
          const yesterday = await this.getYesterdayHighLow(
            input.brokerAccountId,
            exchange,
            underlyingToken,
            new Date(input.date),
          );
          yesterdayHigh = yesterday.high;
          yesterdayLow = yesterday.low;
        } catch (err: any) {
          this.app.log.error(err, `Failed to fetch yesterday's High/Low in startReplay.`);
          if (err instanceof AppError) {
            throw err;
          }
          throw new AppError(
            `Failed to fetch yesterday's High/Low candle data: ${err?.message || "Unknown error"}`,
            502,
            "CANDLE_FETCH_ERROR"
          );
        }
      }

      if (!yesterdayHigh || !yesterdayLow) {
        throw new AppError(
          "Failed to obtain valid yesterday High and Low values for strategy.",
          502,
          "CANDLE_FETCH_ERROR"
        );
      }
    }

    let resolvedExpiry = input.expiry?.trim();
    if (!resolvedExpiry && input.date && strategy) {
      resolvedExpiry = getNearestExpiryDate(new Date(input.date), strategy.symbol || "NIFTY");
    }

    const session: ReplaySession = {
      id: `rep_${Math.random().toString(36).substring(2, 11)}`,
      userId,
      strategyId: input.strategyId,
      brokerAccountId: input.brokerAccountId,
      isRunning: true,
      speed: input.speed ?? 1,
      currentIndex: 0,
      candles: [],
      logs: [],
      positions: [],
      startedAt: new Date(),
      currentTime: null,
      currentUnderlyingPrice: null,
      currentTradePrice: null,
      totalCandles: 0,
      totalTrades: 0,
      winningTrades: 0,
      losingTrades: 0,
      totalPnl: 0,
      maxProfit: 0,
      maxLoss: 0,
      isPaused: false,
      shouldStep: false,
      yesterdayHigh,
      yesterdayLow,
      expiry: resolvedExpiry,
      replayDate: input.date,
      generation: 0,
      optionCandles: new Map(),
    };

    replaySessions.set(session.strategyId, session);

    // Run replay loop in the background
    void this.runReplayLoop(session).catch((error) => {
      this.app.log.error(error, `[Replay Service] Error in replay loop for strategy ${input.strategyId}`);
    });

    return session;
  }

  async stopReplay(userId: string, strategyId: string): Promise<void> {
    const session = this.getSessionForUser(userId, strategyId);
    if (!session) {
      throw new AppError(
        "No active replay session found for this user",
        404,
        "REPLAY_SESSION_NOT_FOUND",
      );
    }
    stopReplaySession(session);
  }

  async getSession(userId: string, strategyId: string): Promise<any | null> {
    const session = this.getSessionForUser(userId, strategyId);
    if (!session) return null;

    const totalTrades = session.totalTrades ?? 0;
    const winningTrades = session.winningTrades ?? 0;
    const winRate = totalTrades > 0 ? (winningTrades / totalTrades) * 100 : 0;
    const avgPnl = totalTrades > 0 ? (session.totalPnl ?? 0) / totalTrades : 0;

    return {
      ...session,
      winRate,
      avgPnl,
    };
  }

  async pauseReplay(userId: string, strategyId: string): Promise<void> {
    const session = this.getSessionForUser(userId, strategyId);
    if (!session) {
      throw new AppError("No active replay session found for this user", 404, "REPLAY_SESSION_NOT_FOUND");
    }
    session.isPaused = true;
  }

  async resumeReplay(userId: string, strategyId: string): Promise<void> {
    const session = this.getSessionForUser(userId, strategyId);
    if (!session) {
      throw new AppError("No active replay session found for this user", 404, "REPLAY_SESSION_NOT_FOUND");
    }
    session.isPaused = false;
  }

  async stepReplay(userId: string, strategyId: string): Promise<void> {
    const session = this.getSessionForUser(userId, strategyId);
    if (!session) {
      throw new AppError("No active replay session found for this user", 404, "REPLAY_SESSION_NOT_FOUND");
    }
    if (!session.isPaused) {
      throw new AppError("Replay must be paused to step", 400, "REPLAY_NOT_PAUSED");
    }
    session.shouldStep = true;
  }
  async runReplayLoop(session: ReplaySession): Promise<void> {
    const strategy = await this.app.db.strategy.findUnique({
      where: { id: session.strategyId },
    });

    if (!strategy) {
      this.app.log.error(`[Replay Service] Strategy not found: ${session.strategyId}`);
      session.isRunning = false;
      return;
    }

    // Reset strategy state for a fresh replay session
    strategy.state = {};
    const virtualBrokerId = `replay_${strategy.id}`;
    strategy.brokerAccountId = virtualBrokerId;

    const rules = strategy.rules as any;
    const trade = strategy.trade as any;
    const underlyingToken = rules?.underlyingToken || trade?.token;

    if (!underlyingToken) {
      this.app.log.error(`[Replay Service] Could not determine underlying token for strategy ${session.strategyId}`);
      session.isRunning = false;
      return;
    }

    this.app.log.info(
      `[Replay Service] Starting replay loop for session ${session.id}, strategy ${strategy.name}, token ${underlyingToken}`
    );

    // Wait for candles to be populated if they are not loaded yet
    while (session.isRunning && session.candles.length === 0) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // Dedicated deterministic replay path for STRADDLE_AVERAGING:
    // Uses 09:20 open + completed 1-minute candle closes, zero synthetic OHLC
    // ticks, zero PostgreSQL writes, and zero live coordinator interaction.
    if (
      session.isRunning &&
      session.candles.length > 0 &&
      strategy.strategyType === STRADDLE_AVERAGING_STRATEGY_TYPE
    ) {
      const selectedExpiry =
        session.expiry?.trim() || (trade?.expiry as string) || "";
      const replayDate =
        session.replayDate ||
        getIstTradingDate(Number(session.candles[0]!.time) * 1000);

      const config = validateStraddleAveragingConfig({
        name: strategy.name,
        symbol: strategy.symbol,
        instrumentType: strategy.instrumentType,
        rules: strategy.rules,
        trade: {
          ...(strategy.trade as Record<string, unknown>),
          expiry: selectedExpiry,
        },
        risk: strategy.risk ?? {},
      });

      const angelOptionIdentity = new Map<string, { strike: number; optionType: "CE" | "PE" }>();

      await runStraddleReplaySession({
        session,
        config,
        replayDate,
        selectedExpiry,
        underlyingCandles: session.candles,
        getOptionContracts: async (params) => {
          const rows = await angelInstrumentProvider.getOptionContracts(params);
          if (rows.length) return rows.map((r) => {
            const optionType = r.optionType as "CE" | "PE";
            angelOptionIdentity.set(r.token, { strike: r.strike, optionType });
            return { ...r, optionType };
          });
          const fyersAccount = await this.getFyersProviderAccount(session);
          const expiryDate = toFyersExpiryDate(params.expiry);
          const lotRule = resolveFyersHistoricalLotSize(params.symbol, expiryDate);
          const contracts = await fyersHistoricalProvider.getOptionContracts({
            accountId: fyersAccount.id, userId: session.userId,
            appId: fyersAccount.clientId,
            accessToken: fyersAccount.accessToken!,
            expiry: expiryDate,
            replayExpiry: params.expiry,
          });
          if (!contracts.length) {
            throw new AppError(`FYERS returned no expired option contracts for ${params.symbol} expiry ${expiryDate}.`, 404, "FYERS_CONTRACTS_UNAVAILABLE");
          }
          return contracts.map((contract) => ({ ...contract, lotSize: lotRule.lotSize }));
        },
        fetchOptionCandles: async (params) => {
          try {
            const angelCandles = await this.fetchOptionCandles(session, params.token, params.exchange, params.date, {
              throwOnError: true,
              expectedGeneration: session.generation,
              contractIdentity: `${selectedExpiry}:${params.token}`,
            });
            if (angelCandles.length) return angelCandles;
          } catch (angelError) {
            const identity = angelOptionIdentity.get(params.token);
            if (!identity) throw angelError;
            const fyersCandles = await this.fetchFyersExpiredCandles(session, selectedExpiry, identity.strike, identity.optionType, params.date);
            if (fyersCandles.length) {
              this.app.log.info(`[Replay] FYERS supplied missing expired candles for ${identity.strike}${identity.optionType} after Angel One history was unavailable.`);
              return fyersCandles;
            }
            throw angelError;
          }
          return [];
        },
      });
      return;
    }

    // Preload option candles
    if (session.isRunning && session.candles.length > 0) {
      try {
        const firstCandle = session.candles[0];
        if (firstCandle) {
          const replayDate = new Date(Number(firstCandle.time) * 1000)
            .toISOString().slice(0, 10);
          this.app.log.info(
            `[Replay Service] Preloading option contracts for symbol ${strategy.symbol}, expiry ${trade.expiry}, date ${replayDate}`
          );

          const contracts = await angelInstrumentProvider.getOptionContracts({
            symbol: strategy.symbol,
            expiry: trade.expiry,
          });

          const strikes = [...new Set(contracts.map((c: any) => c.strike))].sort((a, b) => a - b);
          const strikesToLoad: number[] = [];
          if (strikes.length > 0) {
            // Find min/max price of the underlying for the full day
            let minPrice = Infinity;
            let maxPrice = -Infinity;
            for (const c of session.candles) {
              if (c.low < minPrice) minPrice = c.low;
              if (c.high > maxPrice) maxPrice = c.high;
            }

            // Find strikes within the full day range [minPrice, maxPrice]
            // and add a buffer of 5 strikes on either side
            const firstStrike = strikes[0];
            const minStrikeNear = strikes.reduce((nearest, strike) => {
              return Math.abs(strike - minPrice) < Math.abs(nearest - minPrice) ? strike : nearest;
            }, firstStrike);
            const maxStrikeNear = strikes.reduce((nearest, strike) => {
              return Math.abs(strike - maxPrice) < Math.abs(nearest - maxPrice) ? strike : nearest;
            }, firstStrike);

            const minIndex = strikes.indexOf(minStrikeNear);
            const maxIndex = strikes.indexOf(maxStrikeNear);

            const startIndex = Math.max(0, minIndex - 5);
            const endIndex = Math.min(strikes.length - 1, maxIndex + 5);

            for (let i = startIndex; i <= endIndex; i++) {
              strikesToLoad.push(strikes[i]);
            }
          }

          const relevantContracts = contracts.filter(
            (c: any) => strikesToLoad.includes(c.strike)
          );

          this.app.log.info(
            `[Replay Service] Preloading option candles for ${relevantContracts.length} contracts (Strikes to load: ${strikesToLoad.join(", ")})`
          );

          // Fetch sequentially with rate-limit throttling (350ms delay between requests)
          for (const c of relevantContracts) {
            if (!session.isRunning) break;
            try {
              await this.fetchOptionCandles(session, c.token, "NFO", replayDate);
              await new Promise((resolve) => setTimeout(resolve, 350));
            } catch (err: any) {
              this.app.log.warn(`[Replay Service] Failed to preload option candles for token ${c.token}: ${err.message}`);
            }
          }
          this.app.log.info(`[Replay Service] Preloading option candles completed`);
        }
      } catch (err: any) {
        this.app.log.error(err, `[Replay Service] Option preloading failed: ${err.message}`);
      }
    }

    while (session.isRunning && session.currentIndex < session.candles.length) {
      const candle = session.candles[session.currentIndex];
      if (!candle) {
        break;
      }
      const prices = [candle.open, candle.high, candle.low, candle.close];

      for (const price of prices) {
        if (!session.isRunning) {
          break;
        }

        // Wait if paused and not stepping
        while (session.isRunning && session.isPaused && !session.shouldStep) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }

        if (session.shouldStep) {
          session.shouldStep = false;
        }

        const virtualBrokerId = `replay_${strategy.id}`;

        // Push tick to liveTickStore
        liveTickStore.setTick(virtualBrokerId, {
          token: underlyingToken,
          sequenceNumber: "",
          exchangeTimestamp: candle.time * 1000,
          ltp: price,
        });

        // Update session live details
        session.currentTime = candle.time;
        session.currentUnderlyingPrice = price;
        session.totalCandles = session.candles.length;

        // Update positions current price and PnL
        let openPositionLtp: number | null = null;
        for (const pos of session.positions) {
          if (pos.status === "OPEN") {
            let currentPrice = price;
            if (pos.token !== underlyingToken) {
              const optPrice = getOptionPriceAtTime(session, pos.token, Number(session.currentTime));
              if (optPrice !== null) {
                currentPrice = optPrice;
              } else {
                currentPrice = pos.currentPrice || pos.entryPrice;
              }
            }
            pos.currentPrice = currentPrice;
            pos.pnl =
              pos.side === "LONG"
                ? (currentPrice - pos.entryPrice) * pos.quantity
                : (pos.entryPrice - currentPrice) * pos.quantity;
            openPositionLtp = currentPrice;
          }
        }

        session.currentTradePrice = openPositionLtp ?? liveTickStore.getTick(virtualBrokerId, trade.token)?.ltp ?? price;

        // Evaluate Strategy
        const handler = strategyRegistry.get(strategy.strategyType);
        if (handler) {
          if (strategy.strategyType === "HIGH_LOW_BREAKOUT_REVERSAL") {
            if (handler.execute) {
              try {
                await handler.execute({
                  app: this.app,
                  strategy,
                  isReplay: true,
                });
              } catch (error: any) {
                this.app.log.error(error, `[Replay Loop] Error executing strategy ${strategy.id}: ${error.message}`);
              }
            }
            const delayMs = 1000 / session.speed;
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            continue;
          }

          const openPosition = session.positions.find((p) => p.status === "OPEN");

          if (openPosition) {
            // Evaluate exit
            const risk = strategy.risk as any;
            const stopLossPercent = risk?.stopLossPercent;
            const targetPercent = risk?.targetPercent;

            if (stopLossPercent || targetPercent) {
              const ltp = price;
              const avgPrice = openPosition.entryPrice;
              let shouldExit = false;
              let exitReason = "";

              if (openPosition.side === "LONG") {
                if (stopLossPercent && ltp <= avgPrice * (1 - stopLossPercent / 100)) {
                  shouldExit = true;
                  exitReason = `Stop Loss hit at ${ltp}`;
                } else if (targetPercent && ltp >= avgPrice * (1 + targetPercent / 100)) {
                  shouldExit = true;
                  exitReason = `Target hit at ${ltp}`;
                }
              } else { // SHORT
                if (stopLossPercent && ltp >= avgPrice * (1 + stopLossPercent / 100)) {
                  shouldExit = true;
                  exitReason = `Stop Loss hit at ${ltp}`;
                } else if (targetPercent && ltp <= avgPrice * (1 - targetPercent / 100)) {
                  shouldExit = true;
                  exitReason = `Target hit at ${ltp}`;
                }
              }

              if (shouldExit) {
                const timeStr = formatReplayTime(session.currentTime);
                const prefix = timeStr ? `[${timeStr}] ` : "";

                session.logs.push({
                  id: `log_${Math.random().toString(36).substring(2, 11)}`,
                  message: `${prefix}[EXIT] ${exitReason}`,
                  meta: { ltp, avgPrice },
                  createdAt: new Date(),
                });

                const paperService = new ReplayPaperService(session);
                await paperService.exitPosition(session.userId, openPosition.id, { price: ltp });
              }
            }
          } else {
            // Evaluate entry
            const decision = await handler.evaluateEntry({
              app: this.app,
              strategy,
              isReplay: true,
            });

            if (decision.shouldExecute) {
              const timeStr = formatReplayTime(session.currentTime);
              const prefix = timeStr ? `[${timeStr}] ` : "";

              session.logs.push({
                id: `log_${Math.random().toString(36).substring(2, 11)}`,
                message: `${prefix}[ENTRY] Entry Signal: ${decision.reason}`,
                meta: decision.meta,
                createdAt: new Date(),
              });

              const paperService = new ReplayPaperService(session);
              await paperService.createOrder(session.userId, {
                strategyId: strategy.id,
                brokerAccountId: virtualBrokerId,
                instrumentType: trade.instrumentType as any,
                token: trade.token,
                symbol: trade.symbol,
                exchangeType: trade.exchangeType,
                exchange: trade.exchange,
                side: trade.side,
                quantity: trade.quantity,
                price,
              });
            }
          }
        }

        // Delay based on speed: speed = 1 -> 1000ms, speed = 5 -> 200ms, etc.
        const delayMs = 1000 / session.speed;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      if (!session.isRunning) {
        break;
      }

      session.currentIndex++;
    }

    this.app.log.info(
      `[Replay Service] Replay loop completed or stopped for session ${session.id}. currentIndex: ${session.currentIndex}`
    );
  }


  async fetchHistoricalCandles(
    userId: string,
    input: { strategyId: string; symbol: string; interval: "1m" | "5m"; date: string }
  ): Promise<ReplayCandle[]> {
    const session = this.getSessionForUser(userId, input.strategyId);
    if (!session) {
      throw new AppError(
        "No active replay session found for this user",
        400,
        "REPLAY_SESSION_NOT_FOUND",
      );
    }

    const brokerAccount = await this.app.db.brokerAccount.findFirst({
      where: { id: session.brokerAccountId, userId },
    });

    if (!brokerAccount) {
      throw new AppError("Broker account not found", 404, "BROKER_ACCOUNT_NOT_FOUND");
    }

    assertReplayMarketDataAccount(brokerAccount);

    const indexInstrument = angelInstrumentProvider.getIndexInstrument(input.symbol);

    let exchange: string;
    let symboltoken: string;

    if (indexInstrument) {
      exchange = indexInstrument.exchange;
      symboltoken = indexInstrument.symboltoken;
    } else {
      const results = await angelInstrumentProvider.search({ query: input.symbol });
      const exactMatch = results.find(
        (inst) =>
          inst.symbol.toUpperCase() === input.symbol.toUpperCase() ||
          inst.name.toUpperCase() === input.symbol.toUpperCase()
      );

      const matched = exactMatch || results[0];
      if (!matched) {
        throw new AppError(`Symbol "${input.symbol}" not found`, 404, "SYMBOL_NOT_FOUND");
      }
      exchange = matched.exch_seg;
      symboltoken = matched.token;
    }

    const intervalMap: Record<string, "ONE_MINUTE" | "FIVE_MINUTE"> = {
      "1m": "ONE_MINUTE",
      "5m": "FIVE_MINUTE",
    };
    const mappedInterval = intervalMap[input.interval] || "ONE_MINUTE";

    // Format dates to YYYY-MM-DD HH:mm
    const baseDate = input.date; // expects e.g., YYYY-MM-DD
    const fromDate = `${baseDate} 09:15`;
    const toDate = `${baseDate} 15:30`;

    const cacheKey = {
      brokerAccountId: session.brokerAccountId,
      exchange,
      token: symboltoken,
      interval: mappedInterval,
      fromDate,
      toDate,
      contractIdentity: `INDEX:${input.symbol.toUpperCase()}`,
    };

    const cached = historicalReplayCache.get(cacheKey);
    if (cached) {
      session.candles = cached;
      return cached;
    }

    const expectedGen = session.generation;
    const provider = new AngelMarketDataProvider();
    const response = await fetchHistoricalWithRetry(
      () =>
        provider.getCandles({
          apiKey: brokerAccount.apiKey!,
          accessToken: brokerAccount.accessToken!,
          query: {
            brokerAccountId: session.brokerAccountId,
            exchange,
            symboltoken,
            interval: mappedInterval as any,
            fromDate,
            toDate,
          },
        }),
      {
        throttler: historicalRequestThrottler,
        brokerAccountId: session.brokerAccountId,
        isCancelled: () =>
          !session.isRunning || session.generation !== expectedGen,
      },
    );

    if (!response || !response.status) {
      throw new AppError(
        response?.message || "Failed to fetch historical candles from provider",
        502,
        "PROVIDER_CANDLES_FAILED",
      );
    }

    const rawCandles = response.data || [];
    const normalizedCandles: ReplayCandle[] = rawCandles.map((item: any) => {
      let isoString = String(item[0]);
      if (!isoString.includes("+") && !isoString.includes("Z")) {
        const cleanTime = isoString.replace(" ", "T");
        if (cleanTime.includes("T") && cleanTime.split("T")[1]?.length === 5) {
          isoString = `${cleanTime}:00+05:30`;
        } else if (cleanTime.includes("T")) {
          isoString = `${cleanTime}+05:30`;
        } else {
          isoString = `${cleanTime}T00:00:00+05:30`;
        }
      }
      const time = Math.floor(new Date(isoString).getTime() / 1000);

      return {
        time,
        open: Number(item[1]),
        high: Number(item[2]),
        low: Number(item[3]),
        close: Number(item[4]),
      };
    }).sort((a: any, b: any) => a.time - b.time);

    if (normalizedCandles.length > 0) {
      historicalReplayCache.set(cacheKey, normalizedCandles);
    }

    session.candles = normalizedCandles;

    return normalizedCandles;
  }

  /**
   * Fetch historical 1-minute candles for an option contract and cache them
   * in both the session's optionCandles map and the scoped HistoricalReplayCache.
   */
  async fetchOptionCandles(
    session: ReplaySession,
    optionToken: string,
    exchange: string,
    date: string,
    options?: {
      throwOnError?: boolean;
      expectedGeneration?: number;
      contractIdentity?: string;
    },
  ): Promise<ReplayCandle[]> {
    // Return session-cached if already fetched
    if (session.optionCandles?.has(optionToken)) {
      return session.optionCandles.get(optionToken)!;
    }

    const fromDate = `${date} 09:15`;
    const toDate = `${date} 15:30`;
    const isFyersToken = optionToken.startsWith("NSE:");
    const fyersAccount = isFyersToken ? await this.getFyersProviderAccount(session) : null;
    const cacheKey = {
      brokerAccountId: session.brokerAccountId,
      source: isFyersToken ? "FYERS" : "ANGEL_ONE",
      sourceAccountId: fyersAccount?.id ?? session.brokerAccountId,
      userId: session.userId,
      exchange,
      token: optionToken,
      interval: "ONE_MINUTE",
      fromDate,
      toDate,
      contractIdentity: options?.contractIdentity ?? `OPT:${optionToken}`,
    };

    const crossSessionCached = historicalReplayCache.get(cacheKey);
    if (crossSessionCached) {
      if (!session.optionCandles) {
        session.optionCandles = new Map();
      }
      session.optionCandles.set(optionToken, crossSessionCached);
      return crossSessionCached;
    }

    if (isFyersToken && fyersAccount) {
      const fyersCandles = await fyersHistoricalProvider.getOptionCandles({
        accountId: fyersAccount.id, userId: session.userId,
        appId: fyersAccount.clientId,
        accessToken: fyersAccount.accessToken!,
        symbol: optionToken,
        date,
        reserveRequest: () => reserveFyersExpiredRequest(this.app.db, fyersAccount.id, todayIst()),
      });
      if (!session.optionCandles) session.optionCandles = new Map();
      session.optionCandles.set(optionToken, fyersCandles);
      historicalReplayCache.set(cacheKey, fyersCandles);
      return fyersCandles;
    }

    const brokerAccount = await this.app.db.brokerAccount.findUnique({
      where: { id: session.brokerAccountId },
    });

    if (!brokerAccount || !brokerAccount.apiKey || !brokerAccount.accessToken) {
      if (options?.throwOnError) {
        throw new AppError(
          "Broker session is missing for historical option candles",
          401,
          "BROKER_SESSION_MISSING",
        );
      }
      this.app.log.warn(`[Replay] Cannot fetch option candles: broker session missing`);
      return [];
    }

    try {
      const provider = new AngelMarketDataProvider();
      const response = await fetchHistoricalWithRetry(
        () =>
          provider.getCandles({
            apiKey: brokerAccount.apiKey!,
            accessToken: brokerAccount.accessToken!,
            query: {
              brokerAccountId: session.brokerAccountId,
              exchange,
              symboltoken: optionToken,
              interval: "ONE_MINUTE" as any,
              fromDate,
              toDate,
            },
          }),
        {
          throttler: historicalRequestThrottler,
          brokerAccountId: session.brokerAccountId,
          isCancelled: () =>
            !session.isRunning ||
            (options?.expectedGeneration !== undefined &&
              session.generation !== options.expectedGeneration),
        },
      );

      if (!response || !response.status) {
        const msg = response?.message || `Provider returned unsuccessful status for option token ${optionToken}`;
        if (options?.throwOnError) {
          throw new AppError(msg, 502, "PROVIDER_OPTION_CANDLES_FAILED");
        }
        this.app.log.warn(`[Replay] ${msg}`);
        return [];
      }

      // Successful response with empty data -> genuinely no historical candles (distinct from error)
      if (!Array.isArray(response.data) || response.data.length === 0) {
        this.app.log.warn(`[Replay] Provider returned 0 historical candles for token ${optionToken} on ${date}`);
        if (options?.throwOnError) {
          throw new AppError(`Angel One returned no historical option candles for token ${optionToken} on ${date}.`, 404, "ANGEL_OPTION_CANDLES_UNAVAILABLE");
        }
        return [];
      }

      const candles: ReplayCandle[] = response.data.map((item: any) => {
        let isoString = String(item[0]);
        if (!isoString.includes("+") && !isoString.includes("Z")) {
          const cleanTime = isoString.replace(" ", "T");
          if (cleanTime.includes("T") && cleanTime.split("T")[1]?.length === 5) {
            isoString = `${cleanTime}:00+05:30`;
          } else if (cleanTime.includes("T")) {
            isoString = `${cleanTime}+05:30`;
          } else {
            isoString = `${cleanTime}T00:00:00+05:30`;
          }
        }
        return {
          time: Math.floor(new Date(isoString).getTime() / 1000),
          open: Number(item[1]),
          high: Number(item[2]),
          low: Number(item[3]),
          close: Number(item[4]),
        };
      }).sort((a: any, b: any) => a.time - b.time);

      if (!session.optionCandles) {
        session.optionCandles = new Map();
      }
      session.optionCandles.set(optionToken, candles);
      historicalReplayCache.set(cacheKey, candles);

      this.app.log.info(
        `[Replay] Fetched ${candles.length} option candles for token ${optionToken} on ${date}`
      );

      return candles;
    } catch (err) {
      if (options?.throwOnError) {
        throw err;
      }
      this.app.log.warn(err, `[Replay] Failed to fetch option candles for token ${optionToken}`);
      return [];
    }
  }

  private async fetchFyersExpiredCandles(session: ReplaySession, expiry: string, strike: number, optionType: "CE" | "PE", date: string) {
    const account = await this.getFyersProviderAccount(session);
    const expiryDate = toFyersExpiryDate(expiry);
    const contracts = await fyersHistoricalProvider.getOptionContracts({ accountId: account.id, userId: session.userId, appId: account.clientId, accessToken: account.accessToken!, expiry: expiryDate });
    const exactContract = contracts.find((contract) => contract.strike === strike && contract.optionType === optionType);
    if (!exactContract) {
      throw new AppError(`FYERS did not return the exact ${strike}${optionType} contract for expiry ${expiryDate}; no substitute was selected.`, 404, "FYERS_CONTRACTS_UNAVAILABLE");
    }
    return fyersHistoricalProvider.getOptionCandles({
      accountId: account.id, userId: session.userId,
      appId: account.clientId,
      accessToken: account.accessToken!,
      symbol: exactContract.symbol,
      date,
      reserveRequest: () => reserveFyersExpiredRequest(this.app.db, account.id, todayIst()),
    });
  }

  private async getFyersProviderAccount(session: ReplaySession) {
    const account = session.fyersProviderAccountId
      ? await this.app.db.dataProviderAccount.findFirst({ where: { id: session.fyersProviderAccountId, userId: session.userId, provider: "FYERS" } })
      : await this.app.db.dataProviderAccount.findUnique({ where: { userId_provider: { userId: session.userId, provider: "FYERS" } } });
    if (!account) throw new AppError("FYERS data provider is not connected. Connect FYERS in Data Providers to load this expired replay data.", 401, "FYERS_PROVIDER_REQUIRED");
    session.fyersProviderAccountId = account.id;
    if (!account.accessToken || !account.tokenExpiresAt || account.tokenExpiresAt <= new Date()) throw new AppError("FYERS data provider session is missing or expired. Complete FYERS login in Data Providers.", 401, "FYERS_PROVIDER_SESSION_EXPIRED");
    return account;
  }
}

/**
 * Look up the option price at a given timestamp from cached option candles.
 * Returns the close price of the candle whose time is nearest to the timestamp
 * and within 60 seconds (either lookback or lookforward).
 * Returns null if no data is available.
 */
export function getOptionPriceAtTime(
  session: ReplaySession,
  optionToken: string,
  timestampSec: number,
): number | null {
  const candles = session.optionCandles?.get(optionToken);
  if (!candles || candles.length === 0) return null;

  let best: ReplayCandle | null = null;
  let minDiff = 61; // only match within 60 seconds

  for (const c of candles) {
    const diff = Math.abs(c.time - timestampSec);
    if (diff < minDiff) {
      minDiff = diff;
      best = c;
    }
  }

  return best ? best.close : null;
}

