import type { FastifyInstance } from "fastify";
import { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { AppError } from "../../errors/app-error.js";

import { BrokerController } from "./controller.js";
import { BrokerService } from "./service.js";
import {
  connectBrokerBodySchema,
  connectBrokerResponseSchema,
  getMyBrokersResponseSchema,
  brokerIdParamSchema,
  disconnectResponseSchema,
  createBrokerSessionBodySchema,
  createBrokerSessionResponseSchema,
  getProfileResponseSchema,
  getFundsResponseSchema,
  getHoldingsResponseSchema,
  getPositionsResponseSchema,
} from "./schemas.js";
import { anyResponseSchema } from "../market-data/schemas.js";

export async function brokerRoutes(app: FastifyInstance) {
  const brokerService = new BrokerService(app.db);
  const brokerController = new BrokerController(brokerService);
  const typedApp = app.withTypeProvider<ZodTypeProvider>();

  typedApp.post(
    "/broker/connect",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["Broker"],
        summary: "Connect a broker account",
        security: [{ bearerAuth: [] }],
        body: connectBrokerBodySchema,
        response: {
          200: connectBrokerResponseSchema,
        },
      },
    },
    async (request) => {
      return brokerController.connect(request.user?.id, request.body);
    },
  );

  typedApp.get(
    "/broker",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["Broker"],
        summary: "Get connected broker accounts",
        security: [{ bearerAuth: [] }],
        response: {
          200: getMyBrokersResponseSchema,
        },
      },
    },
    async (request) => {
      return brokerController.getMyBrokers(request.user?.id);
    },
  );

  typedApp.get(
    "/broker/accounts",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["Broker"],
        summary: "Get connected broker accounts",
        security: [{ bearerAuth: [] }],
        response: {
          200: anyResponseSchema,
        },
      },
    },
    async (request) => {
      return brokerController.getAccounts(request.user?.id);
    },
  );

  typedApp.delete(
    "/broker/:id",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["Broker"],
        summary: "Disconnect a broker account",
        security: [{ bearerAuth: [] }],
        params: brokerIdParamSchema,
        response: {
          200: disconnectResponseSchema,
        },
      },
    },
    async (request) => {
      return brokerController.disconnect(request.user?.id, request.params.id);
    },
  );

  typedApp.post(
    "/broker/:id/session",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["Broker"],
        summary: "Create a session for a broker account",
        security: [{ bearerAuth: [] }],
        params: brokerIdParamSchema,
        body: createBrokerSessionBodySchema,
        response: {
          200: createBrokerSessionResponseSchema,
        },
      },
    },
    async (request) => {
      return brokerController.createSession(
        request.user?.id,
        request.params.id,
        request.body,
      );
    },
  );

  typedApp.post(
    "/broker/:id/fyers-login",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["Broker"],
        summary: "Start FYERS individual-account OAuth login",
        security: [{ bearerAuth: [] }],
        params: brokerIdParamSchema,
        response: { 200: anyResponseSchema },
      },
    },
    async (request) => {
      if (!request.user?.id)
        throw new AppError("Unauthorized", 401, "UNAUTHORIZED");
      return brokerService.startFyersLogin(request.user.id, request.params.id);
    },
  );

  typedApp.get(
    "/broker/fyers/callback",
    {
      schema: {
        tags: ["Broker"],
        summary: "Complete FYERS OAuth callback",
        querystring: z.object({
          state: z.string().min(1),
          auth_code: z.string().min(1).optional(),
          error: z.string().optional(),
          error_msg: z.string().optional(),
        }),
        response: { 200: z.string(), 400: z.string() },
      },
    },
    async (request, reply) => {
      reply.type("text/html; charset=utf-8");
      if (request.query.error)
        return reply
          .code(400)
          .send(
            "<!doctype html><title>FYERS login failed</title><p>FYERS login failed. Close this tab and start login again from Kronos.</p><script>window.close()</script>",
          );
      if (!request.query.auth_code)
        return reply
          .code(400)
          .send(
            "<!doctype html><title>FYERS login failed</title><p>FYERS did not return an authorization code. Close this tab and start login again from Kronos.</p><script>window.close()</script>",
          );
      await brokerService.completeFyersLogin({
        state: request.query.state,
        authCode: request.query.auth_code,
      });
      return reply.send(
        "<!doctype html><title>FYERS connected</title><p>FYERS is connected. Return to Kronos.</p><script>window.close()</script>",
      );
    },
  );

  typedApp.get(
    "/broker/:id/profile",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["Broker"],
        summary: "Get broker account profile details",
        security: [{ bearerAuth: [] }],
        params: brokerIdParamSchema,
        response: {
          200: getProfileResponseSchema,
        },
      },
    },
    async (request) => {
      return brokerController.getProfile(request.user?.id, request.params.id);
    },
  );

  typedApp.get(
    "/broker/:id/funds",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["Broker"],
        summary: "Get broker account funds and limits",
        security: [{ bearerAuth: [] }],
        params: brokerIdParamSchema,
        response: {
          200: getFundsResponseSchema,
        },
      },
    },
    async (request) => {
      return brokerController.getFunds(request.user?.id, request.params.id);
    },
  );

  typedApp.get(
    "/broker/:id/holdings",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["Broker"],
        summary: "Get broker account stock holdings",
        security: [{ bearerAuth: [] }],
        params: brokerIdParamSchema,
        response: {
          200: getHoldingsResponseSchema,
        },
      },
    },
    async (request) => {
      return brokerController.getHoldings(request.user?.id, request.params.id);
    },
  );

  typedApp.get(
    "/broker/:id/positions",
    {
      preHandler: [app.authenticate],
      schema: {
        tags: ["Broker"],
        summary: "Get broker account active positions",
        security: [{ bearerAuth: [] }],
        params: brokerIdParamSchema,
        response: {
          200: getPositionsResponseSchema,
        },
      },
    },
    async (request) => {
      return brokerController.getPositions(request.user?.id, request.params.id);
    },
  );
}
