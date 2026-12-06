import type { ReactNode } from "react";

export interface ToggleProps {
  checked: boolean;
  onChange(next: boolean): void;
  label: ReactNode;
  hint?: ReactNode;
  disabled?: boolean;
  name?: string;
}

export function Toggle({ checked, onChange, label, hint, disabled = false, name }: ToggleProps) {
  return (
    <label className={`toggle${disabled ? " toggle-disabled" : ""}`}>
      <input
        type="checkbox"
        name={name}
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className="toggle-copy">
        <span className="toggle-label">{label}</span>
        {hint ? <span className="hint">{hint}</span> : null}
      </span>
    </label>
  );
}
