// The note bar: the small card for saying something about a spot in a doc or a page. One look
// and one set of keys wherever it shows (inside a UI SDK popover the caller places):
// - text selected in a Markdown doc: type and send, or Keep it / Cut it / Why? in one click;
// - a pin on a web page (PageNotes.tsx): where it is on top, Enter adds it to the notes, ⌘Enter
//   sends them all.
//
// UI SDK does the work: Textarea (grows, Enter submits, Shift+Enter is a new line), the shortcuts
// (⌘Enter only while the bar is open) and their hints.

import { useRef, type ReactNode } from 'react';
import { Button, IconButton, Text, type IconName } from '@crew/ui';
import { Textarea } from '@ui-sdk/react/textarea';
import { Input } from '@ui-sdk/react/input';
import { Listbox, ListboxItem } from '@ui-sdk/react/listbox';
import { useShortcut, useShortcutHint } from '@ui-sdk/react/shortcuts';

export interface QuickNote {
  label: string;
  /** What the note says when picked. */
  text: string;
}

/** One-click notes: the same three wherever the bar shows. */
export const QUICK_NOTES: QuickNote[] = [
  { label: 'Keep it', text: 'Keep this as it is.' },
  { label: 'Cut it', text: 'Cut this.' },
  { label: 'Why?', text: 'Why? Explain this.' },
];

/** A key or chord as this platform writes it (⌘⇧↵ on a Mac), from UI SDK. Esc reads better than ⎋. */
export function Keys({ keys }: { keys: string }) {
  const hint = useShortcutHint(keys);
  return (
    <kbd className="note-kbd" aria-hidden="true">
      {keys === 'escape' ? 'Esc' : hint.text}
    </kbd>
  );
}

export function NoteBar({
  value,
  onChange,
  onSubmit,
  submit,
  placeholder,
  label,
  where,
  quick = QUICK_NOTES,
  onQuick,
  sendNow,
  trailing,
  busy = false,
  error,
}: {
  value: string;
  onChange: (text: string) => void;
  /** Enter or the round button, with text typed. */
  onSubmit: () => void;
  /** The round button: "Send" with an arrow, or "Add note" with a plus. */
  submit: { label: string; icon: IconName };
  placeholder: string;
  /** The field's accessible name. */
  label: string;
  /** Above the field: where the note is (a number, the frame, the element). */
  where?: ReactNode;
  quick?: QuickNote[];
  /** A one-click note was picked. Without it, there are none. */
  onQuick?: (text: string) => void;
  /** ⌘Enter: done, and send everything now. Shown as a hint on the right. */
  sendNow?: { label: string; run: () => void };
  /** On the right of the bottom row, in place of the ⌘Enter hint (like Delete when editing). */
  trailing?: ReactNode;
  busy?: boolean;
  error?: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  // Belongs to the popover the bar is in: only while it is open, also from inside the field.
  useShortcut(sendNow ? 'mod+enter' : null, () => sendNow?.run(), { layer: root, allowInInput: true, description: sendNow?.label });
  const empty = !value.trim();
  const bottom = onQuick || sendNow || trailing;

  return (
    <div ref={root} className="note-bar__body">
      {where ? <div className="note-bar__where">{where}</div> : null}
      <form
        className="note-bar__field"
        onSubmit={(e) => {
          e.preventDefault();
          if (!empty && !busy) onSubmit();
        }}
      >
        <Textarea
          autoFocus
          autoResize
          rows={1}
          value={value}
          onValueChange={onChange}
          submitShortcut="enter"
          onSubmit={(text) => text.trim() && !busy && onSubmit()}
          placeholder={placeholder}
          aria-label={label}
          disabled={busy}
          // Editing a note: the caret goes to the end.
          onFocus={(e) => e.currentTarget.setSelectionRange(e.currentTarget.value.length, e.currentTarget.value.length)}
        />
        <IconButton tone="primary" icon={submit.icon} label={submit.label} shortcut="enter" type="submit" disabled={empty || busy} />
      </form>
      {bottom ? (
        <div className="note-bar__foot">
          {onQuick
            ? quick.map((q) => (
                <button key={q.label} type="button" className="note-bar__chip cr-focusable" disabled={busy} onClick={() => onQuick(q.text)}>
                  {q.label}
                </button>
              ))
            : null}
          <span className="cr-spacer" />
          {trailing ??
            (sendNow ? (
              <span className="note-bar__hint">
                <Keys keys="mod+enter" /> {sendNow.label}
              </span>
            ) : null)}
        </div>
      ) : null}
      {error ? (
        <Text as="p" variant="bodySm" tone="critical" role="alert">
          {error}
        </Text>
      ) : null}
    </div>
  );
}

/** A note in the tray: its number, what it says, where it is and (for a page) a crop. */
export interface TrayNote {
  id: string;
  n: number;
  text: string;
  where: string;
  thumb?: string | null;
}

/**
 * The notes collected on a doc or a page, at the bottom of it, until they go to the chat as one
 * message. A UI SDK Listbox: arrow keys move through them and the picked one is shown where it
 * is; Enter or a double click edits it. A message can go along (UI SDK Input).
 */
export function NotesTray({
  label,
  notes,
  selected,
  onSelect,
  onOpen,
  message,
  onMessage,
  onSend,
  busy = false,
  error,
}: {
  label: string;
  notes: TrayNote[];
  selected: string | null;
  onSelect: (id: string | null) => void;
  onOpen: (id: string) => void;
  message: string;
  onMessage: (text: string) => void;
  onSend: () => void;
  busy?: boolean;
  error?: string;
}) {
  return (
    <div className="notes-tray" role="region" aria-label={label}>
      <Listbox value={selected} onValueChange={(id) => onSelect(id as string | null)} aria-label="Notes" className="notes-tray__list">
        {notes.map((note) => (
          <ListboxItem
            key={note.id}
            value={note.id}
            label={note.text}
            className="notes-tray__row"
            onDoubleClick={() => onOpen(note.id)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              // ⌘⇧Enter sends from here too (the list takes Enter for itself, so the page shortcut
              // would not see it); plain Enter edits the note.
              if ((e.metaKey || e.ctrlKey) && e.shiftKey) onSend();
              else if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) onOpen(note.id);
            }}
          >
            <span className={note.thumb !== undefined ? 'notes-tray__thumb' : 'notes-tray__thumb notes-tray__thumb--text'}>
              {note.thumb ? <img src={note.thumb} alt="" /> : null}
              <span className="notes-tray__num">{note.n}</span>
            </span>
            <span className="notes-tray__text">
              <Text as="span" variant="bodySm" truncate>
                {note.text}
              </Text>
              <Text as="span" variant="caption" tone="secondary" truncate>
                {note.where}
              </Text>
            </span>
          </ListboxItem>
        ))}
      </Listbox>
      <form
        className="notes-tray__foot"
        onSubmit={(e) => {
          e.preventDefault();
          onSend();
        }}
      >
        <Input
          className="notes-tray__message"
          value={message}
          onValueChange={onMessage}
          placeholder="Add a message (optional)"
          aria-label="Message with the notes"
          disabled={busy}
        />
        <Button size="slim" variant="primary" type="submit" disabled={busy}>
          {busy ? 'Sending…' : 'Send to chat'}
          <Keys keys="mod+shift+enter" />
        </Button>
      </form>
      {error ? (
        <Text as="p" variant="bodySm" tone="critical" role="alert">
          {error}
        </Text>
      ) : null}
    </div>
  );
}
