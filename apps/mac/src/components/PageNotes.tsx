// Comments on a web page in the browser tab, the way a designer leaves pins in Figma: press C,
// click a thing (or drag over an area), write a note. The notes collect in a tray and go to the
// thread as one message, each with a crop of the page and where it is ("F3 · desktop · Image").
//
// The page side (outline, pins, crops) is electron/page-notes.cjs; this is the app side: the note
// popover, the tray and the keys. Notes live here, per browser tab, until they are sent.

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Button, Icon, Text, Tip } from '@crew/ui';
import { Popover, PopoverContent } from '@ui-sdk/react/popover';
import { Toggle } from '@ui-sdk/react/toggle';
import { useShortcut } from '@ui-sdk/react/shortcuts';
import { Keys, NoteBar, NotesTray } from './NoteBar';
import { sendMessage, type PageNoteEvent } from '../store';

type Pick = Extract<PageNoteEvent, { type: 'pick' }>;
type Rect = { x: number; y: number; width: number; height: number };

export interface PageNote {
  id: string;
  n: number;
  text: string;
  pick: Pick;
  /** A crop of the page around it (data: URL), once taken. */
  crop: string | null;
  url: string;
}

/** The note being written: a new pick, or a pin clicked to edit its note. */
interface Draft {
  id: string;
  n: number;
  pick: Pick;
  text: string;
  editing: boolean;
}

/** The webview of a browser tab, as far as notes need it. */
interface NotesView extends HTMLElement {
  getWebContentsId(): number;
  getURL(): string;
  getTitle(): string;
}

const host = () => window.crewHost;
/** Crops go along as pictures; a message holds at most 8 files. */
const MAX_CROPS = 8;

/** "F3 · desktop · Image “The Reset”" */
export function whereLabel(pick: Pick): string {
  return [pick.context, pick.label].filter(Boolean).join(' · ');
}

/**
 * The message the notes become. People read the notes; the details an agent needs to find each
 * spot (selector, text, which picture) go in an HTML comment, which the thread does not show.
 */
export function notesMessage(notes: PageNote[], page: { title: string; url: string }, extra: string): string {
  const lines = [`Notes on ${page.title ? `“${page.title}”` : 'the page'} (${page.url}):`, ''];
  for (const note of notes) lines.push(`${note.n}. **${whereLabel(note.pick)}**: ${note.text.trim()}`);
  if (extra.trim()) lines.push('', extra.trim());
  const details = notes.map((note, i) => {
    const parts = [`${note.n}. selector: ${note.pick.selector}`];
    if (note.pick.text && note.pick.kind !== 'Image') parts.push(`text: “${note.pick.text.slice(0, 160)}”`);
    if (i < MAX_CROPS && note.crop) parts.push(`picture: note-${note.n}.png`);
    if (note.url !== page.url) parts.push(`page: ${note.url}`);
    return parts.join(' | ').replace(/--/g, '- -');
  });
  lines.push('', '<!-- Where each note is on the page (for agents):', ...details, '-->');
  return lines.join('\n');
}

function cropFile(note: PageNote): File | null {
  if (!note.crop) return null;
  // Decoded here: the app's content policy does not let it fetch data: URLs.
  const bin = atob(note.crop.slice(note.crop.indexOf(',') + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new File([bytes], `note-${note.n}.png`, { type: 'image/png' });
}

/**
 * Commenting for one browser tab. `active`: the tab is on screen (keys only work then).
 * Returns the toolbar button and the layer that goes over the page.
 */
export function usePageNotes({
  view,
  threadId,
  sessionId,
  active,
  onSent,
}: {
  view: RefObject<NotesView | null>;
  threadId: string;
  sessionId?: string;
  active: boolean;
  onSent?: () => void;
}) {
  const supported = !!host()?.pageNotes;
  const [guestId, setGuestId] = useState<number | null>(null);
  const [commenting, setCommenting] = useState(false);
  const [notes, setNotes] = useState<PageNote[]>([]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  /** Drafts already saved: closing the popover and the next pick can both save the same one. */
  const saved = useRef(new Set<string>());

  const call = useCallback(
    (cmd: string, arg?: unknown) => (guestId != null ? host()?.pageNotes?.(guestId, cmd, arg) : undefined),
    [guestId],
  );

  // The tab's id, once its page is attached; a new page (navigation) needs the layer again.
  useEffect(() => {
    const el = view.current;
    if (!el || !supported) return;
    const ready = () => {
      try {
        setGuestId(el.getWebContentsId());
      } catch {}
    };
    el.addEventListener('dom-ready', ready);
    return () => el.removeEventListener('dom-ready', ready);
  }, [view, supported]);

  // Commenting on or off; also again after the page changed (dom-ready gives the same id, so this
  // listens for navigation itself).
  useEffect(() => {
    if (guestId == null) return;
    void call(commenting ? 'start' : 'stop')?.catch(() => undefined);
    const el = view.current;
    if (!el || !commenting) return;
    const again = () => void call('start')?.catch(() => undefined);
    el.addEventListener('dom-ready', again);
    return () => el.removeEventListener('dom-ready', again);
  }, [commenting, guestId, call, view]);

  // The tab went off screen: commenting stops (the notes stay).
  useEffect(() => {
    if (!active) setCommenting(false);
  }, [active]);

  // Pins on the page follow the notes.
  useEffect(() => {
    if (guestId == null) return;
    const pins = notes.map((n) => ({ id: n.id, n: n.n, selected: n.id === selected || n.id === draft?.id, draft: false }));
    if (draft && !draft.editing) pins.push({ id: draft.id, n: draft.n, selected: true, draft: true });
    void call('pins', pins)?.catch(() => undefined);
  }, [notes, draft, selected, guestId, call]);

  const remove = useCallback((id: string) => {
    setNotes((list) => {
      const next = list.filter((n) => n.id !== id);
      // Numbers stay in order, 1 to n, as in the tray.
      return next.map((n, i) => ({ ...n, n: i + 1 }));
    });
    setSelected((s) => (s === id ? null : s));
  }, []);

  /** Saves the draft as a note (or drops it when nothing was written). */
  const commit = useCallback(
    (d: Draft | null) => {
      if (!d) return;
      const text = d.text.trim();
      if (!d.editing && saved.current.has(d.id)) return;
      if (d.editing) {
        if (text) setNotes((list) => list.map((n) => (n.id === d.id ? { ...n, text } : n)));
      } else if (text) {
        saved.current.add(d.id);
        const url = view.current?.getURL() ?? '';
        setNotes((list) => [...list, { id: d.id, n: list.length + 1, text, pick: d.pick, crop: null, url }]);
        // The crop is taken without the outline and pins, around the spot.
        // A small thing gets some of its surroundings; a large one is cropped around the click.
        const r = d.pick.rect;
        const grow = (box: Rect, w: number, h: number): Rect => {
          const width = Math.max(box.width, w);
          const height = Math.max(box.height, h);
          return { x: box.x - (width - box.width) / 2, y: box.y - (height - box.height) / 2, width, height };
        };
        const spot: Rect = d.pick.area
          ? r
          : r.width < 900 && r.height < 640
            ? grow(r, 280, 180)
            : { x: (d.pick.point?.x ?? r.x) - 300, y: (d.pick.point?.y ?? r.y) - 200, width: 600, height: 400 };
        void Promise.resolve(call('capture', { ...spot, pad: d.pick.area ? 8 : 16 }))
          .then((crop) => typeof crop === 'string' && setNotes((list) => list.map((n) => (n.id === d.id ? { ...n, crop } : n))))
          .catch(() => undefined);
      }
      setDraft(null);
    },
    [call, view],
  );

  const send = useCallback(async () => {
    if (!notes.length || busy) return;
    if (draft) commit(draft);
    setBusy(true);
    setError('');
    try {
      const el = view.current;
      const page = { title: el?.getTitle() ?? '', url: el?.getURL() ?? '' };
      const files = notes.slice(0, MAX_CROPS).map(cropFile).filter((f): f is File => !!f);
      await sendMessage(threadId, notesMessage(notes, page, message), sessionId, undefined, files, { toAgent: true, notAnAnswer: true });
      setNotes([]);
      setMessage('');
      setSelected(null);
      setCommenting(false);
      onSent?.();
    } catch (err) {
      setError((err as Error).message || 'Could not send. Try again.');
    } finally {
      setBusy(false);
    }
  }, [notes, busy, draft, commit, view, threadId, sessionId, message, onSent]);

  const step = useCallback(
    (dir: 1 | -1) => {
      if (!notes.length) return;
      const at = notes.findIndex((n) => n.id === selected);
      const next = notes[(at + dir + notes.length) % notes.length] ?? notes[0];
      setSelected(next.id);
      void call('reveal', next.id)?.catch(() => undefined);
    },
    [notes, selected, call],
  );

  // What the page reports.
  const latest = useRef({ draft, notes, selected, commit, send, step, remove });
  latest.current = { draft, notes, selected, commit, send, step, remove };
  useEffect(() => {
    if (guestId == null) return;
    return host()?.onPageNotes?.((id, events) => {
      if (id !== guestId) return;
      const cur = latest.current;
      for (const ev of events) {
        if (ev.type === 'pick') {
          // A click elsewhere while writing keeps what was written.
          cur.commit(cur.draft);
          setSelected(null);
          setDraft({ id: ev.id, n: cur.notes.length + 1 + (cur.draft && !cur.draft.editing && cur.draft.text.trim() ? 1 : 0), pick: ev, text: '', editing: false });
        } else if (ev.type === 'open') {
          const note = cur.notes.find((n) => n.id === ev.id);
          if (note) {
            cur.commit(cur.draft);
            setSelected(note.id);
            setDraft({ id: note.id, n: note.n, pick: note.pick, text: note.text, editing: true });
          }
        } else if (ev.type === 'exit') {
          if (cur.draft) setDraft(null);
          else setCommenting(false);
        } else if (ev.type === 'toggle') setCommenting((v) => !v);
        else if (ev.type === 'send') void cur.send();
        else if (ev.type === 'step') cur.step(ev.dir);
        else if (ev.type === 'delete' && cur.selected) cur.remove(cur.selected);
      }
    });
  }, [guestId]);

  // Keys while the app (not the page) has focus, in UI SDK's shared shortcuts: single keys stay
  // out of text fields, and a dialog (⌘K) pauses them. The page reports its own keys (above).
  const on = () => active && supported;
  const toggle = () => setCommenting((v) => !v);
  useShortcut('c', toggle, { when: on, description: 'Comment on the page' });
  useShortcut('mod+shift+c', toggle, { when: on, description: 'Comment on the page' });
  useShortcut('mod+shift+enter', () => void latest.current.send(), { when: () => on() && latest.current.notes.length > 0, allowInInput: true, description: 'Send the notes to the chat' });
  useShortcut('escape', () => setCommenting(false), { when: () => on() && commenting && !latest.current.draft, description: 'Stop commenting' });
  useShortcut(']', () => latest.current.step(1), { when: () => on() && commenting, description: 'Next note' });
  useShortcut('[', () => latest.current.step(-1), { when: () => on() && commenting, description: 'Previous note' });
  useShortcut('backspace', () => latest.current.selected && latest.current.remove(latest.current.selected), {
    when: () => on() && !!latest.current.selected && !latest.current.draft,
    description: 'Remove the note',
  });

  // The popover sits at the spot in the page: the webview's place plus the spot's.
  const anchor = useMemo(() => {
    if (!draft) return null;
    const pick = draft.pick;
    return {
      getBoundingClientRect: () => {
        const box = view.current?.getBoundingClientRect();
        const ox = box?.left ?? 0;
        const oy = box?.top ?? 0;
        // Next to the thing itself when it is small, else next to where it was clicked.
        if (pick.point && !draft.editing && (pick.rect.width > 320 || pick.rect.height > 240)) return { x: ox + pick.point.x + 8, y: oy + pick.point.y - 12, width: 1, height: 1 };
        return { x: ox + pick.rect.x, y: oy + pick.rect.y, width: pick.rect.width, height: Math.min(pick.rect.height, 40) };
      },
    };
  }, [draft?.id, draft?.editing, view]); // eslint-disable-line react-hooks/exhaustive-deps

  const button = supported ? (
    <Tip content={commenting ? 'Stop commenting' : 'Comment on the page'} shortcut="c">
      <Toggle pressed={commenting} onPressedChange={setCommenting} className="cr-button cr-button--secondary cr-button--slim page-notes-toggle">
        <Icon name="comment" size={13} />
        Comment
        {notes.length && !commenting ? <span className="page-notes-toggle__count">{notes.length}</span> : null}
      </Toggle>
    </Tip>
  ) : null;

  const openNote = (note: PageNote) => {
    setSelected(note.id);
    setDraft({ id: note.id, n: note.n, pick: note.pick, text: note.text, editing: true });
  };

  const layer = (
    <>
      {draft && anchor ? (
        <Popover
          open
          onOpenChange={(open, details) => {
            if (open) return;
            // Esc throws the note away; anything else (a press outside, a click on the page) keeps it.
            if (details.reason === 'escape-key') setDraft(null);
            else commit(latest.current.draft);
          }}
        >
          <PopoverContent anchor={anchor} side="right" align="start" sideOffset={12} collisionPadding={12} className="note-bar" aria-label="Note">
            <NoteBar
              value={draft.text}
              onChange={(text) => setDraft((d) => (d ? { ...d, text } : d))}
              onSubmit={() => commit(latest.current.draft)}
              submit={draft.editing ? { label: 'Save note', icon: 'check' } : { label: 'Add note', icon: 'plus' }}
              placeholder={draft.editing ? 'Edit the note' : 'What should change here?'}
              label="Note"
              where={
                <>
                  <span className="note-bar__num">{draft.n}</span>
                  {draft.pick.context ? <span className="note-bar__tag">{draft.pick.context}</span> : null}
                  <span className="note-bar__tag">{draft.pick.label}</span>
                </>
              }
              // A one-click note is added as it is.
              onQuick={(text) => {
                const d = latest.current.draft;
                if (d) commit({ ...d, text });
              }}
              sendNow={{
                label: 'send all',
                run: () => {
                  if (!latest.current.draft?.text.trim()) return;
                  commit(latest.current.draft);
                  queueMicrotask(() => void latest.current.send());
                },
              }}
              trailing={
                draft.editing ? (
                  <Button
                    size="slim"
                    variant="tertiary"
                    onClick={() => {
                      remove(draft.id);
                      setDraft(null);
                    }}
                  >
                    Delete
                  </Button>
                ) : undefined
              }
            />
          </PopoverContent>
        </Popover>
      ) : null}

      {commenting && !notes.length && !draft ? <Hint /> : null}

      {notes.length ? (
        <NotesTray
          label="Notes on this page"
          notes={notes.map((n) => ({ id: n.id, n: n.n, text: n.text, where: whereLabel(n.pick), thumb: n.crop }))}
          selected={selected}
          onSelect={(id) => {
            setSelected(id);
            if (id) void call('reveal', id)?.catch(() => undefined);
          }}
          onOpen={(id) => {
            const note = notes.find((n) => n.id === id);
            if (note) openNote(note);
          }}
          message={message}
          onMessage={setMessage}
          onSend={() => void send()}
          busy={busy}
          error={error}
        />
      ) : null}
    </>
  );

  return { button, layer, commenting };
}

/** What commenting does, at the bottom of the page until the first note. */
function Hint() {
  return (
    <div className="page-notes-hint" role="status">
      <span>Click to comment</span>
      <span>Drag for an area</span>
      <span>
        <Keys keys="alt" /> parent
      </span>
      <span>
        <Keys keys="escape" /> done
      </span>
    </div>
  );
}
