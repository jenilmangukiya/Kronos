import { z } from "zod";
export const providerIdParam = z.object({ id: z.string().min(1) });
export const connectProviderBody = z.object({ provider: z.literal("FYERS"), clientId: z.string().min(1), apiKey: z.string().min(1) });
export const providerAccountResponse = z.object({ id: z.string(), provider: z.string(), clientId: z.string(), hasSession: z.boolean(), sessionExpired: z.boolean(), tokenExpiresAt: z.date().or(z.string()).nullable(), createdAt: z.date().or(z.string()), updatedAt: z.date().or(z.string()) });
