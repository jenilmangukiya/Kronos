import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { AppError } from "../../errors/app-error.js";
import { DataProviderService } from "./service.js";
import { connectProviderBody, providerIdParam } from "./schemas.js";
import { anyResponseSchema } from "../market-data/schemas.js";

export async function dataProviderRoutes(app: FastifyInstance) {
  const service = new DataProviderService(app.db); const typed = app.withTypeProvider<any>();
  typed.get("/data-provider/accounts", { preHandler: [app.authenticate] }, async request => service.list(request.user!.id));
  typed.post("/data-provider/connect", { preHandler: [app.authenticate], schema: { body: connectProviderBody } }, async request => service.connect(request.user!.id, request.body as any));
  typed.delete("/data-provider/:id", { preHandler: [app.authenticate], schema: { params: providerIdParam } }, async request => service.disconnect(request.user!.id, (request.params as any).id));
  typed.post("/data-provider/:id/fyers-login", { preHandler: [app.authenticate], schema: { params: providerIdParam, response: { 200: anyResponseSchema } } }, async request => service.startLogin(request.user!.id, (request.params as any).id));
  const callback = async (request: any, reply: any) => {
    reply.type("text/html; charset=utf-8");
    if (request.query.error || !request.query.auth_code) return reply.code(400).send("<!doctype html><title>FYERS login failed</title><p>FYERS login failed. Close this tab and start login again from Kronos.</p><script>window.close()</script>");
    await service.completeLogin({ state: request.query.state, authCode: request.query.auth_code });
    return reply.send("<!doctype html><title>FYERS connected</title><p>FYERS is connected. Return to Kronos.</p><script>window.close()</script>");
  };
  const callbackSchema = { querystring: z.object({ state: z.string().min(1), auth_code: z.string().min(1).optional(), error: z.string().optional(), error_msg: z.string().optional() }), response: { 200: z.string(), 400: z.string() } };
  typed.get("/data-provider/fyers/callback", { schema: callbackSchema }, callback);
  // Keep existing FYERS_REDIRECT_URI valid during rollout.
  typed.get("/broker/fyers/callback", { schema: callbackSchema }, callback);
}
