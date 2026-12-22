import React, { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Calendar, Trash2 } from "lucide-react";
import { Button } from "../../components/ui/Button";
import { Card } from "../../components/ui/Card";
import { Input } from "../../components/ui/Input";
import { Spinner } from "../../components/ui/Spinner";
import { formatDate } from "../../utils/format";
import { DATA_PROVIDER_ACCOUNTS_KEY, useConnectDataProvider, useDataProviderAccounts, useDisconnectDataProvider, useStartDataProviderLogin } from "../../services/data-provider/DataProviderQueries";

export const DataProviderSetup: React.FC = () => {
  const qc = useQueryClient(); const { data = [], isLoading } = useDataProviderAccounts();
  const connect = useConnectDataProvider(); const login = useStartDataProviderLogin(); const disconnect = useDisconnectDataProvider();
  const [clientId, setClientId] = useState(""); const [apiKey, setApiKey] = useState(""); const [error, setError] = useState("");
  const refresh = () => qc.invalidateQueries({ queryKey: DATA_PROVIDER_ACCOUNTS_KEY });
  const beginLogin = async (id: string) => { setError(""); const popup = window.open("about:blank", "fyers-login", "popup,width=520,height=720"); if (!popup) { setError("Allow popups to start FYERS login."); return; } try { popup.location.href = (await login.mutateAsync(id)).loginUrl; const timer = window.setInterval(() => { if (popup.closed) { window.clearInterval(timer); refresh(); } }, 500); } catch (e: any) { popup.close(); setError(e?.response?.data?.message || "Could not start FYERS login."); } };
  return <div className="space-y-8"><header><h1 className="text-3xl font-bold tracking-tight text-white">Data Providers</h1><p className="text-slate-400 text-sm mt-1">Manage historical data connections used by Market Replay.</p></header>
    {error && <p className="text-sm text-rose-400">{error}</p>}
    {isLoading ? <Spinner size="lg" /> : data.map(account => <Card key={account.id} className="border-slate-800 bg-slate-900/40 p-6 max-w-2xl"><div className="flex justify-between"><div><h2 className="text-lg font-bold">FYERS historical data</h2><p className="font-mono text-xs text-slate-400">ID: {account.clientId}</p></div><span className={account.hasSession && !account.sessionExpired ? "text-emerald-400" : "text-amber-400"}>{account.hasSession && !account.sessionExpired ? "Session active" : account.hasSession ? "Session expired" : "Login required"}</span></div><p className="text-xs text-slate-400 mt-4 flex gap-2"><Calendar className="w-4 h-4"/>Expires: {account.tokenExpiresAt ? formatDate(account.tokenExpiresAt) : "N/A"}</p><div className="flex gap-3 mt-5"><Button onClick={() => beginLogin(account.id)} loading={login.isPending}>Login with FYERS</Button><Button variant="danger" loading={disconnect.isPending} onClick={async () => { if (window.confirm("Remove FYERS data provider and its saved quota records?")) { await disconnect.mutateAsync(account.id); refresh(); } }}><Trash2 className="w-4 h-4 mr-1"/>Disconnect</Button></div></Card>)}
    <Card className="border-slate-800 bg-slate-900/40 p-6 max-w-2xl"><h2 className="font-bold mb-4">{data.length ? "Update FYERS credentials" : "Connect FYERS"}</h2><form className="space-y-4" onSubmit={async e => { e.preventDefault(); setError(""); try { await connect.mutateAsync({ provider: "FYERS", clientId, apiKey }); setClientId(""); setApiKey(""); refresh(); } catch (x: any) { setError(x?.response?.data?.message || "Could not save FYERS credentials."); } }}><Input label="FYERS App ID" value={clientId} onChange={e => setClientId(e.target.value)} required/><Input label="FYERS App Secret" type="password" value={apiKey} onChange={e => setApiKey(e.target.value)} required/><Button type="submit" loading={connect.isPending}>Save provider credentials</Button></form></Card>
  </div>;
};
