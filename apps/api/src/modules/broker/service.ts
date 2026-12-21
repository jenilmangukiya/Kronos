import type { FastifyInstance } from "fastify";

import { AppError } from "../../errors/app-error.js";
import type { ConnectBrokerInput, CreateBrokerSessionInput } from "./types.js";

import { AngelClient } from "./clients/angel.client.js";
import { KotakClient } from "./clients/kotak.client.js";
import { randomBytes } from "node:crypto";
import { fyersHistoricalProvider } from "./clients/fyers-historical.provider.js";

const fyersLoginStates = new Map<
  string,
  { brokerAccountId: string; userId: string; expiresAt: number }
>();

export class BrokerService {
  constructor(private readonly db: FastifyInstance["db"]) {}

  async connect(userId: string, input: ConnectBrokerInput) {
    if (!["KOTAK", "ANGEL_ONE", "FYERS"].includes(input.broker)) {
      throw new AppError(
        "Broker is not supported",
        400,
        "BROKER_NOT_SUPPORTED",
      );
    }

    const existingBroker = await this.db.brokerAccount.findFirst({
      where: {
        userId,
        broker: input.broker,
        clientId: input.clientId,
      },
    });

    if (existingBroker) {
      throw new AppError(
        "Broker account already connected",
        409,
        "BROKER_ALREADY_CONNECTED",
      );
    }

    const brokerAccount = await this.db.brokerAccount.create({
      data: {
        userId,
        broker: input.broker,
        clientId: input.clientId,
        apiKey: input.apiKey,
      },
      select: {
        id: true,
        broker: true,
        clientId: true,
        createdAt: true,
      },
    });

    return brokerAccount;
  }

  async getMyBrokers(userId: string) {
    return this.db.brokerAccount.findMany({
      where: {
        userId,
      },
      select: {
        id: true,
        broker: true,
        clientId: true,
        tokenExpiresAt: true,
        createdAt: true,
      },
      orderBy: {
        createdAt: "desc",
      },
    });
  }

  async getAccounts(userId: string) {
    const accounts = await this.db.brokerAccount.findMany({
      where: {
        userId,
      },
      select: {
        id: true,
        broker: true,
        clientId: true,
        accessToken: true,
        feedToken: true,
        tokenExpiresAt: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: {
        createdAt: "desc",
      },
    });

    return accounts.map((account) => {
      const hasSession =
        account.broker === "FYERS"
          ? Boolean(account.accessToken)
          : Boolean(account.accessToken && account.feedToken);

      const sessionExpired =
        !account.tokenExpiresAt || account.tokenExpiresAt <= new Date();

      return {
        id: account.id,
        broker: account.broker,
        clientId: account.clientId,
        hasSession,
        sessionExpired,
        tokenExpiresAt: account.tokenExpiresAt,
        createdAt: account.createdAt,
        updatedAt: account.updatedAt,
      };
    });
  }

  async disconnect(userId: string, brokerAccountId: string) {
    const brokerAccount = await this.db.brokerAccount.findFirst({
      where: {
        id: brokerAccountId,
        userId,
      },
    });

    if (!brokerAccount) {
      throw new AppError(
        "Broker account not found",
        404,
        "BROKER_ACCOUNT_NOT_FOUND",
      );
    }

    const runningStrategy = await this.db.strategy.findFirst({
      where: {
        userId,
        brokerAccountId: brokerAccount.id,
        status: "RUNNING",
      },
      select: { id: true, name: true },
    });

    if (runningStrategy) {
      throw new AppError(
        `Stop strategy "${runningStrategy.name}" before disconnecting this broker account`,
        409,
        "BROKER_ACCOUNT_IN_USE",
      );
    }

    await this.db.brokerAccount.delete({
      where: {
        id: brokerAccount.id,
      },
    });

    return {
      success: true,
    };
  }

  async createSession(
    userId: string,
    brokerAccountId: string,
    input: CreateBrokerSessionInput,
  ) {
    const brokerAccount = await this.db.brokerAccount.findFirst({
      where: {
        id: brokerAccountId,
        userId,
      },
    });

    if (!brokerAccount) {
      throw new AppError(
        "Broker account not found",
        404,
        "BROKER_ACCOUNT_NOT_FOUND",
      );
    }

    if (!["KOTAK", "ANGEL_ONE"].includes(brokerAccount.broker)) {
      throw new AppError(
        "Broker is not supported",
        400,
        "BROKER_NOT_SUPPORTED",
      );
    }

    if (!brokerAccount.apiKey) {
      throw new AppError(
        "Broker API access token is missing",
        400,
        "BROKER_API_ACCESS_TOKEN_MISSING",
      );
    }
    let brokerClient;

    if (brokerAccount.broker === "ANGEL_ONE") {
      brokerClient = new AngelClient();
    } else if (brokerAccount.broker === "KOTAK") {
      brokerClient = new KotakClient();
    } else {
      throw new AppError(
        "Broker is not supported",
        400,
        "BROKER_NOT_SUPPORTED",
      );
    }

    if (!brokerAccount.apiKey) {
      throw new AppError(
        "Broker API key is missing",
        400,
        "BROKER_API_KEY_MISSING",
      );
    }

    const session = await brokerClient.createSession({
      clientId: brokerAccount.clientId,
      apiKey: brokerAccount.apiKey,
      input,
    });

    const updatedBrokerAccount = await this.db.brokerAccount.update({
      where: {
        id: brokerAccount.id,
      },
      data: {
        accessToken: session.accessToken,
        refreshToken: session.refreshToken,
        feedToken: session.feedToken,
        sessionSid: session.sessionSid,
        sessionBaseUrl: session.sessionBaseUrl,
        tokenExpiresAt: session.tokenExpiresAt,
      },
      select: {
        id: true,
        broker: true,
        clientId: true,
        tokenExpiresAt: true,
        updatedAt: true,
      },
    });
    return updatedBrokerAccount;
  }

  async startFyersLogin(userId: string, brokerAccountId: string) {
    const account = await this.db.brokerAccount.findFirst({
      where: { id: brokerAccountId, userId, broker: "FYERS" },
    });
    if (!account?.apiKey)
      throw new AppError(
        "FYERS App ID and Secret Key are required. Reconnect the FYERS account.",
        400,
        "FYERS_CREDENTIALS_MISSING",
      );
    const state = randomBytes(24).toString("hex");
    fyersLoginStates.set(state, {
      brokerAccountId,
      userId,
      expiresAt: Date.now() + 5 * 60 * 1000,
    });
    return {
      loginUrl: fyersHistoricalProvider.createLoginUrl(account.clientId, state),
    };
  }

  async completeFyersLogin(params: { state: string; authCode: string }) {
    const pending = fyersLoginStates.get(params.state);
    fyersLoginStates.delete(params.state);
    if (!pending || pending.expiresAt < Date.now())
      throw new AppError(
        "FYERS login expired or state did not match. Start login again.",
        400,
        "FYERS_OAUTH_STATE_INVALID",
      );
    const account = await this.db.brokerAccount.findFirst({
      where: {
        id: pending.brokerAccountId,
        userId: pending.userId,
        broker: "FYERS",
      },
    });
    if (!account?.apiKey)
      throw new AppError(
        "FYERS account was disconnected during login.",
        404,
        "FYERS_ACCOUNT_NOT_FOUND",
      );
    const session = await fyersHistoricalProvider.exchangeAuthCode(
      account.clientId,
      account.apiKey,
      params.authCode,
    );
    await this.db.brokerAccount.update({
      where: { id: account.id },
      data: {
        accessToken: session.accessToken,
        tokenExpiresAt: session.tokenExpiresAt,
        refreshToken: null,
        feedToken: null,
      },
    });
    return "FYERS is connected. You can close this tab and return to Kronos.";
  }

  async getProfile(userId: string, brokerAccountId: string) {
    const brokerAccount = await this.getActiveBrokerAccount(
      userId,
      brokerAccountId,
    );

    if (brokerAccount.broker !== "ANGEL_ONE") {
      throw new AppError(
        "Broker is not supported",
        400,
        "BROKER_NOT_SUPPORTED",
      );
    }

    const angelClient = new AngelClient();

    const response = await angelClient.getProfile({
      apiKey: brokerAccount.apiKey!,
      accessToken: brokerAccount.accessToken!,
    });

    return response.data;
  }

  async getFunds(userId: string, brokerAccountId: string) {
    const brokerAccount = await this.getActiveBrokerAccount(
      userId,
      brokerAccountId,
    );

    if (brokerAccount.broker !== "ANGEL_ONE") {
      throw new AppError(
        "Broker is not supported",
        400,
        "BROKER_NOT_SUPPORTED",
      );
    }

    const angelClient = new AngelClient();

    const response = await angelClient.getFunds({
      apiKey: brokerAccount.apiKey!,
      accessToken: brokerAccount.accessToken!,
    });

    return response.data;
  }

  async getHoldings(userId: string, brokerAccountId: string) {
    const brokerAccount = await this.getActiveBrokerAccount(
      userId,
      brokerAccountId,
    );

    if (brokerAccount.broker !== "ANGEL_ONE") {
      throw new AppError(
        "Broker is not supported",
        400,
        "BROKER_NOT_SUPPORTED",
      );
    }

    const angelClient = new AngelClient();

    const response = await angelClient.getHoldings({
      apiKey: brokerAccount.apiKey!,
      accessToken: brokerAccount.accessToken!,
    });

    return response.data;
  }

  async getPositions(userId: string, brokerAccountId: string) {
    const brokerAccount = await this.getActiveBrokerAccount(
      userId,
      brokerAccountId,
    );

    if (brokerAccount.broker !== "ANGEL_ONE") {
      throw new AppError(
        "Broker is not supported",
        400,
        "BROKER_NOT_SUPPORTED",
      );
    }

    const angelClient = new AngelClient();

    const response = await angelClient.getPositions({
      apiKey: brokerAccount.apiKey!,
      accessToken: brokerAccount.accessToken!,
    });

    return response.data;
  }

  private async getActiveBrokerAccount(
    userId: string,
    brokerAccountId: string,
  ) {
    const brokerAccount = await this.db.brokerAccount.findFirst({
      where: {
        id: brokerAccountId,
        userId,
      },
    });

    if (!brokerAccount) {
      throw new AppError(
        "Broker account not found",
        404,
        "BROKER_ACCOUNT_NOT_FOUND",
      );
    }

    if (!brokerAccount.apiKey || !brokerAccount.accessToken) {
      throw new AppError(
        "Broker session is missing",
        400,
        "BROKER_SESSION_MISSING",
      );
    }

    if (
      !brokerAccount.tokenExpiresAt ||
      brokerAccount.tokenExpiresAt <= new Date()
    ) {
      throw new AppError(
        "Broker session expired",
        401,
        "BROKER_SESSION_EXPIRED",
      );
    }

    return brokerAccount;
  }
}
