import { Fragment, forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type InputHTMLAttributes, type ReactNode } from 'react';
import { Select, SelectContent, SelectGroup, SelectGroupLabel, SelectItem, SelectItemIndicator, SelectTrigger } from '@ui-sdk/react/select';
import {
  TriggerMenu,
  TriggerMenuContent,
  TriggerMenuItem,
  TriggerMenuList,
  textFieldAdapter,
  type TextEditorAdapter,
  type TriggerDefinition,
  type TriggerMenuDataItem,
} from '@ui-sdk/react/trigger-menu';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';

export interface TextFieldProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'size'> {
  label: string;
  value: string;
  onChange: (value: string) => void;
  icon?: IconName;
  /** Show the label visually (otherwise it is only for screen readers). */
  showLabel?: boolean;
  /** "message": for writing a message, at the size of message text (like the composer). */
  variant?: 'default' | 'message';
}

export const TextField = forwardRef<HTMLInputElement, TextFieldProps>(function TextField(
  { label, value, onChange, icon, showLabel, variant = 'default', className, disabled, ...rest },
  ref,
) {
  if (showLabel) {
    return (
      <label className={cx('cr-field', disabled && 'cr-field--disabled', className)}>
        <span className="cr-field__label">{label}</span>
        <span className={cx('cr-text-field', variant === 'message' && 'cr-text-field--message', disabled && 'cr-text-field--disabled')}>
          {icon ? <Icon name={icon} size={14} /> : null}
          <input ref={ref} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} {...rest} />
        </span>
      </label>
    );
  }
  return (
    <label className={cx('cr-text-field', variant === 'message' && 'cr-text-field--message', disabled && 'cr-text-field--disabled', className)}>
      <span className="cr-visually-hidden">{label}</span>
      {icon ? <Icon name={icon} size={14} /> : null}
      <input ref={ref} value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} {...rest} />
    </label>
  );
});

export interface ComposerProps {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  placeholder?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  /** Slot before the text (attach). */
  leading?: ReactNode;
  /** Slot after the text (agent chip, send). */
  trailing?: ReactNode;
  /** "tall": the bigger box on the New thread screen, with the trailing slot in a bar below. */
  size?: 'default' | 'tall';
  maxHeight?: number;
  /** Enter sends (default). With false, Cmd+Enter sends. */
  enterSends?: boolean;
  /** Paste handler on the text area, e.g. to take pasted images. */
  onPaste?: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  /** Typing "@" opens a menu of these; picking one writes "@<value> ". */
  mentions?: MentionOption[];
}

export interface MentionOption {
  /** Written after the "@", e.g. "developer" or a product handle. */
  value: string;
  label: string;
  /** A second line, e.g. what the agent does or product details. */
  description?: string;
  /** Shown before the label, e.g. a Face or thumbnail. */
  prefix?: ReactNode;
  /** Optional section heading shown when the menu spans multiple groups (Agents, People, Products, Models). */
  group?: string;
}

function fitHeight(el: HTMLTextAreaElement, maxHeight: number) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, maxHeight) + 'px';
}

/**
 * The browser fits a textarea to its text itself (field-sizing: content, in components.css).
 * Where it cannot, fitHeight does, which lays the page out twice for every key: in a long
 * thread that was most of the time a keystroke took.
 */
const FITS_ITSELF = typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content');

/** The message box: an auto-growing textarea with slots, as in "Reply, or @ an agent". */
export const Composer = forwardRef<HTMLTextAreaElement, ComposerProps>(function Composer(
  { label, value, onChange, onSubmit, placeholder, disabled, autoFocus, leading, trailing, size = 'default', maxHeight = 220, enterSends = true, onPaste, mentions },
  ref,
) {
  const inner = useRef<HTMLTextAreaElement | null>(null);
  useImperativeHandle(ref, () => inner.current!, []);
  // The @ menu is UI SDK's Trigger Menu, connected to this textarea: it finds the "@word" at the
  // caret, filters, moves the highlight and writes "@<value> " in its place, as one undo step.
  const [editor, setEditor] = useState<TextEditorAdapter>();
  // Deduplicate mentions case-insensitively by value (earlier higher-priority groups win: Agents > People > Products > Models).
  const uniqueMentions = useMemo(() => {
    if (!mentions?.length) return [];
    const seen = new Set<string>();
    const out: MentionOption[] = [];
    for (const o of mentions) {
      const k = o.value.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(o);
    }
    return out;
  }, [mentions]);
  const byValue = useMemo(() => new Map(uniqueMentions.map((o) => [o.value, o])), [uniqueMentions]);
  const triggers = useMemo<TriggerDefinition<string>[]>(
    () =>
      uniqueMentions.length
        ? [
            {
              char: '@',
              pattern: /[\w-]/,
              items: uniqueMentions.map((o) => ({ value: o.value, label: o.label })),
              // A name that starts with what is typed first, then one that contains it ("@dev", "@analyst").
              filter: (item, query) => {
                const q = query.toLowerCase();
                const keys = [String(item.value).toLowerCase(), item.label.toLowerCase()];
                return keys.some((k) => k.startsWith(q)) ? 2 : keys.some((k) => k.includes(q)) ? 1 : 0;
              },
              insert: (item) => `@${item.value} `,
            },
          ]
        : [],
    [uniqueMentions],
  );

  // Fit the box to its text: on every change, and whenever its width changes
  // (a pane resized or a preview opened), since narrower means more lines.
  useLayoutEffect(() => {
    const el = inner.current;
    if (el && !FITS_ITSELF) fitHeight(el, maxHeight);
  }, [value, maxHeight]);
  useEffect(() => {
    const el = inner.current;
    if (!el || FITS_ITSELF || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return; // our own height change, not a new width
      width = el.clientWidth;
      fitHeight(el, maxHeight);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [maxHeight]);

  const textarea = (
    <textarea
      ref={(el) => {
        inner.current = el;
        if (el && mentions && editor?.element !== el) setEditor(textFieldAdapter(el));
      }}
      rows={1}
      style={FITS_ITSELF ? { maxHeight } : undefined}
      aria-label={label}
      value={value}
      disabled={disabled}
      autoFocus={autoFocus}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value)}
      onPaste={onPaste}
      enterKeyHint={enterSends ? 'send' : 'enter'}
      onKeyDown={(e) => {
        // The @ menu took the key (Enter or Tab picks an agent).
        if (e.defaultPrevented) return;
        // keyCode 229: Safari's Return that commits an IME candidate, sent with isComposing false.
        if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
        if ((enterSends && !e.shiftKey) || e.metaKey || e.ctrlKey) {
          e.preventDefault();
          onSubmit();
        }
      }}
    />
  );

  const menu = mentions ? (
    <TriggerMenu
      editor={editor}
      triggers={triggers}
      autoHighlight
      loop
      onSelect={() => {
        // Picked with the caret inside the name ("@dev|eloper"): the menu replaces up to the caret,
        // so drop the rest of the old word after it. The text after the caret does not change, so
        // the inserted name ends where that text starts, wherever the caret is by then.
        const el = inner.current;
        if (!el) return;
        const after = el.value.slice(el.selectionEnd);
        const rest = /^[\w-]+/.exec(after)?.[0];
        if (!rest) return;
        requestAnimationFrame(() => {
          const value = el.value;
          const at = value.length - after.length;
          if (at < 0 || value.slice(at) !== after) return;
          onChange(value.slice(0, at) + value.slice(at + rest.length).replace(/^ /, ''));
          requestAnimationFrame(() => el.setSelectionRange(at, at));
        });
      }}
    >
      <TriggerMenuContent side={size === 'tall' ? 'bottom' : 'top'} align="start" sideOffset={6} className="cr-pop cr-menu cr-mention-menu">
        <TriggerMenuList aria-label="Mentions">
          {(state) => {
            const list = state.items as TriggerMenuDataItem<string>[];
            const seenGroups = new Set<string>();
            let contiguous = true;
            let prevGroup: string | undefined;
            for (const it of list) {
              const g = byValue.get(it.value)?.group;
              if (g && g !== prevGroup) {
                if (seenGroups.has(g)) contiguous = false;
                seenGroups.add(g);
                prevGroup = g;
              }
            }
            const showHeaders = seenGroups.size > 1 && contiguous;
            const showInlineBadge = seenGroups.size > 1 && !contiguous;
            let lastGroup: string | undefined;
            return list.map((item) => {
              const o = byValue.get(item.value);
              const heading = showHeaders && o?.group && o.group !== lastGroup ? o.group : null;
              if (o?.group) lastGroup = o.group;
              return (
                <Fragment key={item.value}>
                  {heading ? (
                    <div className="cr-mention-menu__group" role="presentation">
                      {heading}
                    </div>
                  ) : null}
                  <TriggerMenuItem value={item.value} label={item.label} className="cr-menu__item cr-mention-menu__item">
                    {o?.prefix}
                    <span className="cr-mention-menu__text">
                      <span className="cr-mention-menu__label">{item.label}</span>
                      {o?.description ? <span className="cr-mention-menu__description">{o.description}</span> : null}
                    </span>
                    {showInlineBadge && o?.group ? <span className="cr-mention-menu__badge">{o.group}</span> : null}
                  </TriggerMenuItem>
                </Fragment>
              );
            });
          }}
        </TriggerMenuList>
      </TriggerMenuContent>
    </TriggerMenu>
  ) : null;

  if (size === 'tall') {
    return (
      <div className={cx('cr-composer cr-composer--tall', disabled && 'cr-composer--disabled')}>
        {menu}
        {textarea}
        <div className="cr-composer__bar">
          {leading}
          <span className="cr-spacer" />
          {trailing}
        </div>
      </div>
    );
  }
  return (
    <div className={cx('cr-composer', disabled && 'cr-composer--disabled')}>
      {menu}
      {leading ? <span className="cr-composer__slot">{leading}</span> : null}
      {textarea}
      {trailing ? <span className="cr-composer__slot">{trailing}</span> : null}
    </div>
  );
});

export interface ChipSelectProps<V extends string> {
  label: string;
  value: V;
  /** Options with a `group` are listed under that heading, in the order the groups first appear. */
  options: Array<{ value: V; label: string; group?: string }>;
  onChange: (v: V) => void;
  disabled?: boolean;
  /** Shown before the selected label, e.g. a Face. */
  prefix?: ReactNode;
  /** A shorter text for the chip than the selected option's label (the menu keeps the full labels). */
  display?: ReactNode;
}

/** A quiet "GM ⌄" chip that opens a list (UI SDK Select): arrow keys, typing to find, and VoiceOver work. */
export function ChipSelect<V extends string>({ label, value, options, onChange, disabled, prefix, display }: ChipSelectProps<V>) {
  const current = options.find((o) => o.value === value);
  return (
    <Select<V> value={value} onValueChange={(v) => v != null && onChange(v as V)} disabled={disabled}>
      <SelectTrigger aria-label={label} className={cx('cr-chip-select', disabled && 'cr-chip-select--disabled')}>
        {prefix}
        <span>{display ?? current?.label ?? value}</span>
        <Icon name="chevronDown" size={12} />
      </SelectTrigger>
      <SelectContent sideOffset={4} align="start" className="cr-pop cr-menu">
        {[...new Set(options.map((o) => o.group))].map((group) => {
          const items = options
            .filter((o) => o.group === group)
            .map((o) => (
              <SelectItem key={o.value} value={o.value} label={o.label} className="cr-menu__item">
                <span className="cr-menu__label">{o.label}</span>
                <SelectItemIndicator className="cr-menu__check">
                  <Icon name="check" size={13} />
                </SelectItemIndicator>
              </SelectItem>
            ));
          if (group === undefined) return items;
          return (
            <SelectGroup key={group}>
              <SelectGroupLabel className="cr-menu__group">{group}</SelectGroupLabel>
              {items}
            </SelectGroup>
          );
        })}
      </SelectContent>
    </Select>
  );
}
