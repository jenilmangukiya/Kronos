import { useDeleteStrategy, useGetStrategies, useStartStrategy, useStopStrategy } from "../../../services/strategies/StrategyQueries";
import { useState } from "react";

export const useStrategyList = () => {
  const { data: strategies = [], isLoading, error } = useGetStrategies();
  const startMutation = useStartStrategy();
  const stopMutation = useStopStrategy();
  const deleteMutation = useDeleteStrategy();
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);

  const handleStart = async (id: string) => {
    try {
      setActionError(null);
      setActionSuccess(null);
      await startMutation.mutateAsync(id);
    } catch (err: any) {
      setActionError(err?.response?.data?.message || err?.message || "Failed to start strategy");
    }
  };

  const handleStop = async (id: string) => {
    try {
      setActionError(null);
      setActionSuccess(null);
      await stopMutation.mutateAsync(id);
    } catch (err: any) {
      setActionError(err?.response?.data?.message || err?.message || "Failed to stop strategy");
    }
  };

  const handleDelete = async (id: string) => {
    const strategy = strategies.find((item) => item.id === id);
    if (!strategy) return;
    if (!window.confirm(
      `Delete "${strategy.name}"? Its strategy logs will be removed. Paper orders and positions will be kept as history. The strategy must be stopped and have no open positions.`,
    )) return;

    try {
      setActionError(null);
      await deleteMutation.mutateAsync(id);
      setActionSuccess(`“${strategy.name}” was deleted. Paper trade history was kept.`);
    } catch (err: any) {
      setActionSuccess(null);
      setActionError(
        err?.response?.data?.error?.message ||
          err?.response?.data?.message ||
          err?.message ||
          "Failed to delete strategy",
      );
    }
  };

  return {
    strategies,
    isLoading,
    error: error ? ((error as any).response?.data?.message || (error as any).message) : null,
    actionError,
    setActionError,
    actionSuccess,
    setActionSuccess,
    handleStart,
    handleStop,
    handleDelete,
    isActionLoading: startMutation.isPending || stopMutation.isPending || deleteMutation.isPending,
  };
};
