import { useEffect, useRef, type KeyboardEvent, type PointerEvent } from 'react';

/**
 * A drag handle between two panes with a hairline and col-resize cursor.
 * It sizes the pane before it (`target="before"`) or after
 * it (`target="after"`, e.g. the chat beside a doc).
 * Double-click or Enter resets to the default split; arrow keys resize by keyboard.
 */
export function PaneResizer({
  target,
  label,
  min,
  minOther,
  max: maxWidth = Infinity,
  offset = 0,
  sized,
  className,
  onResize,
  onReset,
}: {
  target: 'before' | 'after';
  label: string;
  /** Smallest width of the sized pane. */
  min: number;
  /** Smallest width left for the other pane. */
  minOther: number;
  /** Largest width of the sized pane, whatever room there is. */
  max?: number;
  /** Part of the pane's box that is not sized (the sidebar's icon rail). */
  offset?: number;
  /** The element inside the pane whose width is the size, if not the pane itself (it may not animate). */
  sized?: string;
  className?: string;
  onResize: (width: number) => void;
  onReset: () => void;
}) {
  // A drag in progress when the handle goes away (the pane it sizes was closed) still ends.
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);

  // `exact`: the width the pane is now, even mid-animation (a drag starts under the pointer);
  // otherwise the width it is going to (arrow keys step from there).
  const measure = (handle: HTMLElement, exact = false) => {
    const pane = (target === 'after' ? handle.nextElementSibling : handle.previousElementSibling) as HTMLElement | null;
    const panes = handle.parentElement;
    if (!pane || !panes) return null;
    const box = sized && !exact ? pane.querySelector(sized) : pane;
    if (!box) return null;
    const width = box.getBoundingClientRect().width - (box === pane ? offset : 0);
    const gap = parseFloat(getComputedStyle(panes).columnGap) || 0;
    const max = Math.max(min, Math.min(maxWidth, panes.getBoundingClientRect().width - minOther - gap - offset));
    return { width, max };
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const handle = e.currentTarget;
    const m = measure(handle, true);
    if (!m) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startWidth = m.width;
    const max = m.max;
    const sign = target === 'after' ? -1 : 1;
    document.body.classList.add('is-resizing');
    handle.classList.add('is-active');
    // Mid-animation, the pane stops where it is now instead of jumping to where it was going.
    const going = measure(handle)?.width ?? startWidth;
    if (Math.abs(going - startWidth) > 0.5) onResize(Math.max(min, Math.min(max, startWidth)));

    const move = (ev: globalThis.PointerEvent) => {
      onResize(Math.max(min, Math.min(max, startWidth + sign * (ev.clientX - startX))));
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
      document.body.classList.remove('is-resizing');
      handle.classList.remove('is-active');
      endDrag.current = null;
    };
    endDrag.current = up;
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      onReset();
      return;
    }
    const m = measure(e.currentTarget);
    if (!m) return;
    const sign = target === 'after' ? -1 : 1;
    const step = e.shiftKey ? 80 : 24;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      onResize(Math.max(min, Math.min(m.max, m.width + sign * step)));
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      onResize(Math.max(min, Math.min(m.max, m.width - sign * step)));
    } else if (e.key === 'Home') {
      e.preventDefault();
      onResize(min);
    } else if (e.key === 'End') {
      e.preventDefault();
      onResize(m.max);
    }
  };

  return (
    <div
      className={`pane-resizer cr-focusable${className ? ` ${className}` : ''}`}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-label={`${label}. Use arrow keys to resize, Enter or double-click to reset.`}
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
    />
  );
}
