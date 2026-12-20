import type {
  CompleteNoEntryDayInput,
  CompleteNoEntryDayResult,
  ExecutePairedBuyInput,
  ExecutePairedBuyResult,
  ExecutePairedExitInput,
  ExecutePairedExitResult,
} from "./paired-execution.service.js";
import type {
  LockedStraddleContracts,
  OptionContractCandidate,
  StraddleAveragingState,
  StraddleUnderlyingSymbol,
} from "./types.js";

/**
 * Immutable market snapshot supplied to the handler for a single evaluation
 * event. Contains explicit timestamp and option/underlying prices without
 * leaking live tick store or replay session internals into the handler.
 */
export interface StraddleMarketSnapshot {
  readonly timestampMs: number;
  readonly underlyingPrice?: number | null;
  readonly cePrice?: number | null;
  readonly pePrice?: number | null;
}

export interface LockContractsInput {
  tradingDate: string;
  contracts: LockedStraddleContracts;
  timestampMs: number;
}

export interface ConfirmInitializationInput {
  tradingDate: string;
  contracts: LockedStraddleContracts;
  cePrice: number;
  pePrice: number;
  timestampMs: number;
}

export interface BlockLateInitializationInput {
  reason: string;
  timestampMs: number;
}

/**
 * Minimal execution environment abstraction for STRADDLE_AVERAGING.
 * Decouples the handler from Prisma, broker clients, live tick stores,
 * and replay sessions while delegating atomic order/position execution
 * to StraddlePairedExecutionService.
 */
export interface StraddleExecutionEnvironment {
  readonly isReplay: boolean;

  /** Loads the latest persisted runtime state for this strategy. */
  loadState(): Promise<StraddleAveragingState>;

  /** Obtains an immutable market snapshot for the current evaluation event. */
  getMarketSnapshot(
    state: StraddleAveragingState,
  ): Promise<StraddleMarketSnapshot>;

  /** Returns available option contracts for the given underlying and expiry. */
  getOptionContracts(params: {
    symbol: StraddleUnderlyingSymbol;
    expiry: string;
  }): Promise<OptionContractCandidate[]>;

  /**
   * Persists the intermediate INITIALIZING state with locked CE/PE contracts
   * under strategy-level concurrency protection.
   */
  lockContracts(input: LockContractsInput): Promise<StraddleAveragingState>;

  /**
   * Persists the confirmed OBSERVING state with initial combined premium and
   * observation reference under strategy-level concurrency protection.
   */
  confirmInitialization(
    input: ConfirmInitializationInput,
  ): Promise<StraddleAveragingState>;

  /**
   * Persists the LATE_START_BLOCKED state when the 09:20 initialization window
   * expires before initialization completes.
   */
  blockLateInitialization(
    input: BlockLateInitializationInput,
  ): Promise<StraddleAveragingState>;

  /** Delegates atomic paired CE+PE purchase to the execution backend. */
  executePairedBuy(
    input: ExecutePairedBuyInput,
  ): Promise<ExecutePairedBuyResult>;

  /** Delegates atomic full paired CE+PE exit to the execution backend. */
  executePairedExit(
    input: ExecutePairedExitInput,
  ): Promise<ExecutePairedExitResult>;

  /** Delegates transactional no-entry EOD completion to the execution backend. */
  completeNoEntryDay(
    input: CompleteNoEntryDayInput,
  ): Promise<CompleteNoEntryDayResult>;

  /** Persists a meaningful strategy lifecycle or error log entry. */
  addLog(message: string, meta?: Record<string, unknown>): Promise<void>;
}
