// Notes on a Markdown doc, the way pages get them (PageNotes.tsx): select a passage, write a note
// in the note bar and Enter adds it. The passage stays marked with its number, the notes collect
// in the tray at the bottom, and they go to the thread as one message (⌘⇧Enter, or ⌘Enter from
// the bar). Keep it / Cut it / Why? add a note in one click.
//
// The notes stay per doc while the app is open, also when you leave the doc and come back.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Button, toast } from '@crew/ui';
import { Popover, PopoverContent } from '@ui-sdk/react/popover';
import { useShortcut } from '@ui-sdk/react/shortcuts';
import { sendMessage } from '../store';
import { isModKey } from './common';
import { NoteBar, NotesTray } from './NoteBar';
import { flightOf, startFlight, takeError, type Flight } from './notesFlight';

interface DocNote {
  id: string;
  n: number;
  text: string;
  /** The selected text, as it reads. */
  passage: string;
  /** Where it is in the doc; found again from `passage` after the doc was rendered anew. */
  range: Range | null;
  /** Which of the passage's occurrences it is (0 = the first), for finding it again. */
  occurrence: number;
}

/** What was selected and is being written about; `editing` is a note's id. */
interface Picked {
  passage: string;
  range: Range;
  editing?: string;
}

/** Per thread and doc, while the app is open. */
const kept = new Map<string, { notes: DocNote[]; message: string }>();

const clip = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** The message the notes become: each passage quoted, its note under it. */
export function docNotesMessage(docTitle: string, notes: { n: number; text: string; passage: string }[], extra: string): string {
  const lines = [`Notes on “${docTitle}”:`];
  for (const note of notes) {
    const quoted = note.passage
      .split(/\n+/)
      .map((line) => `> ${line.trim()}`)
      .join('\n');
    lines.push('', quoted, '', `**${note.n}.** ${note.text.trim()}`);
  }
  if (extra.trim()) lines.push('', extra.trim());
  return lines.join('\n');
}

/** Every place `text` is in the doc, whitespace aside (a selection reads across elements with line breaks). */
function findAll(root: Element, text: string): Range[] {
  const want = text.replace(/\s+/g, '');
  if (!want) return [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const map: { node: Text; offset: number }[] = [];
  let flat = '';
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const value = node.nodeValue ?? '';
    for (let i = 0; i < value.length; i++) {
      if (/\s/.test(value[i]!)) continue;
      flat += value[i];
      map.push({ node, offset: i });
    }
  }
  const found: Range[] = [];
  for (let at = flat.indexOf(want); at >= 0; at = flat.indexOf(want, at + 1)) {
    const start = map[at]!;
    const end = map[at + want.length - 1]!;
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset + 1);
    found.push(range);
  }
  return found;
}

/** Which occurrence of its text a selected range is: the first one that starts inside it (the
 *  selection may hold spaces around the text, which the passage leaves out). */
function occurrenceOf(root: Element, text: string, range: Range): number {
  const at = findAll(root, text).findIndex((r) => range.isPointInRange(r.startContainer, r.startOffset));
  return Math.max(0, at);
}

export function DocNotes({
  threadId,
  docId,
  sessionId,
  docTitle,
  lead,
  onAsked,
  children,
}: {
  threadId: string;
  docId: string;
  sessionId?: string;
  docTitle: string;
  lead: string;
  onAsked: () => void;
  children: ReactNode;
}) {
  const key = `${threadId}/${docId}`;
  const area = useRef<HTMLDivElement>(null);
  // Still on screen: a send that finishes after leaving the doc does not bring the chat back.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [notes, setNotes] = useState<DocNote[]>(() => kept.get(key)?.notes ?? []);
  const [message, setMessage] = useState(() => kept.get(key)?.message ?? '');
  const [selected, setSelected] = useState<string | null>(null);
  // The passage's range is the bar's anchor: the UI SDK reads it on every check, so the bar
  // follows the text when the layout moves (the chat sliding out, a resize).
  const [picked, setPicked] = useState<Picked | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (notes.length || message) kept.set(key, { notes, message });
    else kept.delete(key);
  }, [key, notes, message]);

  // Back on the doc: its passages are found again in the new page.
  useLayoutEffect(() => {
    const root = area.current;
    if (!root) return;
    setNotes((list) =>
      list.map((n) => (n.range && root.contains(n.range.startContainer) ? n : { ...n, range: findAll(root, n.passage)[n.occurrence] ?? null })),
    );
  }, []);

  // Every noted passage stays marked; the one being written about too.
  useEffect(() => {
    if (typeof Highlight === 'undefined') return;
    const ranges = notes.flatMap((n) => (n.range ? [n.range] : []));
    if (ranges.length) CSS.highlights?.set('crew-notes', new Highlight(...ranges));
    else CSS.highlights?.delete('crew-notes');
  }, [notes]);
  useEffect(
    () => () => {
      CSS.highlights?.delete('crew-notes');
      CSS.highlights?.delete('crew-quote');
    },
    [],
  );

  const close = () => {
    setPicked(null);
    setNote('');
    setError('');
    CSS.highlights?.delete('crew-quote');
  };

  /** The selected text in this doc, if any. */
  const selection = () => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    if (!area.current?.contains(range.commonAncestorContainer)) return null;
    const passage = sel.toString().trim();
    return passage ? { range, passage } : null;
  };

  const pick = () => {
    const found = selection();
    if (!found) return;
    const { range, passage } = found;
    setPicked({ passage: passage.slice(0, 1200), range: range.cloneRange() });
    setNote('');
    setError('');
    setSelected(null);
    // Keep the passage marked once focus moves to the field.
    if (typeof Highlight !== 'undefined') CSS.highlights?.set('crew-quote', new Highlight(range.cloneRange()));
  };

  // The bar closes when the doc scrolls (the text moves away under it), or when the passage is
  // no longer in the page.
  useEffect(() => {
    if (!picked) return;
    const scroll = (e: Event) => {
      const t = e.target as Node;
      if (t === document || t.contains(area.current) || area.current?.contains(t)) close();
    };
    const gone = () => {
      if (picked.range.collapsed || !area.current?.contains(picked.range.commonAncestorContainer)) close();
    };
    document.addEventListener('scroll', scroll, true);
    const observer = new MutationObserver(gone);
    if (area.current) observer.observe(area.current, { childList: true, subtree: true, characterData: true });
    return () => {
      document.removeEventListener('scroll', scroll, true);
      observer.disconnect();
    };
  }, [picked]);

  /** The note being written, saved: a new one, or an edit. Returns the notes as they are now. */
  const add = (text: string): DocNote[] => {
    const t = text.trim();
    if (!picked || !t) return notes;
    let next: DocNote[];
    if (picked.editing) next = notes.map((n) => (n.id === picked.editing ? { ...n, text: t } : n));
    else {
      const occurrence = area.current ? occurrenceOf(area.current, picked.passage, picked.range) : 0;
      next = [...notes, { id: `d${Date.now()}`, n: notes.length + 1, text: t, passage: picked.passage, range: picked.range, occurrence }];
    }
    setNotes(next);
    close();
    window.getSelection()?.removeAllRanges();
    return next;
  };

  const remove = useCallback((id: string) => {
    // A note on its way stays until the send is done.
    if (sending.current) return;
    setNotes((list) => list.filter((n) => n.id !== id).map((n, i) => ({ ...n, n: i + 1 })));
    setSelected((s) => (s === id ? null : s));
  }, []);

  /** Follows a send to its end: the sent notes leave the tray, or the error shows. */
  const follow = useCallback(
    (flight: Flight, onDone?: () => void) => {
      sending.current = true;
      setBusy(true);
      setError('');
      void flight.done.then((ok) => {
        if (!mounted.current) return;
        if (ok) {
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
    [key],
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

  const send = (list: DocNote[] = notes) => {
    if (!list.length || sending.current) return;
    const extra = message;
    const ids = new Set(list.map((n) => n.id));
    const flight = startFlight(key, ids, extra, async () => {
      await sendMessage(threadId, docNotesMessage(docTitle, list, extra), sessionId, undefined, undefined, {
        toAgent: true,
        // Feedback on passages, not the answer to a question the lead may have open.
        notAnAnswer: true,
      });
      // Only what was sent goes, also from what is kept when the doc was left meanwhile.
      const prev = kept.get(key);
      const left = (prev?.notes ?? []).filter((n) => !ids.has(n.id)).map((n, i) => ({ ...n, n: i + 1 }));
      const keptMessage = prev?.message === extra ? '' : (prev?.message ?? '');
      if (left.length || keptMessage) kept.set(key, { notes: left, message: keptMessage });
      else kept.delete(key);
    });
    follow(flight, () => {
      close();
      onAsked();
    });
  };

  const reveal = (n: DocNote) => {
    const el = n.range?.startContainer.parentElement;
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };
  const open = (id: string) => {
    const n = notes.find((x) => x.id === id);
    setSelected(id);
    // Notes being sent are not edited: the message already holds them.
    if (!n?.range || sending.current) return;
    setPicked({ passage: n.passage, range: n.range, editing: id });
    setNote(n.text);
  };
  const step = (dir: 1 | -1) => {
    if (!notes.length) return;
    const at = notes.findIndex((n) => n.id === selected);
    const next = notes[(at + dir + notes.length) % notes.length] ?? notes[0]!;
    setSelected(next.id);
    reveal(next);
  };

  // The same keys as on a page.
  const latest = useRef({ notes, picked, selected, send, step, remove });
  latest.current = { notes, picked, selected, send, step, remove };
  const has = () => latest.current.notes.length > 0;
  // ⌘⇧C comments, as on pages: here it opens the note bar for the text selected with the keyboard.
  useShortcut('mod+shift+c', () => pick(), { when: () => !latest.current.picked && !!selection(), description: 'Comment on the selected text' });
  useShortcut('mod+shift+enter', () => latest.current.send(), { when: has, allowInInput: true, description: 'Send the notes to the chat' });
  useShortcut(']', () => latest.current.step(1), { when: has, description: 'Next note' });
  useShortcut('[', () => latest.current.step(-1), { when: has, description: 'Previous note' });
  useShortcut('backspace', () => latest.current.selected && latest.current.remove(latest.current.selected), {
    when: () => !!latest.current.selected && !latest.current.picked,
    description: 'Remove the note',
  });

  // Numbered pins at the end of each passage, in the doc's scrolling column so they move with it.
  const [scroller, setScroller] = useState<HTMLElement | null>(null);
  const [, relayout] = useState(0);
  useLayoutEffect(() => {
    const el = area.current?.querySelector<HTMLElement>('.doc-scroll') ?? null;
    setScroller(el);
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => relayout((n) => n + 1));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const pins =
    scroller &&
    createPortal(
      <>
        {notes.map((n) => {
          const rects = n.range?.getClientRects();
          const last = rects?.length ? rects[rects.length - 1]! : null;
          if (!last) return null;
          const box = scroller.getBoundingClientRect();
          return (
            <button
              key={n.id}
              type="button"
              className={`note-pin cr-focusable${n.id === selected || n.id === picked?.editing ? ' is-selected' : ''}`}
              // Right after the passage's last word, on its line.
              style={{ left: last.right - box.left + scroller.scrollLeft + 4, top: last.top - box.top + scroller.scrollTop + (last.height - 20) / 2 }}
              aria-label={`Note ${n.n}: ${n.text}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => open(n.id)}
            >
              {n.n}
            </button>
          );
        })}
      </>,
      scroller,
    );

  const number = picked?.editing ? (notes.find((n) => n.id === picked.editing)?.n ?? notes.length + 1) : notes.length + 1;

  return (
    <div className="select-ask-area" ref={area} onMouseUp={() => setTimeout(pick)}>
      {children}
      {pins}
      {picked ? (
        // Closes on a press outside, Esc, focus leaving it, or the text scrolling out of view.
        <Popover open onOpenChange={(isOpen) => !isOpen && close()}>
          <PopoverContent
            anchor={picked.range}
            side="bottom"
            align="start"
            sideOffset={8}
            collisionPadding={12}
            className="note-bar"
            aria-label="About the selected text"
            onKeyDown={(e) => {
              // Selecting text opens the note bar and focuses its input; ⌘C with nothing selected inside
              // the input still copies the highlighted passage rather than copying nothing.
              if (!isModKey(e) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'c') return;
              const t = e.target;
              if ((t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement) && t.selectionStart !== t.selectionEnd) return;
              e.preventDefault();
              void navigator.clipboard
                ?.writeText(picked.passage)
                .then(() => {
                  toast('Copied selection');
                  close();
                })
                .catch(() => toast.error({ title: 'Could not copy selection' }));
            }}
          >
            <NoteBar
              value={note}
              onChange={setNote}
              onSubmit={() => add(note)}
              submit={picked.editing ? { label: 'Save note', icon: 'check' } : { label: 'Add note', icon: 'plus' }}
              placeholder={`Ask ${lead}, or say what to change`}
              label={`Note for ${lead} about the selected text`}
              where={
                <>
                  <span className="note-bar__num">{number}</span>
                  <span className="note-bar__tag">“{clip(picked.passage, 48)}”</span>
                </>
              }
              onQuick={(text) => add(text)}
              sendNow={{
                label: 'send all',
                run: () => {
                  const list = note.trim() ? add(note) : notes;
                  send(list);
                },
              }}
              trailing={
                picked.editing ? (
                  <Button
                    size="slim"
                    variant="tertiary"
                    onClick={() => {
                      remove(picked.editing!);
                      close();
                    }}
                  >
                    Delete
                  </Button>
                ) : undefined
              }
              busy={busy}
              error={error}
            />
          </PopoverContent>
        </Popover>
      ) : null}
      {notes.length ? (
        <NotesTray
          label="Notes on this doc"
          notes={notes.map((n) => ({ id: n.id, n: n.n, text: n.text, where: `“${clip(n.passage, 60)}”` }))}
          selected={selected}
          onSelect={(id) => {
            setSelected(id);
            const n = notes.find((x) => x.id === id);
            if (n) reveal(n);
          }}
          onOpen={open}
          message={message}
          onMessage={setMessage}
          onSend={() => send()}
          busy={busy}
          error={picked ? undefined : error}
        />
      ) : null}
    </div>
  );
}
