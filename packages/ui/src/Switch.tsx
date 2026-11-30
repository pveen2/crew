import { Switch as SdkSwitch, SwitchThumb } from '@ui-sdk/react/switch';

/** An on/off switch (UI SDK). Label it with `label`, or point `labelledBy` at visible text. */
export function Switch({
  checked,
  onChange,
  label,
  labelledBy,
  describedBy,
  disabled,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: string;
  labelledBy?: string;
  describedBy?: string;
  disabled?: boolean;
}) {
  return (
    <SdkSwitch
      checked={checked}
      onCheckedChange={(next) => onChange(next)}
      aria-label={label}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      disabled={disabled}
      className="cr-switch"
    >
      <SwitchThumb className="cr-switch__thumb" />
    </SdkSwitch>
  );
}
