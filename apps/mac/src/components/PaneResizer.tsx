import { useEffect, useRef, type KeyboardEvent, type PointerEvent } from 'react';

/**
 * A drag handle between two panes, like T3 Code's (col-resize cursor, a 1px
 * line on hover). It sizes the pane before it (`target="before"`) or after
 * it (`target="after"`, e.g. the chat beside a doc).
 * Double-click or Enter resets to the default split; arrow keys resize by keyboard.
 */
export function PaneResizer({
  target,
  label,
  min,
  minOther,
  onResize,
  onReset,
}: {
  target: 'before' | 'after';
  label: string;
  /** Smallest width of the sized pane. */
  min: number;
  /** Smallest width left for the other pane. */
  minOther: number;
  onResize: (width: number) => void;
  onReset: () => void;
}) {
  // A drag in progress when the handle goes away (the pane it sizes was closed) still ends.
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);

  const measure = (handle: HTMLElement) => {
    const pane = (target === 'after' ? handle.nextElementSibling : handle.previousElementSibling) as HTMLElement | null;
    const panes = handle.parentElement;
    if (!pane || !panes) return null;
    const width = pane.getBoundingClientRect().width;
    const gap = parseFloat(getComputedStyle(panes).columnGap) || 0;
    const max = Math.max(min, panes.getBoundingClientRect().width - minOther - gap);
    return { width, max };
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const handle = e.currentTarget;
    const m = measure(handle);
    if (!m) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startWidth = m.width;
    const max = m.max;
    const sign = target === 'after' ? -1 : 1;
    document.body.classList.add('is-resizing');
    handle.classList.add('is-active');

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
      className="pane-resizer cr-focusable"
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
