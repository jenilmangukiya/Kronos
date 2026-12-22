import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { AppError } from "../../errors/app-error.js";
import { historicalReplayCache } from "../market-replay/historical-fetch.js";
import { fyersHistoricalProvider } from "./providers/fyers-historical.provider.js";

export class DataProviderService {
  constructor(private readonly db: FastifyInstance["db"]) {}
  async list(userId: string) {
    return this.db.dataProviderAccount.findMany({ where: { userId }, select: { id: true, provider: true, clientId: true, accessToken: true, tokenExpiresAt: true, createdAt: true, updatedAt: true }, orderBy: { createdAt: "desc" } }).then(rows => rows.map(({ accessToken, ...row }) => ({ ...row, hasSession: Boolean(accessToken), sessionExpired: !row.tokenExpiresAt || row.tokenExpiresAt <= new Date() })));
  }
  async connect(userId: string, input: { provider: "FYERS"; clientId: string; apiKey: string }) {
    const account = await this.db.dataProviderAccount.upsert({ where: { userId_provider: { userId, provider: input.provider } }, create: { userId, provider: input.provider, clientId: input.clientId, apiKey: input.apiKey }, update: { clientId: input.clientId, apiKey: input.apiKey, accessToken: null, tokenExpiresAt: null }, select: { id: true, provider: true, clientId: true, createdAt: true } });
    historicalReplayCache.clearProvider(account.id);
    return account;
  }
  async disconnect(userId: string, id: string) {
    const account = await this.db.dataProviderAccount.findFirst({ where: { id, userId } });
    if (!account) throw new AppError("Data provider account not found", 404, "DATA_PROVIDER_ACCOUNT_NOT_FOUND");
    await this.db.$transaction(async tx => {
      await tx.dataProviderOAuthState.deleteMany({ where: { dataProviderAccountId: id } });
      await tx.dataProviderAccount.delete({ where: { id } });
    });
    historicalReplayCache.clearProvider(id);
    return { success: true };
  }
  async startLogin(userId: string, id: string) {
    const account = await this.db.dataProviderAccount.findFirst({ where: { id, userId, provider: "FYERS" } });
    if (!account) throw new AppError("FYERS provider account not found", 404, "DATA_PROVIDER_ACCOUNT_NOT_FOUND");
    const state = randomBytes(32).toString("hex");
    await this.db.dataProviderOAuthState.create({ data: { state, userId, dataProviderAccountId: id, expiresAt: new Date(Date.now() + 5 * 60_000) } });
    return { loginUrl: fyersHistoricalProvider.createLoginUrl(account.clientId, state) };
  }
  async completeLogin(params: { state: string; authCode: string }) {
    const now = new Date();
    const claimed = await this.db.$transaction(async tx => {
      const state = await tx.dataProviderOAuthState.findUnique({ where: { state: params.state } });
      if (!state || state.expiresAt <= now) { if (state) await tx.dataProviderOAuthState.deleteMany({ where: { state: params.state } }); return null; }
      const deleted = await tx.dataProviderOAuthState.deleteMany({ where: { state: params.state, userId: state.userId, dataProviderAccountId: state.dataProviderAccountId, expiresAt: { gt: now } } });
      if (deleted.count !== 1) return null;
      const account = await tx.dataProviderAccount.findFirst({ where: { id: state.dataProviderAccountId, userId: state.userId, provider: "FYERS" } });
      return account ? { account } : null;
    });
    if (!claimed) throw new AppError("FYERS login expired or state was already used. Start login again.", 400, "DATA_PROVIDER_OAUTH_STATE_INVALID");
    const session = await fyersHistoricalProvider.exchangeAuthCode(claimed.account.clientId, claimed.account.apiKey, params.authCode);
    await this.db.dataProviderAccount.update({ where: { id: claimed.account.id }, data: { accessToken: session.accessToken, tokenExpiresAt: session.tokenExpiresAt } });
    historicalReplayCache.clearProvider(claimed.account.id);
    return "FYERS is connected. You can close this tab and return to Kronos.";
  }
}
