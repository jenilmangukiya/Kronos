import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useQueryClient } from "@tanstack/react-query";
import {
  useBrokerAccounts,
  useConnectBroker,
  useCreateSession,
  useStartFyersLogin,
  useDisconnectBroker,
} from "../../../services/broker/BrokerQueries";
import {
  connectBrokerFormSchema,
  ConnectBrokerFormData,
  createSessionFormSchema,
  CreateSessionFormData,
} from "./types";
import { INITIAL_CONNECT_VALUES, INITIAL_SESSION_VALUES } from "./constants";

export const useBrokerSetup = () => {
  const queryClient = useQueryClient();
  const { data: accounts, isLoading: isLoadingAccounts } = useBrokerAccounts();
  const connectMutation = useConnectBroker();
  const sessionMutation = useCreateSession();
  const fyersLoginMutation = useStartFyersLogin();
  const disconnectMutation = useDisconnectBroker();

  const [activeSessionAccountId, setActiveSessionAccountId] = useState<
    string | null
  >(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);

  const connectForm = useForm<ConnectBrokerFormData>({
    resolver: zodResolver(connectBrokerFormSchema as any),
    defaultValues: INITIAL_CONNECT_VALUES,
  });

  const sessionForm = useForm<CreateSessionFormData>({
    resolver: zodResolver(createSessionFormSchema as any),
    defaultValues: INITIAL_SESSION_VALUES,
  });

  const onConnectSubmit = (data: ConnectBrokerFormData) => {
    setConnectError(null);
    connectMutation.mutate(data, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: ["broker", "accounts"] });
        connectForm.reset(INITIAL_CONNECT_VALUES);
      },
      onError: (err: any) => {
        const msg =
          err?.response?.data?.message ||
          err?.message ||
          "Failed to connect broker";
        setConnectError(msg);
      },
    });
  };

  const onSessionSubmit = (data: CreateSessionFormData) => {
    if (!activeSessionAccountId) return;
    setSessionError(null);
    sessionMutation.mutate(
      {
        id: activeSessionAccountId,
        data,
      },
      {
        onSuccess: () => {
          queryClient.invalidateQueries({ queryKey: ["broker", "accounts"] });
          sessionForm.reset(INITIAL_SESSION_VALUES);
          setActiveSessionAccountId(null);
        },
        onError: (err: any) => {
          const msg =
            err?.response?.data?.message ||
            err?.message ||
            "Failed to create session";
          setSessionError(msg);
        },
      },
    );
  };

  const selectAccountForSession = (id: string | null) => {
    setActiveSessionAccountId(id);
    setSessionError(null);
    sessionForm.reset(INITIAL_SESSION_VALUES);
  };

  const startFyersLogin = (id: string) => {
    setSessionError(null);
    const popup = window.open(
      "about:blank",
      "fyers-login",
      "popup,width=520,height=720",
    );
    if (!popup) {
      setSessionError(
        "The browser blocked the FYERS login popup. Allow popups and try again.",
      );
      return;
    }
    fyersLoginMutation.mutate(id, {
      onSuccess: ({ loginUrl }) => {
        popup.location.href = loginUrl;
        const timer = window.setInterval(() => {
          if (popup.closed) {
            window.clearInterval(timer);
            queryClient.invalidateQueries({ queryKey: ["broker", "accounts"] });
          }
        }, 500);
      },
      onError: (err: any) => {
        popup.close();
        setSessionError(
          err?.response?.data?.message ||
            err?.message ||
            "Could not start FYERS login",
        );
      },
    });
  };

  const disconnectAccount = (id: string) => {
    const account = accounts?.find((item) => item.id === id);
    if (!account) return;
    if (!window.confirm(`Remove ${account.broker} account ${account.clientId}? This deletes its saved credentials and session.`)) return;

    disconnectMutation.mutate(id, {
      onSuccess: () => {
        queryClient.invalidateQueries({ queryKey: ["broker", "accounts"] });
        queryClient.invalidateQueries({ queryKey: ["broker"] });
        if (activeSessionAccountId === id) selectAccountForSession(null);
      },
      onError: (err: any) => {
        window.alert(err?.response?.data?.message || err?.message || "Failed to remove broker account");
      },
    });
  };

  return {
    accounts,
    isLoadingAccounts,
    activeSessionAccountId,
    connectError,
    sessionError,
    connectRegister: connectForm.register,
    connectHandleSubmit: connectForm.handleSubmit(onConnectSubmit),
    connectErrors: connectForm.formState.errors,
    isConnecting: connectMutation.isPending,
    sessionRegister: sessionForm.register,
    sessionHandleSubmit: sessionForm.handleSubmit(onSessionSubmit),
    sessionErrors: sessionForm.formState.errors,
    isCreatingSession: sessionMutation.isPending,
    selectAccountForSession,
    startFyersLogin,
    isStartingFyersLogin: fyersLoginMutation.isPending,
    disconnectAccount,
    disconnectingAccountId: disconnectMutation.isPending ? disconnectMutation.variables : null,
  };
};
