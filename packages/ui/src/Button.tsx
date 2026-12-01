import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';
import { Tip } from './overlays';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'primary' | 'secondary' | 'tertiary' | 'plain';
  size?: 'slim' | 'medium' | 'large';
  icon?: IconName;
  fullWidth?: boolean;
  children?: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'medium', icon, fullWidth, className, children, type = 'button', ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cx('cr-button', `cr-button--${variant}`, `cr-button--${size}`, fullWidth && 'cr-button--full', className)}
      {...rest}
    >
      {icon ? <Icon name={icon} size={size === 'slim' ? 13 : 14} /> : null}
      {children}
    </button>
  );
});

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'aria-label'> {
  /** Required: icon-only buttons need an accessible name. */
  label: string;
  icon: IconName;
  size?: 'sm' | 'md';
  /** "dark" for the sidebar, "primary" for the round send button, "outline" for a bordered one like a secondary Button. */
  tone?: 'light' | 'dark' | 'primary' | 'outline';
  pressed?: boolean;
  iconSize?: 12 | 13 | 14 | 15;
  /** Shown in the tooltip, like "mod+n" (⌘N on a Mac). */
  shortcut?: string;
  /** Where the tooltip opens. */
  tipSide?: 'top' | 'bottom' | 'left' | 'right';
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, icon, size = 'sm', tone = 'light', pressed, iconSize, className, type = 'button', title, shortcut, tipSide, ...rest },
  ref,
) {
  // The tooltip names the button; a `title` replaces the label as its text (a longer hint).
  return (
    <Tip content={title ?? label} shortcut={shortcut} side={tipSide}>
      <button
      ref={ref}
      type={type}
      aria-label={label}
      aria-pressed={pressed}
      className={cx(
        'cr-icon-button',
        size === 'md' && 'cr-icon-button--md',
        tone !== 'light' && `cr-icon-button--${tone}`,
        pressed && 'cr-icon-button--pressed',
        className,
      )}
      {...rest}
    >
      <Icon name={icon} size={iconSize ?? (tone === 'primary' ? 15 : 15)} strokeWidth={tone === 'primary' ? 2 : undefined} />
      </button>
    </Tip>
  );
});
