import { cloneElement, useRef, type MouseEvent, type ReactElement, type ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipShortcut, TooltipTrigger } from '@ui-sdk/react/tooltip';
import { Menu, MenuContent, MenuContextTrigger, MenuItem, MenuSeparator, MenuTrigger } from '@ui-sdk/react/menu';
import { Dialog, DialogBackdrop, DialogContent, DialogDescription, DialogTitle } from '@ui-sdk/react/dialog';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@ui-sdk/react/hover-card';
import { Toast, ToastAction, ToastClose, ToastDescription, ToastRegion, ToastTitle, toast } from '@ui-sdk/react/toast';
import { cx } from './cx';

/**
 * The overlays of the design system, on UI SDK (ui-sdk.dev): it does the focus, keyboard,
 * placement and screen-reader work; these give it Crew's look (components.css, `.cr-pop`).
 */

/**
 * A short label on hover or focus, like Linear's: the name of what a button does, and its
 * shortcut. `children` is the trigger, a single element that takes a ref.
 */
export function Tip({
  content,
  shortcut,
  side = 'bottom',
  children,
  disabled,
}: {
  content: ReactNode;
  /** Shown after the text, like "mod+k" (⌘K on a Mac). */
  shortcut?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  /** The trigger: rendered as is, with the tooltip's handlers merged in. */
  children: ReactElement;
  disabled?: boolean;
}) {
  return (
    <Tooltip delay={400} closeDelay={0} shortcut={shortcut} disabled={disabled}>
      <TooltipTrigger render={children} />
      <TooltipContent side={side} sideOffset={6} className="cr-tooltip">
        {content}
        {shortcut ? <TooltipShortcut className="cr-tooltip__shortcut" /> : null}
      </TooltipContent>
    </Tooltip>
  );
}

export interface ActionMenuItem {
  label: string;
  onSelect: () => void;
  /** Shown on the right, and runs the item while the menu is open, like "mod+backspace". */
  shortcut?: string;
  /** In red: an action that removes something. */
  destructive?: boolean;
  disabled?: boolean;
  /** A line above this item. */
  separated?: boolean;
}

/** A menu of actions, opened from `trigger` (a single element that takes a ref, like an IconButton). */
export function ActionMenu({
  trigger,
  items,
  label,
  side = 'bottom',
  align = 'end',
  finalFocus,
}: {
  trigger: ReactElement;
  items: ActionMenuItem[];
  /** The menu's name, for screen readers. */
  label: string;
  side?: 'top' | 'bottom';
  align?: 'start' | 'end';
  /** Where focus goes as the menu closes, when not back to its trigger (say the trigger is about to go). Nothing: the trigger. */
  finalFocus?: () => HTMLElement | null | undefined;
}) {
  if (!items.length) return null;
  return (
    <Menu onAction={(value) => items[Number(value)]?.onSelect()}>
      <MenuTrigger render={trigger} />
      <MenuContent side={side} align={align} sideOffset={4} finalFocus={finalFocus} className="cr-pop cr-menu" aria-label={label}>
        {menuItems(items)}
      </MenuContent>
    </Menu>
  );
}

/**
 * The same menu, opened at the pointer by a right-click on `children` (or a long press, or
 * Shift+F10). `children` is a single element that takes a ref. The app's own menu replaces the
 * Mac's there (the page handles the click, so Electron shows none).
 */
export function ContextMenu({
  children,
  items,
  label,
  finalFocus,
}: {
  children: ReactElement;
  items: ActionMenuItem[];
  label: string;
  /** As ActionMenu's. */
  finalFocus?: () => HTMLElement | null | undefined;
}) {
  if (!items.length) return children;
  return (
    <Menu onAction={(value) => items[Number(value)]?.onSelect()}>
      <MenuContextTrigger render={children} />
      <MenuContent sideOffset={2} finalFocus={finalFocus} className="cr-pop cr-menu" aria-label={label}>
        {menuItems(items)}
      </MenuContent>
    </Menu>
  );
}

function menuItems(items: ActionMenuItem[]) {
  return items.map((item, i) => [
    item.separated && i > 0 ? <MenuSeparator key={`sep-${i}`} className="cr-menu__separator" /> : null,
    <MenuItem
      key={i}
      value={String(i)}
      label={item.label}
      shortcut={item.shortcut}
      disabled={item.disabled}
      className={cx('cr-menu__item', item.destructive && 'cr-menu__item--destructive')}
    >
      <span className="cr-menu__label">{item.label}</span>
    </MenuItem>,
  ]);
}

/**
 * A card that opens while the pointer rests on `trigger` (or focus stays on it), or when it is
 * clicked, tapped or pressed with Enter or Space; it stays while the pointer is inside it, and a
 * press pins it (moving away leaves it open) until a second press, Escape or a click outside: a peek at what the trigger stands for, like the
 * threads behind the folded sidebar's icon (UI SDK Hover Card). Controlled, so a choice made in
 * the card can close it.
 */
export function HoverPeek({
  trigger,
  children,
  open,
  onOpenChange,
  label,
  side = 'right',
  align = 'start',
  className,
}: {
  /** A single element that takes a ref, like a button. */
  trigger: ReactElement;
  children: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The card's name, for screen readers. */
  label: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  className?: string;
}) {
  // UI SDK's hover card treats its trigger as a link to follow; this one is a button, so a press
  // (keyboard, touch, click) toggles a pinned card, and the button says whether it is open.
  const pinned = useRef(false);
  if (!open) pinned.current = false;
  const props = trigger.props as { onClick?: (e: MouseEvent<HTMLElement>) => void; 'aria-expanded'?: boolean };
  const button = cloneElement(trigger as ReactElement<Record<string, unknown>>, {
    // A trigger that also opens something else (the sidebar's rail icons) may say so itself.
    'aria-expanded': props['aria-expanded'] ?? open,
    onClick: (e: MouseEvent<HTMLElement>) => {
      props.onClick?.(e);
      if (e.defaultPrevented) return;
      if (open && pinned.current) {
        pinned.current = false;
        onOpenChange(false);
      } else {
        pinned.current = true;
        onOpenChange(true);
      }
    },
  });
  return (
    <HoverCard
      open={open}
      onOpenChange={(next, details) => {
        // Pinned by a press: the pointer leaving doesn't close it.
        if (!next && pinned.current && details.reason === 'trigger-hover') return;
        onOpenChange(next);
      }}
      delay={150}
      closeDelay={200}
    >
      <HoverCardTrigger render={button} />
      <HoverCardContent side={side} align={align} sideOffset={8} collisionPadding={8} className={cx('cr-pop cr-peek', className)} aria-label={label}>
        {children}
      </HoverCardContent>
    </HoverCard>
  );
}

/**
 * A modal dialog: the page behind dims and goes inert, focus stays inside, and Escape or a
 * click outside closes it (unless `dismissible` is false, e.g. while something runs).
 */
export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  dismissible = true,
  className,
  initialFocus,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  dismissible?: boolean;
  className?: string;
  /** What gets focus when it opens (a CSS selector): else its first button. (React's autoFocus is not seen.) */
  initialFocus?: string;
}) {
  return (
    // In the app's root (its type and colours), not where it is opened from: a dialog opened from the
    // sidebar's head or a hover Pin would otherwise take that place's styles (its headings, its colours).
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      dismissible={dismissible}
      container={typeof document === 'undefined' ? undefined : (document.querySelector('.cr-root') ?? document.body)}
    >
      <DialogBackdrop className="cr-modal-backdrop" />
      <DialogContent className={cx('cr-modal', className)} initialFocus={initialFocus}>
        <DialogTitle className="cr-modal__title">{title}</DialogTitle>
        {description ? <DialogDescription className="cr-modal__description">{description}</DialogDescription> : null}
        {children}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Short notes at the bottom of the window, like "Thread closed · Undo" or an action that failed
 * (UI SDK Toast). Place <Toasts /> once; show one from anywhere with `toast(...)`,
 * `toast.error(...)`, or `toast({ title, action: { label: 'Undo', onAction } })`.
 */
export function Toasts() {
  return (
    <ToastRegion side="bottom" align="center" maxVisible={3} className="cr-toasts" aria-label="Notes">
      {() => (
        <Toast className="cr-toast">
          <div className="cr-toast__text">
            <ToastTitle className="cr-toast__title" />
            <ToastDescription className="cr-toast__description" />
          </div>
          <ToastAction className="cr-toast__action cr-focusable" />
          <ToastClose className="cr-toast__close cr-focusable" aria-label="Dismiss">
            ×
          </ToastClose>
        </Toast>
      )}
    </ToastRegion>
  );
}
export { toast };
