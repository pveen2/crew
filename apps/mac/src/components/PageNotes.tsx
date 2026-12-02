// Comments on a web page in the browser tab, the way a designer leaves pins in Figma: press C,
// click a thing (or drag over an area), write a note. The notes collect in a tray and go to the
// thread as one message, each with a crop of the page and where it is ("F3 · desktop · Image").
//
// The page side (outline, pins, crops) is electron/page-notes.cjs; this is the app side: the note
// popover, the tray and the keys. Notes live here, per browser tab, until they are sent.

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Button, Icon, Text, Tip, toast } from '@crew/ui';
import { Popover, PopoverContent } from '@ui-sdk/react/popover';
import { Toggle } from '@ui-sdk/react/toggle';
import { useShortcut } from '@ui-sdk/react/shortcuts';
import { Keys, NoteBar, NotesTray } from './NoteBar';
import { flightOf, startFlight, takeError, type Flight } from './notesFlight';
import { getState, sendMessage, type PageNoteEvent } from '../store';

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
  /** The page it was picked on. */
  url: string;
}

/** A tab's notes while the app is open, also when the doc page is left and opened again. */
/** A send that failed after its browser tab was closed: says so, with Retry. */
function reportLostSend(key: string, flight: Flight): void {
  toast.error({
    title: 'Page notes not sent',
    description: takeError(key) ?? 'Could not send. Try again.',
    action: {
      label: 'Retry',
      onAction: () => {
        const again = flight.retry();
        void again.done.then((ok) => (ok ? undefined : reportLostSend(key, again)));
      },
    },
  });
}

const keptNotes = new Map<string, { notes: PageNote[]; message: string }>();

/** Where to crop around a pick: a small thing with some of its surroundings, a large one around the click. */
function cropSpot(pick: Pick): Rect & { pad: number } {
  const r = pick.rect;
  if (pick.area) return { ...r, pad: 8 };
  if (r.width < 900 && r.height < 640) {
    const width = Math.max(r.width, 280);
    const height = Math.max(r.height, 180);
    return { x: r.x - (width - r.width) / 2, y: r.y - (height - r.height) / 2, width, height, pad: 16 };
  }
  return { x: (pick.point?.x ?? r.x) - 300, y: (pick.point?.y ?? r.y) - 200, width: 600, height: 400, pad: 16 };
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
  tabId,
  sessionId,
  active,
  onSent,
}: {
  view: RefObject<NotesView | null>;
  threadId: string;
  /** The browser tab (its preview id): notes are kept per tab. */
  tabId: string;
  sessionId?: string;
  active: boolean;
  onSent?: () => void;
}) {
  const supported = !!host()?.pageNotes;
  const key = `${threadId}/${tabId}`;
  const [guestId, setGuestId] = useState<number | null>(null);
  const [commenting, setCommenting] = useState(false);
  // The notes, also in a ref: saving and sending read and change them in the same moment, before
  // React has rendered (a pick right after a save, ⌘Enter saving and sending at once).
  const [notes, setNotesState] = useState<PageNote[]>(() => keptNotes.get(key)?.notes ?? []);
  const notesRef = useRef(notes);
  const setNotes = useCallback((next: PageNote[] | ((list: PageNote[]) => PageNote[])) => {
    notesRef.current = typeof next === 'function' ? next(notesRef.current) : next;
    setNotesState(notesRef.current);
  }, []);
  const [draft, setDraftState] = useState<Draft | null>(null);
  const draftRef = useRef(draft);
  const setDraft = useCallback((next: Draft | null | ((d: Draft | null) => Draft | null)) => {
    draftRef.current = typeof next === 'function' ? next(draftRef.current) : next;
    setDraftState(draftRef.current);
  }, []);
  const [selected, setSelected] = useState<string | null>(null);
  const [message, setMessage] = useState(() => keptNotes.get(key)?.message ?? '');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState('');
  /** Crops, taken when the spot is picked (before the page can scroll or change). */
  const crops = useRef(new Map<string, Promise<string | null>>());

  useEffect(() => {
    if (notes.length || message) keptNotes.set(key, { notes, message });
    else keptNotes.delete(key);
  }, [key, notes, message]);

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

  // ⌘⇧↵ in the page is Crew's only while there are notes to send.
  useEffect(() => {
    if (guestId == null) return;
    void call('keys', { send: notes.length > 0 })?.catch(() => undefined);
  }, [notes.length, guestId, call]);

  // Pins on the page follow the notes.
  useEffect(() => {
    if (guestId == null) return;
    const pins = notes.map((n) => ({ id: n.id, n: n.n, selected: n.id === selected || n.id === draft?.id, draft: false }));
    if (draft && !draft.editing) pins.push({ id: draft.id, n: draft.n, selected: true, draft: true });
    void call('pins', pins)?.catch(() => undefined);
  }, [notes, draft, selected, guestId, call]);

  const remove = useCallback(
    (id: string) => {
      // A note on its way stays until the send is done.
      if (sending.current) return;
      // Numbers stay in order, 1 to n, as in the tray.
      setNotes((list) => list.filter((n) => n.id !== id).map((n, i) => ({ ...n, n: i + 1 })));
      crops.current.delete(id);
      setSelected((s) => (s === id ? null : s));
    },
    [setNotes],
  );

  /** Saves the draft as a note (or drops it when nothing was written). Right away, in the ref too. */
  const commit = useCallback(
    (d: Draft | null) => {
      if (!d) return;
      const text = d.text.trim();
      if (d.editing) {
        if (text) setNotes((list) => list.map((n) => (n.id === d.id ? { ...n, text } : n)));
      } else if (text && !notesRef.current.some((n) => n.id === d.id)) {
        setNotes((list) => [...list, { id: d.id, n: list.length + 1, text, pick: d.pick, crop: null, url: d.url }]);
        void crops.current
          .get(d.id)
          ?.then((crop) => crop && setNotes((list) => list.map((n) => (n.id === d.id ? { ...n, crop } : n))));
      } else if (!text) crops.current.delete(d.id);
      if (draftRef.current?.id === d.id) setDraft(null);
    },
    [setNotes, setDraft],
  );

  // Still on screen: a send that finishes after the doc page was left only updates what is kept.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  /** Follows a send to its end: the sent notes leave the tray, or the error shows. */
  const follow = useCallback(
    (flight: Flight, onDone?: () => void) => {
      sending.current = true;
      setBusy(true);
      setError('');
      void flight.done.then((ok) => {
        if (!mounted.current) {
          // The tab was closed meanwhile: nowhere to show the error, and no way back to it but this.
          const gone = !getState().extraPreviews[threadId]?.some((d) => d.id === tabId);
          if (!ok && gone) reportLostSend(key, flight);
          return;
        }
        if (ok) {
          for (const id of flight.ids) crops.current.delete(id);
          setNotes((list) => list.filter((n) => !flight.ids.has(n.id)).map((n, i) => ({ ...n, n: i + 1 })));
          setSelected(null);
          onDone?.();
          // The message that went along goes too, unless a new one was typed meanwhile.
          setMessage((m) => (m === flight.message ? '' : m));
        } else setError(takeError(key) ?? 'Could not send. Try again.');
        sending.current = false;
        setBusy(false);
      });
    },
    [key, setNotes, threadId, tabId],
  );

  // Opened again while its notes were being sent: the same send, not a second one. A send that
  // failed while the doc was closed says so now.
  useEffect(() => {
    const flight = flightOf(key);
    if (flight) follow(flight);
    else {
      const failed = takeError(key);
      if (failed) setError(failed);
    }
  }, [key, follow]);

  const send = useCallback(() => {
    if (sending.current) return;
    // What is being written goes along.
    if (draftRef.current) commit(draftRef.current);
    const batch = notesRef.current;
    if (!batch.length) return;
    const el = view.current;
    const page = { title: el?.getTitle() ?? '', url: el?.getURL() ?? '' };
    const extra = message;
    const ids = new Set(batch.map((n) => n.id));
    const flight = startFlight(key, ids, extra, async () => {
      // Crops still being taken are waited for.
      const ready = await Promise.all(batch.map(async (n) => ({ ...n, crop: n.crop ?? (await crops.current.get(n.id)?.catch(() => null)) ?? null })));
      const files = ready.slice(0, MAX_CROPS).map(cropFile).filter((f): f is File => !!f);
      await sendMessage(threadId, notesMessage(ready, page, extra), sessionId, undefined, files, { toAgent: true, notAnAnswer: true });
      // Only what was sent goes, also from what is kept when this page was left meanwhile.
      const kept = keptNotes.get(key);
      if (kept) {
        const left = kept.notes.filter((n) => !ids.has(n.id)).map((n, i) => ({ ...n, n: i + 1 }));
        if (left.length) keptNotes.set(key, { notes: left, message: '' });
        else keptNotes.delete(key);
      }
    });
    follow(flight, () => {
      setCommenting(false);
      onSent?.();
    });
  }, [commit, view, threadId, sessionId, message, onSent, key, follow]);

  /** Throws the note being written away, with its crop. */
  const discard = useCallback(() => {
    const d = draftRef.current;
    if (d && !d.editing) crops.current.delete(d.id);
    setDraft(null);
  }, [setDraft]);

  const step = useCallback(
    (dir: 1 | -1) => {
      const list = notesRef.current;
      if (!list.length) return;
      setSelected((cur) => {
        const at = list.findIndex((n) => n.id === cur);
        const next = list[(at + dir + list.length) % list.length] ?? list[0]!;
        void call('reveal', next.id)?.catch(() => undefined);
        return next.id;
      });
    },
    [call],
  );

  // The tab went off screen: commenting stops, and what was being written is kept as a note.
  useEffect(() => {
    if (active) return;
    setCommenting(false);
    commit(draftRef.current);
  }, [active, commit]);

  // What the page reports.
  const latest = useRef({ active, selected, commit, send, step, remove });
  latest.current = { active, selected, commit, send, step, remove };
  useEffect(() => {
    if (guestId == null) return;
    return host()?.onPageNotes?.((id, events) => {
      if (id !== guestId) return;
      const cur = latest.current;
      for (const ev of events) {
        if (ev.type === 'pick') {
          // A pick that arrives after the tab was hidden is dropped.
          if (!cur.active) continue;
          // A click elsewhere while writing keeps what was written.
          cur.commit(draftRef.current);
          setSelected(null);
          // The crop is taken now, before the page can scroll or change.
          const spot = cropSpot(ev);
          crops.current.set(
            ev.id,
            // Only from the same page (the main process checks the document).
            Promise.resolve(call('capture', { ...spot, doc: ev.doc, url: ev.url })).then(
              (c) => (typeof c === 'string' ? c : null),
              () => null,
            ),
          );
          setDraft({ id: ev.id, n: notesRef.current.length + 1, pick: ev, text: '', editing: false, url: ev.url });
        } else if (ev.type === 'open') {
          const note = notesRef.current.find((n) => n.id === ev.id);
          // Notes being sent are not edited: the message already holds them.
          if (note && cur.active && !sending.current) {
            cur.commit(draftRef.current);
            setSelected(note.id);
            setDraft({ id: note.id, n: note.n, pick: note.pick, text: note.text, editing: true, url: note.url });
          }
        } else if (ev.type === 'exit') {
          if (draftRef.current) discard();
          else setCommenting(false);
        } else if (ev.type === 'toggle') setCommenting((v) => !v);
        else if (ev.type === 'send') cur.send();
        else if (ev.type === 'step') cur.step(ev.dir);
        else if (ev.type === 'delete' && cur.selected) cur.remove(cur.selected);
      }
    });
  }, [guestId, call, setDraft, view]);

  // Keys while the app (not the page) has focus, in UI SDK's shared shortcuts: single keys stay
  // out of text fields, and a dialog (⌘K) pauses them. The page reports its own keys (above).
  const on = () => active && supported;
  const toggle = () => setCommenting((v) => !v);
  // ⌘⇧C is the one to show: it also works from the page and from a text field. C is a quick extra.
  useShortcut('mod+shift+c', toggle, { when: on, allowInInput: true, description: 'Comment on the page' });
  useShortcut('c', toggle, { when: on, description: 'Comment on the page' });
  useShortcut('mod+shift+enter', () => latest.current.send(), { when: () => on() && notesRef.current.length > 0, allowInInput: true, description: 'Send the notes to the chat' });
  useShortcut('escape', () => setCommenting(false), { when: () => on() && commenting && !draftRef.current, description: 'Stop commenting' });
  useShortcut(']', () => latest.current.step(1), { when: () => on() && commenting, description: 'Next note' });
  useShortcut('[', () => latest.current.step(-1), { when: () => on() && commenting, description: 'Previous note' });
  useShortcut('backspace', () => latest.current.selected && latest.current.remove(latest.current.selected), {
    when: () => on() && !!latest.current.selected && !draftRef.current,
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
    <Tip content={commenting ? 'Stop commenting' : 'Comment on the page'} shortcut="mod+shift+c">
      <Toggle pressed={commenting} onPressedChange={setCommenting} className="cr-button cr-button--secondary cr-button--slim page-notes-toggle">
        <Icon name="comment" size={13} />
        Comment
        {notes.length && !commenting ? <span className="page-notes-toggle__count">{notes.length}</span> : null}
      </Toggle>
    </Tip>
  ) : null;

  const openNote = (note: PageNote) => {
    setSelected(note.id);
    if (sending.current) return;
    setDraft({ id: note.id, n: note.n, pick: note.pick, text: note.text, editing: true, url: note.url });
  };

  const layer = (
    <>
      {draft && anchor ? (
        <Popover
          open
          onOpenChange={(open, details) => {
            if (open) return;
            // Esc throws the note away; anything else (a press outside, a click on the page) keeps it.
            if (details.reason === 'escape-key') discard();
            else commit(draftRef.current);
          }}
        >
          <PopoverContent anchor={anchor} side="right" align="start" sideOffset={12} collisionPadding={12} className="note-bar" aria-label="Note">
            <NoteBar
              value={draft.text}
              onChange={(text) => setDraft((d) => (d ? { ...d, text } : d))}
              onSubmit={() => commit(draftRef.current)}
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
                const d = draftRef.current;
                if (d) commit({ ...d, text });
              }}
              sendNow={{
                label: 'send all',
                run: () => {
                  // Saves what is written and sends every note (send() takes the draft along).
                  if (!draftRef.current?.text.trim()) return;
                  latest.current.send();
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
          onSend={send}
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
