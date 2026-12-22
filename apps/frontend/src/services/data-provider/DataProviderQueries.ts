import { useMutation, useQuery } from "@tanstack/react-query";
import { connectDataProvider, disconnectDataProvider, getDataProviderAccounts, startDataProviderLogin } from "./DataProviderService";
export const DATA_PROVIDER_ACCOUNTS_KEY = ["data-providers", "accounts"] as const;
export const useDataProviderAccounts = () => useQuery({ queryKey: DATA_PROVIDER_ACCOUNTS_KEY, queryFn: getDataProviderAccounts });
export const useConnectDataProvider = () => useMutation({ mutationFn: connectDataProvider });
export const useStartDataProviderLogin = () => useMutation({ mutationFn: startDataProviderLogin });
export const useDisconnectDataProvider = () => useMutation({ mutationFn: disconnectDataProvider });
