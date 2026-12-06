// A design's page: its frames on an endless artboard, placed
// free-form. Frames can be dragged anywhere (several at once, snapping to each other), nudged,
// duplicated, deleted and tidied back into rows; their text and photos are edited inside them.
//
// What a press on a frame does (as in Figma):
// - Pressed and dragged (3px or more): the frame moves, with every other selected frame.
// - Pressed and let go on a frame that was not selected: it is selected (Shift adds or removes it).
// - Pressed and let go on the one selected frame: the text block or photo under the pointer is
//   selected inside it (the toolbar shows). Double-click goes straight to editing the text, or to
//   replacing the photo.
// - On the empty artboard: a drag draws a marquee; a click clears the selection. Space, the middle
//   button, or two fingers pan; pinch or ⌘ + scroll zoom.

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import type { DesignFrame, DesignKit, DesignKitChoice, DesignResponse, MediaItem, Pin } from '@crew/protocol';
import { ActionMenu, Button, Icon, IconButton, Panel, PanelHeader, Spinner, Text, Tip, cx, toast, type ActionMenuItem } from '@crew/ui';
import { navigate, pinFile, useApp } from '../store';
import { mediaBlob } from '../media';
import {
  closeDesign,
  commitStep,
  designFileUrl,
  duplicateFrames,
  fileUrls,
  frameCount,
  historyOf,
  renameDesign,
  replayStep,
  uploadDesignAsset,
  useDesigns,
  DESIGNS_NEED_UPDATE,
} from '../designs';
import {
  SNAP_PX,
  ZOOM_STEP,
  DesignViews,
  boundsOf,
  canvasFrameDocument,
  designFileRefs,
  clampCoord,
  isArtboardKeyTarget,
  colorChoice,
  customFontLabel,
  fitView,
  fontChoiceAt,
  fontStyles,
  gridBackground,
  gridOverlay,
  gridShown,
  rememberGrid,
  frameAt,
  frameHtml,
  isNearView,
  isPhoto,
  marqueeHits,
  nearestChoice,
  normalizeBox,
  selectableAt,
  snapMove,
  tidyLayout,
  toWorld,
  zoomAt,
  type Box,
  type FrameState,
  type Guide,
  type HistoryStep,
  type View,
  toolbarBelow,
} from '../design-canvas';
import { MissingFilesError, exportFrames, leftOutNote } from '../design-export';
import { BoardNamePopover } from './Boards';
import { AttachMediaPicker } from './MediaPicker';
import { useDesignFiles } from './Designs';
import { isModKey } from './common';

/** Inside a frame: the text block or photo picked, and whether its text is being typed in. */
interface Inner {
  key: string;
  element: HTMLElement;
  editing: boolean;
}

type Drag =
  | { kind: 'pan'; x: number; y: number; moved: boolean }
  | {
      kind: 'move';
      start: { x: number; y: number };
      origins: Map<string, { x: number; y: number }>;
      box: Box;
      others: Box[];
      moved: boolean;
      /** The frame pressed, and whether it was the only one selected before (a click then goes inside). */
      key: string;
      wasAlone: boolean;
      client: { x: number; y: number };
    }
  | { kind: 'marquee'; start: { x: number; y: number }; additive: Set<string> };

/** Where each design was left on screen, kept on this device (design-canvas.ts). */
const views = new DesignViews(typeof localStorage === 'undefined' ? null : localStorage);
if (typeof window !== 'undefined') window.addEventListener('pagehide', () => views.flush());

/** Fields a frame took and gives back, for the history. */
const pick = (f: DesignFrame, fields: (keyof FrameState)[]): FrameState => {
  const out: FrameState = { key: f.key };
  for (const k of fields) if (k !== 'key' && k !== 'frame') (out as unknown as Record<string, unknown>)[k] = f[k as keyof DesignFrame];
  return out;
};

/** Keeps the pointer's moves coming while it is held, also outside the artboard. */
function capture(e: ReactPointerEvent<HTMLElement>): void {
  try {
    e.currentTarget.setPointerCapture(e.pointerId);
  } catch {
    /* a pointer the browser no longer knows (it was let go): nothing to keep */
  }
}

/** Typing goes there: keys are for that field, not for the artboard. */
const isField = (t: EventTarget | null) => Boolean((t as Element | null)?.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])'));
/** A dialog, menu or popover handles its own keys. */
const overlayOpen = () =>
  Boolean(
    document.querySelector(
      '[role="dialog"], [role="alertdialog"], [data-slot="menu-content"][data-open], [data-slot="popover-content"][data-open], [data-slot="select-content"][data-open], .app.nav-open',
    ),
  );

export function DesignCanvas({ design, chatShown, onToggleChat, threadTitle }: { design: DesignResponse; chatShown: boolean; onToggleChat: () => void; threadTitle: string }) {
  const id = design.id;
  const frames = design.frames;
  const kit = design.kit;
  const saving = useDesigns((s) => s.saving > 0);
  const viewportRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const view = useRef<View>(views.get(id) ?? { x: 64, y: 72, zoom: 1 });
  const iframes = useRef(new Map<string, HTMLIFrameElement>());
  /** The html each frame's iframe holds now (its page, or the owner's edits in it). */
  const shown = useRef(new Map<string, string>());
  const [zoom, setZoom] = useState(view.current.zoom);
  const [near, setNear] = useState<ReadonlySet<string>>(() => new Set());
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [inner, setInner] = useState<Inner | null>(null);
  const innerRef = useRef(inner);
  innerRef.current = inner;
  const editStart = useRef<{ html: string } | null>(null);
  const drag = useRef<Drag | null>(null);
  const [moveBy, setMoveBy] = useState<{ dx: number; dy: number } | null>(null);
  const [guides, setGuides] = useState<Guide[]>([]);
  const [marquee, setMarquee] = useState<Box | null>(null);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [renamingFrame, setRenamingFrame] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [exporting, setExporting] = useState(false);
  // The kit's column grid over every frame, as the owner left it on this device.
  const [gridOn, setGridOn] = useState(() => gridShown(typeof localStorage === 'undefined' ? null : localStorage));
  const hasGrid = Boolean(kit.grid?.breakpoints.length);
  const toggleGrid = useCallback(() => {
    setGridOn((on) => {
      rememberGrid(typeof localStorage === 'undefined' ? null : localStorage, !on);
      return !on;
    });
  }, []);
  const [, setMeasure] = useState(0);
  const remeasure = useCallback(() => setMeasure((n) => n + 1), []);
  const titleButton = useRef<HTMLButtonElement>(null);
  const history = historyOf(id);
  const framesRef = useRef(frames);
  framesRef.current = frames;
  const byKey = useMemo(() => new Map(frames.map((f) => [f.key, f])), [frames]);
  const files = useDesignFiles(id, frames.map((f) => f.html), kit);

  // Frames gone from the design (deleted, here or elsewhere) leave the selection.
  useEffect(() => {
    if ([...selected].some((k) => !byKey.has(k))) setSelected(new Set([...selected].filter((k) => byKey.has(k))));
    if (inner && !byKey.has(inner.key)) setInner(null);
  }, [byKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // ---------------------------------------------------------------------------
  // The view: moved by writing the transform, without a render; what is near the viewport follows a frame later.

  const nearFrame = useRef(0);
  const lastCssZoom = useRef(-1);
  const updateNear = useCallback(() => {
    if (nearFrame.current) return;
    nearFrame.current = requestAnimationFrame(() => {
      nearFrame.current = 0;
      const vp = viewportRef.current;
      const world = worldRef.current;
      if (!vp || !world) return;
      const next = view.current;
      const size = { width: vp.clientWidth, height: vp.clientHeight };
      world.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.zoom})`;
      if (next.zoom !== lastCssZoom.current) {
        lastCssZoom.current = next.zoom;
        world.style.setProperty('--zoom', String(next.zoom));
        world.style.setProperty('--inv', String(1 / next.zoom));
        setZoom(next.zoom);
      }
      const visible = new Set(framesRef.current.filter((f) => isNearView(f, next, size)).map((f) => f.key));
      setNear((was) => visible.size === was.size && [...visible].every((key) => was.has(key)) ? was : visible);
    });
  }, []);
  useEffect(() => () => {
    cancelAnimationFrame(nearFrame.current);
    nearFrame.current = 0;
  }, []);

  const applyView = useCallback((next: View) => {
    view.current = next;
    views.set(id, next);
    updateNear();
  }, [id, updateNear]);

  const fit = useCallback(
    (box: Box) => {
      const vp = viewportRef.current;
      if (vp && box.width && box.height) applyView(fitView(box, { width: vp.clientWidth, height: vp.clientHeight }));
    },
    [applyView],
  );
  const fitAll = useCallback(() => fit(boundsOf(framesRef.current)), [fit]);
  const fitSelection = useCallback(() => {
    const sel = framesRef.current.filter((f) => selectedRef.current.has(f.key));
    fit(boundsOf(sel.length ? sel : framesRef.current));
  }, [fit]);
  const zoomBy = useCallback(
    (factor: number) => {
      const vp = viewportRef.current;
      if (vp) applyView(zoomAt(view.current, view.current.zoom * factor, { x: vp.clientWidth / 2, y: vp.clientHeight / 2 }));
    },
    [applyView],
  );
  const zoomTo = useCallback(
    (z: number) => {
      const vp = viewportRef.current;
      if (vp) applyView(zoomAt(view.current, z, { x: vp.clientWidth / 2, y: vp.clientHeight / 2 }));
    },
    [applyView],
  );

  // Opening a design (from the sidebar, ⌘K, a card in a chat) puts the focus on its artboard, where
  // its shortcuts work; the row or the button that opened it keeps none of them.
  useEffect(() => {
    const active = document.activeElement;
    if (!active || active === document.body || !active.closest('.pane-chat-beside, input, textarea, [contenteditable="true"]')) viewportRef.current?.focus({ preventScroll: true });
  }, [id]);

  // The chat beside it closed: the focus it had (its close button, as the pane goes) comes back to the artboard.
  useEffect(() => {
    const active = document.activeElement;
    if (!chatShown && (!active || active === document.body || active.closest('.pane-chat-beside'))) viewportRef.current?.focus({ preventScroll: true });
  }, [chatShown]);

  /** Where the owner last pressed, anywhere in the window: keys with the focus on the page go to the artboard only after a press on it. */
  const lastPress = useRef<Element | null>(null);
  useEffect(() => {
    const onPress = (e: PointerEvent) => {
      lastPress.current = e.target instanceof Element ? e.target : null;
    };
    document.addEventListener('pointerdown', onPress, true);
    return () => document.removeEventListener('pointerdown', onPress, true);
  }, []);

  // First open: everything in view (a design seen before this session opens where it was left).
  const fitted = useRef(views.has(id));
  useLayoutEffect(() => {
    if (!fitted.current && frames.length) {
      fitted.current = true;
      fitAll();
    } else applyView(view.current);
  }, [frames.length > 0]); // eslint-disable-line react-hooks/exhaustive-deps
  // New frames (an agent pushed) and a resized viewport (the chat opened) may bring frames near.
  useEffect(updateNear, [frames, updateNear]);
  useEffect(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    const ro = new ResizeObserver(updateNear);
    ro.observe(vp);
    return () => ro.disconnect();
  }, [updateNear]);

  // Scroll and two fingers pan; pinch (ctrl) or ⌘ + scroll zoom around the pointer.
  useEffect(() => {
    const vp = viewportRef.current!;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const v = view.current;
      if (e.ctrlKey || e.metaKey) {
        const r = vp.getBoundingClientRect();
        applyView(zoomAt(v, v.zoom * Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), { x: e.clientX - r.left, y: e.clientY - r.top }));
      } else applyView({ ...v, x: v.x - e.deltaX, y: v.y - e.deltaY });
    };
    vp.addEventListener('wheel', onWheel, { passive: false });
    return () => vp.removeEventListener('wheel', onWheel);
  }, [applyView]);

  // ---------------------------------------------------------------------------
  // Changes, through the history

  /** Makes a change and keeps it for ⌘Z (designs.ts saves it, and ties the step to what its save wrote). */
  const commit = useCallback(
    (step: HistoryStep) => {
      void commitStep(id, step);
    },
    [id],
  );

  const replay = useCallback(
    (back: boolean) => {
      commitEditingRef.current();
      if (!(back ? history.canUndo : history.canRedo)) return;
      setInner(null);
      void replayStep(id, back);
    },
    [history, id],
  );

  /** The owner changed a frame's page (text, style, photo): kept, saved, undoable. */
  const savePage = useCallback(
    (key: string, before: string, label: string) => {
      const doc = iframes.current.get(key)?.contentDocument;
      if (!doc?.body) return;
      const html = frameHtml(doc, fileUrls);
      if (html === before) return;
      shown.current.set(key, html);
      commit({ label, before: [{ key, html: before }], after: [{ key, html }] });
    },
    [commit],
  );

  const commitEditing = useCallback(() => {
    const cur = innerRef.current;
    if (!cur?.editing) return;
    const doc = cur.element.ownerDocument;
    cur.element.removeAttribute('contenteditable');
    doc.getSelection()?.removeAllRanges();
    // Shortcuts listen on the app's window, not inside the frame.
    viewportRef.current?.focus({ preventScroll: true });
    const start = editStart.current;
    editStart.current = null;
    if (start) savePage(cur.key, start.html, 'Edit text');
    setInner(cur.element.isConnected ? { ...cur, editing: false } : null);
  }, [savePage]);
  const commitEditingRef = useRef(commitEditing);
  commitEditingRef.current = commitEditing;

  const moveFrames = useCallback(
    (to: Map<string, { x: number; y: number }>, label: string) => {
      const before: FrameState[] = [];
      const after: FrameState[] = [];
      for (const [key, p] of to) {
        const f = byKey.get(key);
        if (!f || (f.x === p.x && f.y === p.y)) continue;
        // Kept on the artboard: the conductor takes no place past DESIGN_LIMITS.coord.
        const x = clampCoord(p.x);
        const y = clampCoord(p.y);
        if (f.x === x && f.y === y) continue;
        before.push({ key, x: f.x, y: f.y });
        after.push({ key, x, y });
      }
      if (after.length) commit({ label, before, after });
    },
    [byKey, commit],
  );

  const deleteSelected = useCallback(() => {
    const gone = frames.filter((f) => selectedRef.current.has(f.key));
    if (!gone.length) return;
    commit({ label: 'Delete', before: gone.map((f) => ({ key: f.key, frame: f })), after: gone.map((f) => ({ key: f.key, frame: null })) });
    setSelected(new Set());
    setInner(null);
    toast({
      title: gone.length === 1 ? `Deleted ${gone[0]!.title}` : `Deleted ${gone.length} frames`,
      action: { label: 'Undo', onAction: () => replay(true) },
    });
  }, [commit, frames, replay]);

  const duplicateSelected = useCallback(async () => {
    // Undo takes the copies off again (while no one changed them); redo puts them back as they were made.
    const made = await duplicateFrames(id, [...selectedRef.current]);
    if (made.length) setSelected(new Set(made));
  }, [id]);

  const tidy = useCallback(() => {
    moveFrames(tidyLayout(frames), 'Tidy up');
    requestAnimationFrame(() => requestAnimationFrame(fitAll));
  }, [fitAll, frames, moveFrames]);

  const renameFrame = useCallback(
    (key: string, title: string) => {
      const f = byKey.get(key);
      const next = title.trim().slice(0, 120);
      if (!f || !next || next === f.title) return;
      commit({ label: 'Rename', before: [pick(f, ['title'])], after: [{ key, title: next }] });
    },
    [byKey, commit],
  );

  const doExport = useCallback(
    async (keys: string[], anyway = false) => {
      commitEditingRef.current();
      const list = keys.map((k) => framesRef.current.find((f) => f.key === k)).filter((f): f is DesignFrame => Boolean(f));
      if (!list.length) return;
      setExporting(true);
      // A frame whose web image is gone: exported without it only when the owner says so.
      const anywayAction = (again: string[]) => ({ label: 'Export anyway', onAction: () => void doExportRef.current(again, true) });
      try {
        const left = await exportFrames(id, design.title, list, kit, { anyway });
        if (left.length) {
          const { again, ...note } = leftOutNote(left, list.map((f) => f.key));
          toast({ ...note, action: anywayAction(again) });
        }
      } catch (err) {
        const missing = err instanceof MissingFilesError;
        toast.error({ title: 'Could not export', description: (err as Error).message, ...(missing ? { action: anywayAction(keys) } : {}) });
      } finally {
        setExporting(false);
      }
    },
    [design.title, id, kit],
  );
  const doExportRef = useRef(doExport);
  doExportRef.current = doExport;

  /**
   * Where focus goes as a menu or popover of the design's header closes: the artboard, so its keys
   * work at once (back on the trigger, Space would press it again instead of panning).
   */
  const artboardFocus = useCallback(() => viewportRef.current, []);

  // ---------------------------------------------------------------------------
  // Keys

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isField(e.target) || overlayOpen()) return;
      // Every artboard shortcut only with the focus on the design (or nowhere): ⌘Z, ⌘A, ⌘D or a
      // Backspace in the sidebar, a menu, a toast or the chat beside it is theirs, not the artboard's.
      // Opening a design puts the focus on its artboard, so they work from the start.
      if (!isArtboardKeyTarget(e.target, document, lastPress.current)) return;
      const mod = isModKey(e);
      const key = e.key.toLowerCase();
      const sel = selectedRef.current;
      if (e.code === 'Space' && !mod && !(e.target as Element | null)?.closest?.('button, a, [role="button"]')) {
        e.preventDefault();
        setSpaceHeld(true);
        return;
      }
      if (e.key === 'Escape') {
        if (innerRef.current?.editing) commitEditingRef.current();
        else if (innerRef.current) setInner(null);
        else if (sel.size) setSelected(new Set());
        else return;
        e.preventDefault();
        return;
      }
      if (mod && key === 'z') {
        e.preventDefault();
        replay(!e.shiftKey);
        return;
      }
      if (mod && !e.shiftKey && key === 'a') {
        e.preventDefault();
        setInner(null);
        setSelected(new Set(framesRef.current.map((f) => f.key)));
        return;
      }
      if (mod && !e.shiftKey && key === 'd') {
        e.preventDefault();
        if (sel.size && !e.repeat) void duplicateSelected();
        return;
      }
      if (mod && (e.key === '=' || e.key === '+')) {
        e.preventDefault();
        zoomBy(ZOOM_STEP);
        return;
      }
      if (mod && e.key === '-') {
        e.preventDefault();
        zoomBy(1 / ZOOM_STEP);
        return;
      }
      if (mod && e.key === '0') {
        e.preventDefault();
        zoomTo(1);
        return;
      }
      if (e.shiftKey && e.code === 'Digit1') {
        e.preventDefault();
        fitAll();
        return;
      }
      if (e.shiftKey && e.code === 'Digit2') {
        e.preventDefault();
        fitSelection();
        return;
      }
      if (key === 'g' && !mod && !e.altKey && !e.shiftKey) {
        if (!hasGrid) return;
        e.preventDefault();
        if (!e.repeat) toggleGrid();
        return;
      }
      if ((e.key === 'Delete' || e.key === 'Backspace') && sel.size && !innerRef.current) {
        e.preventDefault();
        deleteSelected();
        return;
      }
      const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (step && sel.size && !mod) {
        e.preventDefault();
        const by = e.shiftKey ? 10 : 1;
        moveFrames(new Map([...sel].flatMap((k) => (byKey.get(k) ? [[k, { x: byKey.get(k)!.x + step[0]! * by, y: byKey.get(k)!.y + step[1]! * by }] as const] : []))), 'Nudge');
      }
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpaceHeld(false);
    };
    const onBlur = () => setSpaceHeld(false);
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [byKey, deleteSelected, duplicateSelected, fitAll, fitSelection, hasGrid, moveFrames, replay, toggleGrid, zoomBy, zoomTo]);

  // Typing in a frame: Escape commits, Enter is a line break, a press outside the text commits too.
  useEffect(() => {
    const element = inner?.editing ? inner.element : null;
    if (!element || !inner) return;
    const doc = element.ownerDocument;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        commitEditingRef.current();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        doc.execCommand('insertLineBreak');
      } else if (isModKey(e) && e.key.toLowerCase() === 'z') {
        // The frame's own undo would fight the design's. ⌘Z takes back this edit as a whole (it is
        // saved as one step, then undone); with nothing typed yet there is nothing of the text to
        // undo, and an older step (a move) must not change under the owner's cursor. Nothing to redo
        // while typing either.
        e.preventDefault();
        const start = editStart.current;
        if (e.shiftKey || !start || frameHtml(doc, fileUrls) === start.html) return;
        commitEditingRef.current();
        replay(true);
      } else if (isModKey(e) && (e.key === '=' || e.key === '+' || e.key === '-' || e.key === '0')) {
        // Keys inside the frame never reach the app's window: left alone, the View menu would zoom the whole app.
        e.preventDefault();
        if (e.key === '0') zoomTo(1);
        else zoomBy(e.key === '-' ? 1 / ZOOM_STEP : ZOOM_STEP);
      }
    };
    const onInput = () => remeasure();
    // Words only: a pasted image or styled html would bring this device's addresses or foreign styles into the frame.
    const onPaste = (e: ClipboardEvent) => {
      e.preventDefault();
      const text = e.clipboardData?.getData('text/plain');
      if (text) doc.execCommand('insertText', false, text);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (element.contains(e.target as Node)) return;
      commitEditingRef.current();
      const next = selectableAt(doc, e.clientX, e.clientY);
      setInner(next ? { key: inner.key, element: next, editing: false } : null);
    };
    doc.addEventListener('keydown', onKeyDown);
    doc.addEventListener('input', onInput);
    doc.addEventListener('paste', onPaste);
    doc.addEventListener('pointerdown', onPointerDown);
    return () => {
      doc.removeEventListener('keydown', onKeyDown);
      doc.removeEventListener('input', onInput);
      doc.removeEventListener('paste', onPaste);
      doc.removeEventListener('pointerdown', onPointerDown);
    };
  }, [inner, remeasure, replay, zoomBy, zoomTo]);

  // ---------------------------------------------------------------------------
  // Pointer

  const worldPoint = (e: { clientX: number; clientY: number }) => {
    const r = viewportRef.current!.getBoundingClientRect();
    return toWorld(view.current, { x: e.clientX - r.left, y: e.clientY - r.top });
  };

  const hitInside = (key: string, clientX: number, clientY: number) => {
    const iframe = iframes.current.get(key);
    const doc = iframe?.contentDocument;
    if (!iframe || !doc?.body) return null;
    const r = iframe.getBoundingClientRect();
    const x = (clientX - r.left) / view.current.zoom;
    const y = (clientY - r.top) / view.current.zoom;
    return { doc, x, y, element: selectableAt(doc, x, y) };
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    const target = e.target as Element;
    if (target.closest('[data-design-ui]')) return;
    if (innerRef.current?.editing) commitEditingRef.current();
    viewportRef.current?.focus({ preventScroll: true });
    const frameEl = target.closest<HTMLElement>('[data-frame]');
    if (e.button === 1 || spaceHeld) {
      e.preventDefault();
      drag.current = { kind: 'pan', x: e.clientX, y: e.clientY, moved: false };
      capture(e);
      return;
    }
    if (e.button !== 0) return;
    const at = worldPoint(e);
    const key = frameEl?.dataset.frame ?? frameAt(at, framesRef.current);
    if (!key) {
      drag.current = { kind: 'marquee', start: at, additive: e.shiftKey ? new Set(selectedRef.current) : new Set() };
      capture(e);
      return;
    }
    let sel: Set<string> | ReadonlySet<string> = selectedRef.current;
    const wasAlone = sel.size === 1 && sel.has(key);
    if (e.shiftKey) {
      const next = new Set(sel);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      sel = next;
      setSelected(next);
      setInner(null);
    } else if (!sel.has(key)) {
      sel = new Set([key]);
      setSelected(sel);
      setInner(null);
    }
    if (!sel.has(key)) return;
    const moving = framesRef.current.filter((f) => sel.has(f.key));
    drag.current = {
      kind: 'move',
      start: at,
      origins: new Map(moving.map((f) => [f.key, { x: f.x, y: f.y }])),
      box: boundsOf(moving),
      others: framesRef.current.filter((f) => !sel.has(f.key)),
      moved: false,
      key,
      wasAlone: wasAlone && !e.shiftKey,
      client: { x: e.clientX, y: e.clientY },
    };
    capture(e);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    if (d.kind === 'pan') {
      const dx = e.clientX - d.x;
      const dy = e.clientY - d.y;
      if (!d.moved && Math.hypot(dx, dy) < 3) return;
      drag.current = { ...d, x: e.clientX, y: e.clientY, moved: true };
      applyView({ ...view.current, x: view.current.x + dx, y: view.current.y + dy });
      return;
    }
    const at = worldPoint(e);
    if (d.kind === 'marquee') {
      const rect = { x: d.start.x, y: d.start.y, width: at.x - d.start.x, height: at.y - d.start.y };
      if (Math.hypot(rect.width, rect.height) * view.current.zoom < 3 && !marquee) return;
      setMarquee(normalizeBox(rect));
      const hits = marqueeHits(rect, framesRef.current);
      setSelected(new Set([...d.additive, ...hits]));
      setInner(null);
      return;
    }
    if (!d.moved && Math.hypot(e.clientX - d.client.x, e.clientY - d.client.y) < 3) return;
    d.moved = true;
    let dx = at.x - d.start.x;
    let dy = at.y - d.start.y;
    // Snapping to the other frames' edges and centres; ⌘ held moves freely.
    if (!e.metaKey) {
      const s = snapMove(d.box, dx, dy, d.others, SNAP_PX / view.current.zoom);
      dx = s.dx;
      dy = s.dy;
      setGuides(s.guides);
    } else setGuides([]);
    setMoveBy({ dx, dy });
  };

  const onPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    if (d.kind === 'marquee') {
      if (!marquee) {
        setSelected(d.additive);
        setInner(null);
      }
      setMarquee(null);
      return;
    }
    if (d.kind !== 'move') return;
    if (d.moved && moveBy) {
      moveFrames(new Map([...d.origins].map(([k, o]) => [k, { x: o.x + moveBy.dx, y: o.y + moveBy.dy }])), d.origins.size > 1 ? 'Move frames' : 'Move');
    } else if (!d.moved && d.wasAlone) {
      // The second press on a selected frame goes inside it.
      const hit = hitInside(d.key, e.clientX, e.clientY);
      setInner(hit?.element ? { key: d.key, element: hit.element, editing: false } : null);
    }
    setMoveBy(null);
    setGuides([]);
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    // The press captured the pointer on the viewport, so the double-click is aimed at the viewport:
    // what is really under the pointer says which frame, label or toolbar it was.
    const target = document.elementFromPoint(e.clientX, e.clientY) ?? (e.target as Element);
    if (target.closest('[data-design-ui]')) return;
    const key = target.closest<HTMLElement>('[data-frame]')?.dataset.frame ?? frameAt(worldPoint(e), framesRef.current);
    if (!key) return;
    if (target.closest('[data-design-label]')) {
      setRenamingFrame(key);
      return;
    }
    const hit = hitInside(key, e.clientX, e.clientY);
    if (!hit?.element) return;
    setSelected(new Set([key]));
    if (isPhoto(hit.element)) {
      setInner({ key, element: hit.element, editing: false });
      requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-replace-photo]')?.click());
      return;
    }
    const { doc, element } = hit;
    editStart.current = { html: frameHtml(doc, fileUrls) };
    element.contentEditable = 'true';
    setInner({ key, element, editing: true });
    doc.defaultView?.focus();
    element.focus();
    const range = doc.caretRangeFromPoint?.(hit.x, hit.y);
    if (range) {
      doc.getSelection()?.removeAllRanges();
      doc.getSelection()?.addRange(range);
    }
  };

  const onIframe = useCallback((key: string, iframe: HTMLIFrameElement | null) => {
    if (iframe) iframes.current.set(key, iframe);
    else iframes.current.delete(key);
  }, []);

  /**
   * A frame's page loaded again (an agent or a teammate wrote it, or an undo): what was picked inside
   * it is gone. Words the owner was typing in it go with it (theirs is the newer version): said so.
   */
  const onLoad = useCallback((key: string) => {
    const cur = innerRef.current;
    if (cur?.key !== key) return;
    if (cur.editing) {
      const start = editStart.current;
      editStart.current = null;
      let typed = true;
      try {
        typed = !start || frameHtml(cur.element.ownerDocument, fileUrls) !== start.html;
      } catch {
        // The old page is gone already: say it anyway.
      }
      if (typed) toast({ title: 'This frame changed meanwhile', description: `${framesRef.current.find((f) => f.key === key)?.title ?? 'The frame'} shows the newer version. What you were typing in it was not kept.` });
    }
    setInner(null);
  }, []);

  // ---------------------------------------------------------------------------
  // Toolbar changes

  const changeText = useCallback(
    (mutate: (el: HTMLElement) => void) => {
      const cur = innerRef.current;
      if (!cur) return;
      const doc = cur.element.ownerDocument;
      const before = frameHtml(doc, fileUrls);
      mutate(cur.element);
      remeasure();
      // While typing, the whole edit is saved as one when it ends.
      if (cur.editing) return;
      savePage(cur.key, before, 'Style text');
    },
    [remeasure, savePage],
  );

  const replacePhoto = useCallback(
    async (get: () => Promise<Blob>, name: string) => {
      const cur = innerRef.current;
      if (!cur || !isPhoto(cur.element)) return;
      const photo = cur.element;
      try {
        const blob = await get();
        if (!blob.type.startsWith('image/')) throw new Error('That is not an image.');
        const ref = await uploadDesignAsset(id, blob, name);
        const url = await designFileUrl(id, ref, kit.version);
        if (!url || !photo.isConnected) return;
        const doc = photo.ownerDocument;
        const before = frameHtml(doc, fileUrls);
        photo.addEventListener('load', remeasure, { once: true });
        photo.removeAttribute('srcset');
        photo.setAttribute('src', url);
        savePage(cur.key, before, 'Replace photo');
      } catch (err) {
        toast.error({ title: 'Could not replace the photo', description: (err as Error).message });
      }
    },
    [id, kit.version, remeasure, savePage],
  );

  // ---------------------------------------------------------------------------
  // Drawing

  const placed = (f: DesignFrame) => (moveBy && selected.has(f.key) ? { x: f.x + moveBy.dx, y: f.y + moveBy.dy } : { x: f.x, y: f.y });
  const selFrames = frames.filter((f) => selected.has(f.key));
  const selBox = selFrames.length > 1 ? boundsOf(selFrames.map((f) => ({ ...f, ...placed(f) }))) : null;
  const innerFrame = inner ? byKey.get(inner.key) : undefined;
  // Only while its page is the one in the frame: a page loaded again (an agent wrote it) leaves the old element behind.
  const innerEl =
    inner?.element.isConnected && inner.element.ownerDocument.defaultView && iframes.current.get(inner.key)?.contentDocument === inner.element.ownerDocument
      ? inner.element
      : null;
  const innerRect = innerEl?.getBoundingClientRect();
  const innerBox =
    innerFrame && innerRect
      ? { left: innerFrame.x + innerRect.left, top: innerFrame.y + innerRect.top, width: innerRect.width, height: innerRect.height, below: toolbarBelow(innerRect.top, zoom) }
      : null;

  const menu: ActionMenuItem[] = [
    { label: 'Rename', onSelect: () => setRenaming(true) },
    { label: 'Open the thread', onSelect: () => navigate({ name: 'thread', threadId: design.threadId }) },
    ...(design.archivedAt ? [] : [{ label: 'Close design', separated: true, onSelect: () => (closeDesign(id), navigate({ name: 'designs' })) }]),
  ];
  const exportItems: ActionMenuItem[] = [
    ...(selected.size
      ? [{ label: selected.size === 1 ? `${byKey.get([...selected][0]!)?.title ?? 'Frame'} as PNG` : `${selected.size} selected frames as zip`, onSelect: () => void doExport([...selected]) }]
      : []),
    { label: `All ${frames.length} frames as zip`, onSelect: () => void doExport(frames.map((f) => f.key)) },
  ];

  return (
    <Panel as="main" className="pane-main pane-design" aria-label="Design">
      <PanelHeader size="lg">
        {chatShown ? null : (
          <Tip content="Show the design's chat" shortcut="mod+j">
            <Button size="slim" icon="chats" data-chat-toggle="" onClick={onToggleChat}>
              Chat
            </Button>
          </Tip>
        )}
        <span className="board-head">
          <Text variant="headingMd" as="h1" leading="tight" truncate>
            <Tip content="Rename design">
              <button ref={titleButton} type="button" className="thread-title__rename cr-focusable" aria-expanded={renaming} onClick={() => setRenaming(true)}>
                {design.title}
              </button>
            </Tip>
          </Text>
          <BoardNamePopover
            open={renaming}
            onClose={() => {
              setRenaming(false);
              // Back on the artboard (after the popover hands focus to the title), so its keys work at
              // once; not when the owner closed it by going somewhere else.
              requestAnimationFrame(() => {
                const at = document.activeElement;
                if (!at || at === document.body || at === titleButton.current) artboardFocus()?.focus({ preventScroll: true });
              });
            }}
            anchor={titleButton}
            title="Rename design"
            placeholder="Design name"
            action="Save"
            suggest={design.title}
            onDone={(name) => renameDesign(id, name)}
          />
          <span className="board-head__count numeric">{saving ? 'Saving…' : selected.size > 1 ? `${selected.size} of ${frames.length} selected` : frameCount(frames.length)}</span>
        </span>
        <span className="cr-spacer" />
        <span className="design-zoom" role="group" aria-label="Zoom">
          <IconButton icon="minus" label="Zoom out" shortcut="mod+-" iconSize={13} onClick={() => zoomBy(1 / ZOOM_STEP)} />
          <ActionMenu
            label="Zoom"
            finalFocus={artboardFocus}
            items={[
              { label: 'Zoom to fit', shortcut: 'shift+1', onSelect: fitAll },
              { label: 'Zoom to selection', shortcut: 'shift+2', disabled: !selected.size, onSelect: fitSelection },
              { label: '50%', separated: true, onSelect: () => zoomTo(0.5) },
              { label: '100%', shortcut: 'mod+0', onSelect: () => zoomTo(1) },
              { label: '200%', onSelect: () => zoomTo(2) },
            ]}
            trigger={
              <button type="button" className="design-zoom__value numeric cr-focusable">
                {Math.round(zoom * 100)}%
              </button>
            }
          />
          <IconButton icon="plus" label="Zoom in" shortcut="mod+=" iconSize={13} onClick={() => zoomBy(ZOOM_STEP)} />
        </span>
        <Tip content={hasGrid ? "Show the kit's column grid over every frame" : "This team's kit has no grid (design/kit.json \"grid\")"} shortcut={hasGrid ? 'g' : undefined}>
          <Button size="slim" variant="tertiary" className="design-grid-toggle" aria-pressed={hasGrid && gridOn} disabled={!hasGrid} onClick={toggleGrid}>
            Grid
          </Button>
        </Tip>
        <Tip content="Lay frames out in rows again">
          <Button size="slim" variant="tertiary" disabled={frames.length < 2} onClick={tidy}>
            Tidy up
          </Button>
        </Tip>
        <ActionMenu
          label="Export"
          finalFocus={artboardFocus}
          items={exportItems}
          trigger={
            <Button size="slim" icon="download" disabled={!frames.length || exporting}>
              {exporting ? 'Exporting…' : 'Export'}
            </Button>
          }
        />
        <ActionMenu label="Design actions" finalFocus={artboardFocus} items={menu} trigger={<IconButton icon="more" tone="outline" size="md" label="Design actions" />} />
      </PanelHeader>
      <div
        ref={viewportRef}
        className={cx('design-viewport', spaceHeld && 'is-panning', moveBy && 'is-moving')}
        tabIndex={-1}
        aria-label={`Artboard: ${design.title}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={onDoubleClick}
      >
        {frames.length ? null : (
          <div className="design-empty">
            <Text variant="bodyLg" weight="medium">
              No frames yet
            </Text>
            <Text variant="bodySm" tone="secondary">
              {/* A design made from the app has a thread of its own, named like it: "the agent in Summer teaser" reads oddly. */}
              Ask the agent {threadTitle && threadTitle !== design.title ? `in ${threadTitle}` : 'in the chat'} to design something here. New frames appear as they are made.
            </Text>
            {chatShown ? null : (
              <Button size="slim" icon="chats" onClick={onToggleChat}>
                Open the chat
              </Button>
            )}
          </div>
        )}
        <div ref={worldRef} className="design-world">
          {frames.map((f) => {
            const pos = placed(f);
            return (
              <FrameView
                key={f.key}
                frame={f}
                kit={kit}
                files={files}
                x={pos.x}
                y={pos.y}
                drawn={near.has(f.key) || inner?.key === f.key || (moveBy !== null && selected.has(f.key))}
                selected={selected.has(f.key)}
                single={selected.size === 1}
                editing={inner?.key === f.key && inner.editing}
                renaming={renamingFrame === f.key}
                grid={hasGrid && gridOn}
                shown={shown.current}
                onIframe={onIframe}
                onLoad={onLoad}
                onRename={setRenamingFrame}
                onRenamed={renameFrame}
              />
            );
          })}
          {selBox ? <SelectionBox box={selBox} /> : null}
          {guides.map((g, i) => (
            <span
              key={i}
              className="design-guide"
              style={g.axis === 'x' ? { left: g.at, top: g.from, height: g.to - g.from } : { top: g.at, left: g.from, width: g.to - g.from }}
              data-axis={g.axis}
            />
          ))}
          {marquee ? <span className="design-marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.width, height: marquee.height }} /> : null}
          {innerBox ? <span className="design-inner" data-editing={inner?.editing || undefined} style={{ left: innerBox.left, top: innerBox.top, width: innerBox.width, height: innerBox.height }} /> : null}
          {innerBox && innerEl && !isPhoto(innerEl) ? (
            <div className="design-toolbar-at" data-below={innerBox.below || undefined} style={{ left: innerBox.left, top: innerBox.below ? innerBox.top + innerBox.height : innerBox.top }} data-design-ui="">
              <TextToolbar element={innerEl} kit={kit} editing={Boolean(inner?.editing)} onChange={changeText} />
            </div>
          ) : null}
          {innerBox && innerEl && isPhoto(innerEl) ? (
            <div className="design-toolbar-at" data-below={innerBox.below || undefined} style={{ left: innerBox.left, top: innerBox.below ? innerBox.top + innerBox.height : innerBox.top }} data-design-ui="">
              <PhotoToolbar onReplace={(get, name) => void replacePhoto(get, name)} />
            </div>
          ) : null}
        </div>
      </div>
    </Panel>
  );
}

/** Several frames picked: one box around them, with corner handles. */
function SelectionBox({ box }: { box: Box }) {
  return (
    <span className="design-selection" style={{ left: box.x, top: box.y, width: box.width, height: box.height }}>
      <Handles />
    </span>
  );
}

function Handles() {
  return (
    <>
      <i className="design-handle" data-at="nw" />
      <i className="design-handle" data-at="ne" />
      <i className="design-handle" data-at="sw" />
      <i className="design-handle" data-at="se" />
    </>
  );
}

// ---------------------------------------------------------------------------
// One frame

const FrameView = memo(function FrameView({
  frame,
  kit,
  files,
  x,
  y,
  drawn,
  selected,
  single,
  editing,
  renaming,
  grid,
  shown,
  onIframe,
  onLoad,
  onRename,
  onRenamed,
}: {
  frame: DesignFrame;
  kit: DesignKit;
  files: Map<string, string> | null;
  x: number;
  y: number;
  /** Near the view once: its page is drawn (and stays). */
  drawn: boolean;
  selected: boolean;
  /** The only frame selected: its own corner handles. */
  single: boolean;
  editing: boolean;
  renaming: boolean;
  /** The kit's grid is shown over frames. */
  grid: boolean;
  shown: Map<string, string>;
  onIframe: (key: string, iframe: HTMLIFrameElement | null) => void;
  onLoad: (key: string) => void;
  onRename: (key: string | null) => void;
  onRenamed: (key: string, title: string) => void;
}) {
  const iframeRef = useCallback((el: HTMLIFrameElement | null) => onIframe(frame.key, el), [frame.key, onIframe]);
  const handleLoad = useCallback(() => onLoad(frame.key), [frame.key, onLoad]);
  // The page is built again only when the html changed from elsewhere (an agent, an undo, a
  // teammate), a file it names arrived (not while the owner types in it), or the kit changed. The owner's edits are in it already.
  // `rev` counts the builds: an undo can bring back exactly the page the frame was loaded with,
  // while the owner's typing is still in it; a new iframe then shows the page as it should be.
  const [page, setPage] = useState<{ srcDoc: string; missing: string[]; kit: string; rev: number } | null>(null);
  if (!drawn && page) setPage(null);
  const ready = drawn && files !== null;
  const outdated =
    ready &&
    (!page ||
      frame.html !== shown.get(frame.key) ||
      page.kit !== kit.version + kit.css ||
      // A file that arrived late (a web image: fetched after the rest) waits while the owner types
      // in the frame: drawing the page again would take their words with it.
      (!editing && page.missing.length > 0 && page.missing.some((r) => files.has(r))));
  if (outdated) {
    const missing = [...designFileRefs(frame.html), ...designFileRefs(kit.css, 'css')].filter((r) => !files.has(r));
    shown.set(frame.key, frame.html);
    setPage({ srcDoc: canvasFrameDocument(frame, kit, (r) => files.get(r)), missing, kit: kit.version + kit.css, rev: (page?.rev ?? 0) + 1 });
  }
  const label = (
    <div className="design-frame__label" data-design-label="">
      {renaming ? (
        <input
          className="design-frame__rename"
          defaultValue={frame.title}
          autoFocus
          aria-label="Frame name"
          maxLength={120}
          onFocus={(e) => e.currentTarget.select()}
          onPointerDown={(e) => e.stopPropagation()}
          onBlur={(e) => {
            onRenamed(frame.key, e.currentTarget.value);
            onRename(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur();
            if (e.key === 'Escape') {
              e.currentTarget.value = frame.title;
              e.currentTarget.blur();
            }
          }}
        />
      ) : (
        // Double-click renames: the artboard sees it (DesignCanvas onDoubleClick), as the press captured the pointer.
        <span className="design-frame__title" title={`${frame.title} · ${frame.width} × ${frame.height}`}>
          {frame.title}
        </span>
      )}
      {selected ? (
        <span className="design-frame__size numeric">
          {frame.width} × {frame.height}
        </span>
      ) : null}
    </div>
  );
  return (
    <div
      className={cx('design-frame', selected && 'is-selected')}
      data-frame={frame.key}
      style={{ transform: `translate(${x}px, ${y}px)`, width: frame.width, height: frame.height, '--frame-width': frame.width } as CSSProperties}
    >
      {label}
      {drawn && page ? (
        <iframe
          key={page.rev}
          ref={iframeRef}
          className="design-frame__page"
          data-editing={editing || undefined}
          title={frame.title}
          // No scripts ever run in a frame. Same origin, so the canvas can edit its text and the
          // app's blob: URLs for its files load in it.
          sandbox="allow-same-origin"
          srcDoc={page.srcDoc}
          width={frame.width}
          height={frame.height}
          tabIndex={-1}
          onLoad={handleLoad}
        />
      ) : (
        <div className="design-frame__stand-in" />
      )}
      {grid ? <FrameGrid grid={kit.grid} width={frame.width} /> : null}
      {selected && single ? (
        <span className="design-frame__outline">
          <Handles />
        </span>
      ) : selected ? (
        <span className="design-frame__outline design-frame__outline--thin" />
      ) : null}
    </div>
  );
});

/**
 * The kit's column grid over a frame: drawn by the app beside the frame's page, never in it, so no
 * export, save or render has it. The lines are one element (a repeating gradient) at least one
 * screen pixel wide at any zoom; the column numbers sit along the top.
 */
const FrameGrid = memo(function FrameGrid({ grid, width }: { grid: DesignKit['grid']; width: number }) {
  const o = useMemo(() => gridOverlay(grid, width), [grid, width]);
  if (!o) return null;
  return (
    <span
      className="design-grid"
      aria-hidden="true"
      data-gutter={o.gutter ? '' : undefined}
      style={{ left: o.left, width: o.width, background: gridBackground(o), '--grid-color': o.color, '--grid-column': `${o.column}px`, '--grid-gutter': `${o.gutter}px`, '--grid-columns': o.columns } as CSSProperties}
    >
      <span className="design-grid__numbers">
        {Array.from({ length: o.columns }, (_, i) => (
          <span key={i}>{i + 1}</span>
        ))}
      </span>
    </span>
  );
});

// ---------------------------------------------------------------------------
// The text toolbar: font, size and colour from the kit, italic and alignment

const ALIGNS = [
  { value: 'left', label: 'Left' },
  { value: 'center', label: 'Centre' },
  { value: 'right', label: 'Right' },
] as const;

/** What each kit choice measures as inside this frame (a font's family, a size's pixels). */
function measureChoices(doc: Document, prop: 'fontFamily' | 'fontSize', choices: DesignKitChoice[]): string[] {
  if (!doc.defaultView || !doc.body) return choices.map(() => '');
  const probe = doc.createElement('span');
  probe.style.position = 'absolute';
  probe.style.visibility = 'hidden';
  doc.body.appendChild(probe);
  const out = choices.map((c) => {
    probe.style[prop] = c.value;
    return doc.defaultView!.getComputedStyle(probe)[prop];
  });
  probe.remove();
  return out;
}

function TextToolbar({ element, kit, editing, onChange }: { element: HTMLElement; kit: DesignKit; editing: boolean; onChange: (mutate: (el: HTMLElement) => void) => void }) {
  const [colorsOpen, setColorsOpen] = useState(false);
  const doc = element.ownerDocument;
  const style = doc.defaultView!.getComputedStyle(element);
  const fonts = useMemo(() => measureChoices(doc, 'fontFamily', kit.fonts), [doc, kit.fonts]);
  const sizes = useMemo(() => measureChoices(doc, 'fontSize', kit.sizes).map((s) => parseFloat(s)), [doc, kit.sizes]);
  // A kit font by its family, style and weight together: a serif's italic at 300 is not the same choice as its upright.
  const fontAt = fontChoiceAt(style, fonts, kit.fonts);
  const px = parseFloat(style.fontSize);
  const exactSize = sizes.findIndex((s) => Math.abs(s - px) < 0.5);
  const near = nearestChoice(
    px,
    sizes.map((s, i) => ({ choice: i, px: s })),
  );
  const color = colorChoice(style.color, kit.colors);
  const align = style.textAlign === 'start' ? 'left' : style.textAlign;
  useEffect(() => setColorsOpen(false), [element]);
  return (
    <div
      className="design-toolbar"
      role="toolbar"
      aria-label="Text"
      onPointerDown={(e) => e.stopPropagation()}
      // The selection inside the frame stays while the toolbar is used.
      onMouseDown={(e) => {
        if (!(e.target instanceof HTMLSelectElement)) e.preventDefault();
      }}
    >
      {kit.fonts.length ? (
        <select
          className="design-toolbar__select"
          aria-label="Font"
          value={fontAt >= 0 ? String(fontAt) : 'custom'}
          onChange={(e) => {
            const next = kit.fonts[Number(e.target.value)];
            if (next) onChange((el) => Object.assign(el.style, fontStyles(next)));
          }}
        >
          {fontAt < 0 ? (
            <option value="custom" disabled>
              {customFontLabel(style)}
            </option>
          ) : null}
          {kit.fonts.map((f, i) => (
            <option key={f.value} value={i}>
              {f.label}
            </option>
          ))}
        </select>
      ) : null}
      {kit.sizes.length ? (
        <select
          className="design-toolbar__select design-toolbar__size numeric"
          aria-label="Size"
          value={exactSize >= 0 ? String(exactSize) : 'custom'}
          onChange={(e) => {
            const next = kit.sizes[Number(e.target.value)];
            if (next) onChange((el) => (el.style.fontSize = next.value));
          }}
        >
          {exactSize < 0 ? (
            <option value="custom" disabled>
              {Math.round(px)}
              {near !== null ? ` (near ${kit.sizes[near]?.label})` : ''}
            </option>
          ) : null}
          {kit.sizes.map((s, i) => (
            <option key={s.value} value={i}>
              {s.label}
            </option>
          ))}
        </select>
      ) : null}
      {kit.colors.length ? (
        <>
          <span className="design-toolbar__divider" />
          <span className="design-toolbar__colors">
            <button
              type="button"
              className="design-toolbar__button"
              aria-label={`Colour: ${color?.label ?? 'custom'}`}
              aria-expanded={colorsOpen}
              title={color?.label ?? 'Custom colour'}
              onClick={() => setColorsOpen(!colorsOpen)}
            >
              <span className="design-toolbar__swatch" style={{ background: style.color }} />
            </button>
            {colorsOpen ? (
              <span className="design-toolbar__palette" role="listbox" aria-label="Colours">
                {kit.colors.map((c) => (
                  <button
                    type="button"
                    key={c.value}
                    role="option"
                    aria-selected={c.value === color?.value}
                    className="design-toolbar__button"
                    title={c.label}
                    aria-label={c.label}
                    onClick={() => {
                      setColorsOpen(false);
                      onChange((el) => (el.style.color = c.value));
                    }}
                  >
                    <span className="design-toolbar__swatch" style={{ background: c.hex ?? c.value }} />
                  </button>
                ))}
              </span>
            ) : null}
          </span>
        </>
      ) : null}
      <span className="design-toolbar__divider" />
      <button
        type="button"
        className="design-toolbar__button design-toolbar__italic"
        aria-label="Italic for the selected words"
        title={editing ? 'Italic for the selected words' : 'Double-click the text, select words, then Italic'}
        disabled={!editing}
        onClick={() => {
          doc.execCommand('italic');
          onChange(() => undefined);
        }}
      >
        I
      </button>
      {ALIGNS.map((a) => (
        <button
          type="button"
          key={a.value}
          className="design-toolbar__button design-toolbar__text"
          aria-pressed={align === a.value}
          title={`Align ${a.label.toLowerCase()}`}
          onClick={() => onChange((el) => (el.style.textAlign = a.value))}
        >
          {a.label}
        </button>
      ))}
    </div>
  );
}

/** A photo picked: Replace photo, from Create, a board, or the computer. */
function PhotoToolbar({ onReplace }: { onReplace: (get: () => Promise<Blob>, name: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  // A pick closes the picker (it is made again).
  const [round, setRound] = useState(0);
  const [busy, setBusy] = useState(false);
  const run = (get: () => Promise<Blob>, name: string) => {
    setRound((n) => n + 1);
    setBusy(true);
    void Promise.resolve(onReplace(get, name)).finally(() => setTimeout(() => setBusy(false), 300));
  };
  const none = useMemo(() => new Set<string>(), []);
  return (
    <div className="design-toolbar" role="toolbar" aria-label="Photo" onPointerDown={(e) => e.stopPropagation()}>
      <AttachMediaPicker
        key={round}
        side="top"
        trigger={
          <button type="button" className="design-toolbar__button design-toolbar__text" data-replace-photo="" disabled={busy}>
            {busy ? <Spinner size={12} label="Replacing" /> : <Icon name="edit" size={13} />}
            Replace photo
          </button>
        }
        uploadLabel="Upload from computer…"
        selectedKeys={none}
        onUploadClick={() => input.current?.click()}
        onToggleMedia={(item: MediaItem) => run(() => mediaBlob(item.id), `${item.id}.${(item.mime ?? 'image/png').split('/')[1]?.replace('jpeg', 'jpg') ?? 'png'}`)}
        onTogglePin={(boardId: string, pin: Pin) => run(() => pinFile(boardId, pin), pin.name || pin.file)}
      />
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/webp,image/gif"
        hidden
        onChange={(e) => {
          const f = e.currentTarget.files?.[0];
          e.currentTarget.value = '';
          if (f) run(async () => f, f.name);
        }}
      />
    </div>
  );
}

/** The design's page while it loads or when it cannot be opened. */
export function DesignMissing({ error }: { error?: string }) {
  const unsupported = useDesigns((s) => s.unsupported);
  return (
    <Panel as="main" className="pane-main">
      <PanelHeader size="lg" />
      <div className="pane-center">
        {error ? (
          <Text tone="secondary" role="alert">
            {unsupported ? DESIGNS_NEED_UPDATE : `This design could not be opened: ${error}`}
          </Text>
        ) : (
          <Spinner size={14} label="Loading the design" />
        )}
      </div>
    </Panel>
  );
}
