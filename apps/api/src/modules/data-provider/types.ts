import { z } from "zod";
export const connectDataProviderSchema = z.object({ provider: z.literal("FYERS"), clientId: z.string().min(1), apiKey: z.string().min(1) });
export type ConnectDataProviderInput = z.infer<typeof connectDataProviderSchema>;
