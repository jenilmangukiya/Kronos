import { createHash } from "node:crypto";
import { config } from "@kronos/config";
import { AppError } from "../../../errors/app-error.js";
import type { ReplayCandle } from "../../market-replay/replay.types.js";

const EXPIRED = "https://api-t1.fyers.in/data/history/fno/expired";
const AUTH = "https://api-t1.fyers.in/api/v3";

type FyersJson = {
  s?: string;
  code?: number;
  message?: string;
  data?: { contracts?: { options?: string[] } };
  columns?: string[];
  candles?: unknown[][];
  access_token?: string;
};

export class FyersHistoricalProvider {
  private readonly inFlight = new Map<string, Promise<ReplayCandle[]>>();
  private readonly contractRequests = new Map<
    string,
    Promise<
      Array<{
        token: string;
        symbol: string;
        strike: number;
        optionType: "CE" | "PE";
        expiry: string;
      }>
    >
  >();

  createLoginUrl(appId: string, state: string) {
    if (!config.fyers.redirectUri)
      throw new AppError(
        "Set FYERS_REDIRECT_URI to the callback URL registered in your FYERS app.",
        500,
        "FYERS_REDIRECT_URI_MISSING",
      );
    const url = new URL(`${AUTH}/generate-authcode`);
    url.searchParams.set("client_id", appId);
    url.searchParams.set("redirect_uri", config.fyers.redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("state", state);
    return url.toString();
  }

  async exchangeAuthCode(appId: string, appSecret: string, code: string) {
    const appIdHash = createHash("sha256")
      .update(`${appId}:${appSecret}`)
      .digest("hex");
    const response = await fetch(`${AUTH}/validate-authcode`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        grant_type: "authorization_code",
        appIdHash,
        code,
      }),
    });
    const body = (await response.json()) as FyersJson;
    if (!response.ok || body.s !== "ok" || !body.access_token)
      throw new AppError(
        body.message || "FYERS token exchange failed. Start FYERS login again.",
        response.status === 401 ? 401 : 502,
        "FYERS_TOKEN_EXCHANGE_FAILED",
      );
    return {
      accessToken: body.access_token,
      tokenExpiresAt: this.nextDailyExpiry(),
    };
  }

  getOptionContracts(params: {
    appId: string;
    accessToken: string;
    expiry: string;
    replayExpiry?: string;
  }) {
    const key = `${params.appId}|${params.expiry}`;
    const pending = this.contractRequests.get(key);
    if (pending) {
      return pending.then((contracts) => contracts.map((contract) => ({ ...contract, expiry: params.replayExpiry ?? contract.expiry })));
    }
    const request = this.fetchOptionContracts(params).finally(() => this.contractRequests.delete(key));
    this.contractRequests.set(key, request);
    return request.then((contracts) => contracts.map((contract) => ({ ...contract, expiry: params.replayExpiry ?? contract.expiry })));
  }

  private async fetchOptionContracts(params: {
    appId: string;
    accessToken: string;
    expiry: string;
    replayExpiry?: string;
  }) {
    const url = new URL(`${EXPIRED}/underlying-symbols`);
    url.searchParams.set("symbol", "NSE:NIFTY50-INDEX");
    url.searchParams.set("expiry_date", params.expiry);
    const body = await this.request(url, params.appId, params.accessToken);
    return (body.data?.contracts?.options ?? []).flatMap((symbol) => {
      const match = symbol.match(/^(NSE:.+?)(\d{5})(CE|PE)$/);
      return match
        ? [
            {
              token: symbol,
              symbol,
              strike: Number(match[2]),
              optionType: match[3] as "CE" | "PE",
              expiry: params.expiry,
            },
          ]
        : [];
    });
  }

  getOptionCandles(params: {
    appId: string;
    accessToken: string;
    symbol: string;
    date: string;
    reserveRequest: () => Promise<void>;
  }) {
    const key = `${params.appId}|${params.symbol}|${params.date}`;
    const pending = this.inFlight.get(key);
    if (pending) return pending;
    const request = this.fetchOptionCandles(params).finally(() =>
      this.inFlight.delete(key),
    );
    this.inFlight.set(key, request);
    return request;
  }

  private async fetchOptionCandles(params: {
    appId: string;
    accessToken: string;
    symbol: string;
    date: string;
    reserveRequest: () => Promise<void>;
  }) {
    await params.reserveRequest();
    const url = new URL(`${EXPIRED}/historical-data`);
    for (const [key, value] of Object.entries({
      symbol: params.symbol,
      resolution: "1",
      date_format: "1",
      range_from: params.date,
      range_to: params.date,
    }))
      url.searchParams.set(key, value);
    const body = await this.request(url, params.appId, params.accessToken);
    if (body.s === "no_data" || !body.candles?.length)
      throw new AppError(
        `FYERS returned no historical candles for ${params.symbol} on ${params.date}.`,
        404,
        "FYERS_HISTORICAL_DATA_UNAVAILABLE",
      );
    const columns = body.columns ?? [
      "timestamp",
      "open",
      "high",
      "low",
      "close",
      "volume",
    ];
    const index = Object.fromEntries(columns.map((column, i) => [column, i]));
    const timestamps = body.candles.map((row) => Number(row[index.timestamp!]));
    const outOfOrder = timestamps.some(
      (time, i) => i > 0 && time < timestamps[i - 1]!,
    );
    if (outOfOrder)
      throw new AppError(
        `FYERS returned unordered candles for ${params.symbol}.`,
        502,
        "FYERS_UNORDERED_CANDLES",
      );
    const candles: ReplayCandle[] = body.candles
      .flatMap((row) => {
        const epoch = Number(row[index.timestamp!]);
        const candleDate = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Kolkata",
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        }).format(new Date(epoch * 1000));
        if (candleDate !== params.date)
          throw new AppError(
            `FYERS returned a candle outside ${params.date} for ${params.symbol}.`,
            502,
            "FYERS_WRONG_CANDLE_DATE",
          );
        const hhmm = new Date(epoch * 1000).toLocaleTimeString("en-GB", {
          timeZone: "Asia/Kolkata",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        });
        if (hhmm < "09:15" || hhmm > "15:29") return [];
        const open = Number(row[index.open!]);
        const high = Number(row[index.high!]);
        const low = Number(row[index.low!]);
        const close = Number(row[index.close!]);
        if (
          ![epoch, open, high, low, close].every(Number.isFinite) ||
          high < Math.max(open, close, low) ||
          low > Math.min(open, close, high)
        )
          throw new AppError(
            `FYERS returned an invalid candle for ${params.symbol}.`,
            502,
            "FYERS_INVALID_CANDLE",
          );
        return [
          {
            time: epoch,
            open,
            high,
            low,
            close,
            ...(index.volume === undefined
              ? {}
              : { volume: Number(row[index.volume]) }),
          },
        ];
      })
      .sort((a, b) => a.time - b.time);
    if (new Set(candles.map((c) => c.time)).size !== candles.length)
      throw new AppError(
        `FYERS returned duplicate candle timestamps for ${params.symbol}.`,
        502,
        "FYERS_DUPLICATE_CANDLES",
      );
    const firstExpected = Date.parse(`${params.date}T09:15:00+05:30`) / 1000;
    const expectedTimes = new Set(
      Array.from({ length: 375 }, (_, i) => firstExpected + i * 60),
    );
    if (
      candles.length !== 375 ||
      candles.some((candle) => !expectedTimes.has(candle.time))
    )
      throw new AppError(
        `FYERS returned ${candles.length}/375 exact trading-session minutes for ${params.symbol}; replay stopped without filling missing data.`,
        502,
        "FYERS_INCOMPLETE_SESSION",
      );
    return candles;
  }

  private async request(
    url: URL,
    appId: string,
    accessToken: string,
  ): Promise<FyersJson> {
    let response: Response;
    try {
      response = await fetch(url, {
        headers: {
          Authorization: `${appId}:${accessToken}`,
          Accept: "application/json",
        },
      });
    } catch {
      throw new AppError(
        "Could not reach FYERS historical data API. Try again later.",
        502,
        "FYERS_NETWORK_ERROR",
      );
    }
    const body = (await response.json()) as FyersJson;
    if (response.status === 401 || [-8, -15, -16, -17].includes(body.code ?? 0))
      throw new AppError(
        "FYERS login expired. Complete FYERS login and 2FA again in Broker Setup.",
        401,
        "FYERS_SESSION_EXPIRED",
      );
    if (
      response.status === 429 ||
      /rate limit|quota|exceeding access rate/i.test(body.message ?? "")
    )
      throw new AppError(
        "FYERS expired intraday request limit or rate limit was reached. Try again after the FYERS daily reset.",
        429,
        "FYERS_DAILY_LIMIT_REACHED",
      );
    if (!response.ok || body.s === "error")
      throw new AppError(
        body.message ||
          `FYERS historical API failed with HTTP ${response.status}.`,
        502,
        "FYERS_PROVIDER_ERROR",
      );
    return body;
  }

  private nextDailyExpiry() {
    const now = new Date();
    const istNow = new Date(
      now.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }),
    );
    const expiryIst = new Date(istNow);
    expiryIst.setHours(6, 30, 0, 0);
    if (istNow >= expiryIst) expiryIst.setDate(expiryIst.getDate() + 1);
    return new Date(expiryIst.getTime() - istNow.getTime() + now.getTime());
  }
}

export const fyersHistoricalProvider = new FyersHistoricalProvider();
