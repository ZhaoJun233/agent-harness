import { useState } from "react";
import type { GoalLimitFields } from "../hooks/goalLimits";

export function GoalLimitControls(props: {
  readonly fields: GoalLimitFields;
  readonly onChange: (fields: GoalLimitFields) => void;
  readonly disabled: boolean;
  readonly error?: string;
}) {
  const [open, setOpen] = useState(false);
  const { fields, disabled, error } = props;
  const configured = fields.tokens || fields.currency || fields.minor;
  const input = (name: keyof GoalLimitFields, label: string, placeholder: string) => (
    <label className="flex min-w-0 flex-1 flex-col gap-1">
      {label}
      <input
        className="min-w-0 rounded-lg bg-[var(--bg-chrome)] px-2.5 py-1 text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
        aria-label={label}
        placeholder={placeholder}
        inputMode={name === "currency" ? "text" : "numeric"}
        value={fields[name]}
        onChange={(e) => props.onChange({ ...fields, [name]: e.target.value })}
      />
    </label>
  );
  return (
    <fieldset disabled={disabled} className="text-2xs text-[var(--text-secondary)]">
      <button
        type="button"
        aria-label="新建 Goal 硬限额"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {open ? "▾" : "▸"} 硬限额 · {configured ? "已填写" : "可选"}
      </button>
      {open && (
        <div className="my-1.5 flex gap-2">
          {input("tokens", "Token 上限", "不限")}
          {input("currency", "币种", "如 CNY")}
          {input("minor", "费用上限（minor）", "最小货币单位")}
        </div>
      )}
      {error && (
        <p role="alert" className="text-[var(--state-danger)]">
          {error}
        </p>
      )}
    </fieldset>
  );
}
