import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { IconButton, Spinner, Tip, cx } from '@crew/ui';

const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
const CLICK_ZOOM = 2.5;
const ZOOM_STEPS = [1, 1.5, 2, 3, 4, 6, 8];
const DRAG_THRESHOLD = 4;

interface Transform {
  scale: number;
  x: number;
  y: number;
}

interface GestureEventLike extends Event {
  scale: number;
  clientX: number;
  clientY: number;
}

const IDENTITY: Transform = { scale: 1, x: 0, y: 0 };

function clampNum(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function useImageZoom(resetKey: string) {
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const tRef = useRef<Transform>(IDENTITY);
  const [transform, setTransform] = useState<Transform>(IDENTITY);
  const [animate, setAnimate] = useState(false);
  const [dragging, setDragging] = useState(false);

  // Active pointers for 1-finger/mouse drag and 2-finger touch pinch.
  const pointers = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragStart = useRef<{ x: number; y: number; tx: number; ty: number; moved: boolean } | null>(null);
  const pinchStart = useRef<{ dist: number; midX: number; midY: number; t: Transform } | null>(null);
  const didDrag = useRef(false);

  const clamp = useCallback((scale: number, x: number, y: number): Transform => {
    const s = clampNum(scale, MIN_ZOOM, MAX_ZOOM);
    if (s <= 1.01) return IDENTITY;
    const stage = stageRef.current;
    const img = imgRef.current;
    if (!stage || !img) return { scale: s, x, y };
    const pad = 24;
    const midX = img.offsetLeft + img.offsetWidth / 2;
    const midY = img.offsetTop + img.offsetHeight / 2;
    const hw = (img.offsetWidth * s) / 2;
    const hh = (img.offsetHeight * s) / 2;
    const minX = stage.clientWidth - pad - midX - hw;
    const maxX = pad - midX + hw;
    const minY = stage.clientHeight - pad - midY - hh;
    const maxY = pad - midY + hh;
    return {
      scale: s,
      x: minX > maxX ? 0 : clampNum(x, minX, maxX),
      y: minY > maxY ? 0 : clampNum(y, minY, maxY),
    };
  }, []);

  const commit = useCallback((next: Transform, smooth: boolean) => {
    tRef.current = next;
    setAnimate(smooth);
    setTransform(next);
  }, []);

  const restCenter = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return null;
    const rect = stage.getBoundingClientRect();
    const img = imgRef.current;
    if (!img) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    return {
      x: rect.left + img.offsetLeft + img.offsetWidth / 2,
      y: rect.top + img.offsetTop + img.offsetHeight / 2,
    };
  }, []);

  const zoomTo = useCallback(
    (nextScale: number, clientX?: number, clientY?: number, smooth = false) => {
      const cur = tRef.current;
      const target = clampNum(nextScale, MIN_ZOOM, MAX_ZOOM);
      if (target <= 1.01) {
        commit(IDENTITY, smooth);
        return;
      }
      const ratio = target / cur.scale;
      let nx = cur.x * ratio;
      let ny = cur.y * ratio;
      const center = restCenter();
      if (center && clientX !== undefined && clientY !== undefined) {
        const px = clientX - center.x;
        const py = clientY - center.y;
        nx = px - (px - cur.x) * ratio;
        ny = py - (py - cur.y) * ratio;
      }
      commit(clamp(target, nx, ny), smooth);
    },
    [clamp, commit, restCenter],
  );

  const zoomIn = useCallback(() => {
    const cur = tRef.current.scale;
    const next = ZOOM_STEPS.find((s) => s > cur + 0.05) ?? MAX_ZOOM;
    zoomTo(next, undefined, undefined, true);
  }, [zoomTo]);

  const zoomOut = useCallback(() => {
    const cur = tRef.current.scale;
    const prev = [...ZOOM_STEPS].reverse().find((s) => s < cur - 0.05) ?? MIN_ZOOM;
    zoomTo(prev, undefined, undefined, true);
  }, [zoomTo]);

  const reset = useCallback(() => {
    commit(IDENTITY, true);
  }, [commit]);

  const releasePointer = useCallback((pointerId: number) => {
    if (!pointers.current.has(pointerId)) return;
    pointers.current.delete(pointerId);
    if (pointers.current.size === 1 && pinchStart.current) {
      // One finger lifted from a pinch: continue panning smoothly with the remaining finger.
      const remaining = pointers.current.values().next().value;
      if (remaining) {
        const cur = tRef.current;
        dragStart.current = { x: remaining.x, y: remaining.y, tx: cur.x, ty: cur.y, moved: true };
        didDrag.current = true;
      }
    }
    if (pointers.current.size < 2) pinchStart.current = null;
    if (pointers.current.size === 0) {
      dragStart.current = null;
      setDragging(false);
      if (didDrag.current) {
        requestAnimationFrame(() => {
          didDrag.current = false;
        });
      }
    }
  }, []);

  // Reset zoom when switching to a different image.
  useEffect(() => {
    pointers.current.clear();
    dragStart.current = null;
    pinchStart.current = null;
    didDrag.current = false;
    setDragging(false);
    commit(IDENTITY, false);
  }, [resetKey, commit]);

  // Clean up pointers even if released outside the stage before drag capture started.
  useEffect(() => {
    const onGlobalEnd = (e: PointerEvent) => releasePointer(e.pointerId);
    const onBlur = () => {
      if (!pointers.current.size) return;
      pointers.current.clear();
      dragStart.current = null;
      pinchStart.current = null;
      didDrag.current = false;
      setDragging(false);
    };
    window.addEventListener('pointerup', onGlobalEnd);
    window.addEventListener('pointercancel', onGlobalEnd);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointerup', onGlobalEnd);
      window.removeEventListener('pointercancel', onGlobalEnd);
      window.removeEventListener('blur', onBlur);
    };
  }, [releasePointer]);

  // Keep pan within bounds if the window or sidebar resizes while zoomed.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      const cur = tRef.current;
      if (cur.scale <= 1) return;
      const clamped = clamp(cur.scale, cur.x, cur.y);
      if (clamped.x !== cur.x || clamped.y !== cur.y || clamped.scale !== cur.scale) {
        commit(clamped, false);
      }
    });
    ro.observe(stage);
    return () => ro.disconnect();
  }, [clamp, commit]);

  // Trackpad pinch (ctrlKey wheel in Chromium/Electron), Cmd/Ctrl+scroll zoom, and two-finger pan when zoomed.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    const onWheel = (e: WheelEvent) => {
      if (!imgRef.current) return;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const raw = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        const dy = clampNum(raw, -40, 40);
        const factor = Math.exp(-dy * 0.012);
        const next = tRef.current.scale * factor;
        zoomTo(next < 1.02 ? 1 : next, e.clientX, e.clientY, false);
        return;
      }
      if (tRef.current.scale > 1) {
        e.preventDefault();
        const cur = tRef.current;
        const dx = e.deltaMode === 1 ? e.deltaX * 16 : e.deltaX;
        const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        commit(clamp(cur.scale, cur.x - dx, cur.y - dy), false);
      }
    };

    // Safari trackpad pinch fires gesture* events instead of ctrlKey wheel.
    let gestureBase = 1;
    const onGestureStart = (e: Event) => {
      if (!imgRef.current) return;
      e.preventDefault();
      gestureBase = tRef.current.scale;
    };
    const onGestureChange = (e: Event) => {
      if (!imgRef.current) return;
      e.preventDefault();
      const ge = e as GestureEventLike;
      const next = gestureBase * ge.scale;
      zoomTo(next < 1.02 ? 1 : next, ge.clientX, ge.clientY, false);
    };

    stage.addEventListener('wheel', onWheel, { passive: false });
    stage.addEventListener('gesturestart', onGestureStart, { passive: false });
    stage.addEventListener('gesturechange', onGestureChange, { passive: false });
    return () => {
      stage.removeEventListener('wheel', onWheel);
      stage.removeEventListener('gesturestart', onGestureStart);
      stage.removeEventListener('gesturechange', onGestureChange);
    };
  }, [clamp, commit, zoomTo]);

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!imgRef.current) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if ((e.target as HTMLElement | null)?.closest?.('[data-zoom-control], button, a')) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinchStart.current = {
        dist: Math.hypot(b!.x - a!.x, b!.y - a!.y) || 1,
        midX: (a!.x + b!.x) / 2,
        midY: (a!.y + b!.y) / 2,
        t: tRef.current,
      };
      dragStart.current = null;
      didDrag.current = true;
      setDragging(true);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if pointer cannot be captured.
      }
      return;
    }

    if (pointers.current.size === 1) {
      didDrag.current = false;
      const cur = tRef.current;
      dragStart.current = { x: e.clientX, y: e.clientY, tx: cur.x, ty: cur.y, moved: false };
    }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(e.pointerId)) return;
    if (e.pointerType === 'mouse' && (e.buttons & 1) === 0) {
      releasePointer(e.pointerId);
      return;
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pointers.current.size === 2 && pinchStart.current) {
      const [a, b] = [...pointers.current.values()];
      const dist = Math.hypot(b!.x - a!.x, b!.y - a!.y) || 1;
      const midX = (a!.x + b!.x) / 2;
      const midY = (a!.y + b!.y) / 2;
      const start = pinchStart.current;
      const nextScale = clampNum(start.t.scale * (dist / start.dist), MIN_ZOOM, MAX_ZOOM);
      const center = restCenter();
      if (center) {
        const startPx = start.midX - center.x;
        const startPy = start.midY - center.y;
        const curPx = midX - center.x;
        const curPy = midY - center.y;
        const ratio = nextScale / start.t.scale;
        const nx = curPx - (startPx - start.t.x) * ratio;
        const ny = curPy - (startPy - start.t.y) * ratio;
        commit(clamp(nextScale, nx, ny), false);
      }
      return;
    }

    const down = dragStart.current;
    if (!down) return;
    const dx = e.clientX - down.x;
    const dy = e.clientY - down.y;
    if (!down.moved && Math.hypot(dx, dy) >= DRAG_THRESHOLD) {
      down.moved = true;
      didDrag.current = true;
      if (tRef.current.scale > 1) {
        setDragging(true);
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // Ignore if pointer cannot be captured.
        }
      }
    }
    const cur = tRef.current;
    if (down.moved && cur.scale > 1) {
      commit(clamp(cur.scale, down.tx + dx, down.ty + dy), false);
    }
  };

  const endPointer = (e: ReactPointerEvent<HTMLDivElement>) => releasePointer(e.pointerId);

  const onImageClick = (e: React.MouseEvent<HTMLImageElement>) => {
    e.stopPropagation();
    if (didDrag.current || e.detail > 1) return;
    if (tRef.current.scale <= 1) {
      zoomTo(CLICK_ZOOM, e.clientX, e.clientY, true);
    } else {
      reset();
    }
  };

  const zoomed = transform.scale > 1;
  const imgStyle: CSSProperties = {
    transform: zoomed ? `translate3d(${transform.x}px, ${transform.y}px, 0) scale(${transform.scale})` : undefined,
    transition: animate ? 'transform var(--cr-duration-medium) var(--cr-easing)' : 'none',
  };

  return {
    stageRef,
    imgRef,
    tRef,
    scale: transform.scale,
    zoomed,
    dragging,
    didDrag,
    imgStyle,
    zoomIn,
    zoomOut,
    reset,
    zoomTo,
    stageProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp: endPointer,
      onPointerCancel: endPointer,
    },
    onImageClick,
  };
}

function ZoomControls({
  scale,
  disabled,
  onZoomOut,
  onZoomIn,
  onToggleZoom,
  onExpand,
  expandRef,
  className,
}: {
  scale: number;
  disabled?: boolean;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onToggleZoom: () => void;
  onExpand?: () => void;
  expandRef?: RefObject<HTMLButtonElement | null>;
  className?: string;
}) {
  const pct = `${Math.round(scale * 100)}%`;
  const zoomed = scale > 1;
  return (
    <div
      className={cx('image-zoom-bar', className)}
      role="group"
      aria-label="Image zoom"
      data-zoom-control=""
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <IconButton icon="minus" size="sm" iconSize={13} label="Zoom out" shortcut="-" tipSide="top" disabled={disabled || scale <= MIN_ZOOM} onClick={onZoomOut} />
      <Tip content={zoomed ? 'Reset zoom' : 'Zoom in'} shortcut={zoomed ? '0' : undefined} side="top">
        <button
          type="button"
          className="image-zoom-bar__pct cr-focusable numeric"
          disabled={disabled}
          aria-label={zoomed ? `Zoom ${pct}, press to reset` : 'Zoom in'}
          onClick={onToggleZoom}
        >
          {pct}
        </button>
      </Tip>
      <IconButton icon="plus" size="sm" iconSize={13} label="Zoom in" shortcut="+" tipSide="top" disabled={disabled || scale >= MAX_ZOOM} onClick={onZoomIn} />
      {onExpand ? (
        <>
          <span className="image-zoom-bar__sep" aria-hidden />
          <IconButton ref={expandRef} icon="expand" size="sm" iconSize={13} label="Full screen" tipSide="top" disabled={disabled} onClick={onExpand} />
        </>
      ) : null}
    </div>
  );
}

/**
 * Inline zoomable & pannable image stage (used in Create's detail view).
 * Click zooms to 250% at the cursor; drag or two-finger scroll pans; pinch or Cmd/Ctrl+scroll
 * zooms smoothly; +, -, 0 and Esc work from the keyboard.
 */
export function ZoomableImageStage({
  src,
  alt,
  resetKey,
  aspectRatio,
  className,
  keyboard = true,
  onExpand,
  expandRef,
}: {
  src: string;
  alt: string;
  resetKey?: string;
  aspectRatio?: string;
  className?: string;
  keyboard?: boolean;
  onExpand?: () => void;
  expandRef?: RefObject<HTMLButtonElement | null>;
}) {
  const z = useImageZoom(resetKey ?? src);

  useEffect(() => {
    if (!keyboard) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (document.querySelector('dialog[open], [role="dialog"], [role="alertdialog"]')) return;
      if ((e.target as HTMLElement | null)?.closest?.('input, textarea, [contenteditable], [role="menu"], [role="listbox"]')) return;
      if (e.key === 'Escape' && z.tRef.current.scale > 1) {
        e.preventDefault();
        e.stopPropagation();
        z.reset();
        return;
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        z.zoomIn();
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        z.zoomOut();
      } else if (e.key === '0' && z.tRef.current.scale > 1) {
        e.preventDefault();
        z.reset();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [keyboard, z.reset, z.zoomIn, z.zoomOut, z.tRef]);

  return (
    <div
      ref={z.stageRef}
      className={cx('image-zoom-stage', className, z.zoomed && 'is-zoomed', z.dragging && 'is-dragging')}
      {...z.stageProps}
    >
      <img
        ref={z.imgRef}
        src={src}
        alt={alt}
        draggable={false}
        className="image-zoom-stage__img"
        style={{ ...(aspectRatio ? { aspectRatio } : undefined), ...z.imgStyle }}
        onClick={z.onImageClick}
      />
      <ZoomControls
        scale={z.scale}
        onZoomOut={z.zoomOut}
        onZoomIn={z.zoomIn}
        onToggleZoom={() => (z.zoomed ? z.reset() : z.zoomTo(CLICK_ZOOM, undefined, undefined, true))}
        onExpand={onExpand}
        expandRef={expandRef}
      />
    </div>
  );
}

const OVERLAY = 'dialog[open], [role="dialog"], [role="alertdialog"]';

/**
 * True when keys belong to something other than this lightbox: focus sits in a field, menu or dialog
 * outside it, or another dialog (e.g. the Cmd/Ctrl+K search) was opened on top of it.
 */
function coveredBy(root: HTMLElement, target: EventTarget | null): boolean {
  if (target instanceof Element && !root.contains(target) && target.closest(`${OVERLAY}, [role="menu"], [role="listbox"], input, textarea, [contenteditable]`)) {
    return true;
  }
  return [...document.querySelectorAll(OVERLAY)].some(
    (el) => !root.contains(el) && !el.contains(root) && Boolean(root.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING),
  );
}

/**
 * Full-window zoomable image lightbox. Escape resets zoom first, then closes.
 * Accepts an optional `src` so stepping to an uncached image keeps the dialog mounted while loading.
 */
export function ImageLightbox({
  src,
  alt,
  resetKey,
  onClose,
  onPrev,
  onNext,
  footer,
  className,
}: {
  src?: string;
  alt: string;
  resetKey?: string;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  footer?: ReactNode;
  className?: string;
}) {
  const z = useImageZoom(resetKey ?? src ?? '');
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const callbacks = useRef({ onClose, onPrev, onNext, hasSrc: Boolean(src) });
  callbacks.current = { onClose, onPrev, onNext, hasSrc: Boolean(src) };

  useEffect(() => {
    closeBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      const root = dialogRef.current;
      if (!root || coveredBy(root, e.target)) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (z.tRef.current.scale > 1) z.reset();
        else callbacks.current.onClose();
        return;
      }
      if (e.key === 'Tab') {
        const focusable = [...root.querySelectorAll<HTMLElement>('button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])')];
        if (!focusable.length) return;
        e.preventDefault();
        const i = focusable.indexOf(document.activeElement as HTMLElement);
        const next = e.shiftKey ? (i <= 0 ? focusable.length - 1 : i - 1) : (i + 1) % focusable.length;
        focusable[next]?.focus();
        return;
      }
      if (e.key === 'ArrowLeft' && callbacks.current.onPrev) {
        e.preventDefault();
        e.stopPropagation();
        callbacks.current.onPrev();
        return;
      }
      if (e.key === 'ArrowRight' && callbacks.current.onNext) {
        e.preventDefault();
        e.stopPropagation();
        callbacks.current.onNext();
        return;
      }
      if (!callbacks.current.hasSrc || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        e.stopPropagation();
        z.zoomIn();
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        e.stopPropagation();
        z.zoomOut();
      } else if (e.key === '0' && z.tRef.current.scale > 1) {
        e.preventDefault();
        e.stopPropagation();
        z.reset();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [z.reset, z.zoomIn, z.zoomOut, z.tRef]);

  return createPortal(
    <div
      ref={dialogRef}
      className={cx('image-lightbox image-lightbox--zoom', className, z.zoomed && 'is-zoomed', z.dragging && 'is-dragging')}
      role="dialog"
      aria-modal="true"
      aria-label={alt}
      onClick={(e) => {
        if (z.didDrag.current) return;
        if (e.target === e.currentTarget || e.target === z.stageRef.current) onClose();
      }}
    >
      <IconButton
        ref={closeBtn}
        icon="close"
        label="Close image"
        shortcut="escape"
        className="image-lightbox__close"
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
      />
      <div ref={z.stageRef} className="image-lightbox__viewport" {...z.stageProps}>
        {onPrev ? (
          <IconButton
            icon="chevronLeft"
            label="Previous image"
            className="image-lightbox__nav image-lightbox__nav--prev"
            onClick={(e) => {
              e.stopPropagation();
              onPrev();
            }}
          />
        ) : null}
        {onNext ? (
          <IconButton
            icon="chevronRight"
            label="Next image"
            className="image-lightbox__nav image-lightbox__nav--next"
            onClick={(e) => {
              e.stopPropagation();
              onNext();
            }}
          />
        ) : null}
        {src ? (
          <img
            ref={z.imgRef}
            src={src}
            alt={alt}
            draggable={false}
            className="image-zoom-stage__img"
            style={z.imgStyle}
            onClick={z.onImageClick}
          />
        ) : (
          <Spinner size={14} label="Loading" />
        )}
      </div>
      <div className="image-lightbox__dock" data-zoom-control="" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
        <ZoomControls
          scale={z.scale}
          disabled={!src}
          onZoomOut={z.zoomOut}
          onZoomIn={z.zoomIn}
          onToggleZoom={() => (z.zoomed ? z.reset() : z.zoomTo(CLICK_ZOOM, undefined, undefined, true))}
          className="image-zoom-bar--docked"
        />
        {footer}
      </div>
    </div>,
    document.body,
  );
}
