import React from "react";
import { Clock, Info, ShieldAlert } from "lucide-react";
import { Input } from "../../../../components/ui/Input";
import { QuantityProgressionPreview } from "./QuantityProgressionPreview";
import { STRADDLE_DEFAULTS, validateStraddleForm } from "./straddleAveraging.utils";

interface StraddleAveragingFormProps {
  form: any;
  onChange: (field: any, value: any) => void;
}

export const StraddleAveragingForm: React.FC<StraddleAveragingFormProps> = ({
  form,
  onChange,
}) => {
  const { errors } = validateStraddleForm(form);

  return (
    <div className="space-y-6">
      <h3 className="text-base font-bold text-slate-200 border-b border-slate-800 pb-2">
        2. Straddle Averaging Rules
      </h3>

      {/* Live activation guard notice */}
      <div className="bg-amber-500/10 border border-amber-500/20 text-amber-300 text-xs p-3.5 rounded-xl flex items-start gap-2.5">
        <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-amber-400" />
        <div className="space-y-0.5 leading-relaxed">
          <p className="font-semibold text-amber-200">
            Live Paper Execution Currently Gated
          </p>
          <p className="text-slate-300">
            Strategy creation, editing, and historical Market Replay are available now. Live paper execution remains disabled on the backend until isolated PostgreSQL verification is completed.
          </p>
        </div>
      </div>

      {/* Trading session configuration */}
      <div className="space-y-3">
        <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
          <Clock className="h-3.5 w-3.5 text-indigo-400" />
          Trading Session (IST)
        </h4>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="w-full">
            <label className="block text-sm font-medium text-slate-400 mb-1.5">
              Start Time (IST)
            </label>
            <div className="w-full bg-slate-900/60 border border-slate-800 rounded-lg px-3.5 py-2 text-sm text-slate-300 font-mono font-semibold select-none">
              {STRADDLE_DEFAULTS.startTime} IST (Fixed)
            </div>
            <p className="text-[11px] text-slate-500 mt-1">
              ATM CE &amp; PE contracts are selected and locked at 09:20 IST.
            </p>
          </div>

          <div className="w-full">
            <Input
              label="Square-off Time (HH:MM IST)"
              type="text"
              placeholder="15:15"
              value={form.squareOffTime ?? ""}
              error={errors.squareOffTime}
              onChange={(e) => onChange("squareOffTime", e.target.value)}
            />
            <p className="text-[11px] text-slate-500 mt-1">
              Must be after 09:20 and no later than 15:30 IST.
            </p>
          </div>
        </div>

        <div className="bg-slate-900/40 border border-slate-800 rounded-xl p-3.5 text-xs text-slate-400 space-y-1 leading-relaxed">
          <p className="flex items-center gap-1.5 text-slate-300 font-semibold">
            <Info className="h-3.5 w-3.5 text-blue-400" />
            Session Rules
          </p>
          <ul className="list-disc list-inside space-y-0.5 ml-1">
            <li>Start the strategy before or at 09:20 IST. Late starts do not reconstruct historical trades.</li>
            <li>Closest ATM CE and PE contracts for the selected expiry are locked for the entire trading day.</li>
            <li>Initial combined premium at 09:20 is an observation reference only (no immediate purchase).</li>
          </ul>
        </div>
      </div>

      {/* Entry & averaging configuration */}
      <div className="space-y-3">
        <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
          Entry &amp; Averaging Parameters
        </h4>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <Input
              label="Entry Drop Points"
              type="number"
              step="any"
              placeholder="20"
              value={form.straddleEntryDropPoints ?? ""}
              error={errors.straddleEntryDropPoints}
              onChange={(e) => onChange("straddleEntryDropPoints", e.target.value)}
            />
            <p className="text-[11px] text-slate-500 mt-1">
              Combined CE + PE premium drop required from the observation reference or last paired fill.
            </p>
          </div>

          <div>
            <Input
              label="Initial Lots Per Leg"
              type="number"
              step="1"
              placeholder="1"
              value={form.straddleInitialLots ?? ""}
              error={errors.straddleInitialLots}
              onChange={(e) => onChange("straddleInitialLots", e.target.value)}
            />
            <p className="text-[11px] text-slate-500 mt-1">
              Quantity purchased separately for both CE and PE on the first entry.
            </p>
          </div>

          <div>
            <Input
              label="Quantity Multiplier"
              type="number"
              step="1"
              placeholder="2"
              value={form.straddleQuantityMultiplier ?? ""}
              error={errors.straddleQuantityMultiplier}
              onChange={(e) => onChange("straddleQuantityMultiplier", e.target.value)}
            />
            <p className="text-[11px] text-slate-500 mt-1">
              Multiplier applied to the previous successful entry quantity.
            </p>
          </div>

          <div>
            <Input
              label="Maximum Doublings"
              type="number"
              step="1"
              placeholder="3"
              value={form.straddleMaxDoublings ?? ""}
              error={errors.straddleMaxDoublings}
              onChange={(e) => onChange("straddleMaxDoublings", e.target.value)}
            />
            <p className="text-[11px] text-slate-500 mt-1">
              Additional purchases after the first entry (e.g. 3 doublings = 4 total entries: 1, 2, 4, 8 lots/leg).
            </p>
          </div>
        </div>
      </div>

      {/* Dynamic quantity progression preview */}
      <QuantityProgressionPreview
        initialLots={form.straddleInitialLots}
        quantityMultiplier={form.straddleQuantityMultiplier}
        maxDoublings={form.straddleMaxDoublings}
      />

      {/* Exit configuration (no stop loss) */}
      <div className="space-y-3">
        <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
          Exit Configuration (No Stop Loss)
        </h4>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div>
            <Input
              label="Single-Entry Target Points"
              type="number"
              step="any"
              placeholder="50"
              value={form.straddleSingleEntryTarget ?? ""}
              error={errors.straddleSingleEntryTarget}
              onChange={(e) => onChange("straddleSingleEntryTarget", e.target.value)}
            />
            <p className="text-[11px] text-slate-500 mt-1">
              If only 1 entry occurred, exit at first combined entry price + this target.
            </p>
          </div>

          <div>
            <Input
              label="Averaged-Entry Target Points"
              type="number"
              step="any"
              placeholder="10"
              value={form.straddleAveragedEntryTarget ?? ""}
              error={errors.straddleAveragedEntryTarget}
              onChange={(e) => onChange("straddleAveragedEntryTarget", e.target.value)}
            />
            <p className="text-[11px] text-slate-500 mt-1">
              If multiple entries occurred, exit at quantity-weighted average combined premium + this target.
            </p>
          </div>
        </div>

        <p className="text-[11px] text-slate-400 leading-relaxed">
          Both CE and PE legs are always exited together. No stop loss is used. Remaining open positions are squared off at the configured square-off time, and the strategy stops after its first completed trading cycle.
        </p>
      </div>
    </div>
  );
};
