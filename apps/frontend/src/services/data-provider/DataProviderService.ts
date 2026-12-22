import { axiosAuth } from "../api/axios";
export interface DataProviderAccount { id: string; provider: "FYERS"; clientId: string; hasSession: boolean; sessionExpired: boolean; tokenExpiresAt: string | null; createdAt: string; updatedAt: string }
export async function getDataProviderAccounts() { return (await axiosAuth.get<DataProviderAccount[]>("/data-provider/accounts")).data; }
export async function connectDataProvider(data: { provider: "FYERS"; clientId: string; apiKey: string }) { return (await axiosAuth.post("/data-provider/connect", data)).data; }
export async function startDataProviderLogin(id: string) { return (await axiosAuth.post<{ loginUrl: string }>(`/data-provider/${id}/fyers-login`)).data; }
export async function disconnectDataProvider(id: string) { await axiosAuth.delete(`/data-provider/${id}`); }
