// A thread's title in its header. Click it to rename: Enter or clicking away saves, Escape cancels.

import { useRef, useState } from 'react';
import { Text, TextField, Tip } from '@crew/ui';
import { renameThread } from '../store';

/** As the server keeps it: one line, at most this many characters. */
export const TITLE_MAX = 64;

export function ThreadTitle({ threadId, title }: { threadId: string; title: string }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  // Each edit gets a number: a save that finishes after Escape, or after a new edit began, leaves it alone.
  const edit = useRef(0);
  const done = useRef(false);
  const original = useRef(title);

  const finish = (restoreFocus = false) => {
    setEditing(false);
    setSaving(false);
    if (restoreFocus) requestAnimationFrame(() => trigger.current?.focus());
  };

  const start = () => {
    edit.current += 1;
    original.current = title;
    setDraft(title);
    setError('');
    setSaving(false);
    done.current = false;
    setEditing(true);
  };

  const save = async (restoreFocus = false) => {
    if (done.current) return;
    done.current = true;
    const mine = edit.current;
    const next = draft.trim();
    // Untouched: nothing to save, even if the title changed meanwhile (the auto-title arrived).
    if (!next || next === original.current.trim()) return finish(restoreFocus);
    setSaving(true);
    try {
      await renameThread(threadId, next);
      if (edit.current === mine) finish(restoreFocus);
    } catch (err) {
      if (edit.current !== mine) return;
      done.current = false;
      setSaving(false);
      setError((err as Error).message || 'Could not rename the thread.');
    }
  };

  if (editing) {
    return (
      <form
        className="thread-title__form"
        onSubmit={(e) => {
          e.preventDefault();
          void save(true);
        }}
      >
        <TextField
          label="Thread title"
          value={draft}
          onChange={(v) => {
            setDraft(v);
            if (error) setError('');
          }}
          autoFocus
          disabled={saving}
          maxLength={TITLE_MAX}
          className={error ? 'thread-title__input thread-title__input--error' : 'thread-title__input'}
          onFocus={(e) => e.currentTarget.select()}
          onBlur={() => void save(false)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              done.current = true;
              edit.current += 1;
              finish(true);
            }
          }}
        />
        {error ? (
          <Text as="span" variant="caption" tone="critical" role="alert" className="thread-title__error">
            {error}
          </Text>
        ) : null}
      </form>
    );
  }
  return (
    <Text variant="headingMd" as="h1" leading="tight" truncate>
      <Tip content="Rename thread">
        <button ref={trigger} type="button" className="thread-title__rename cr-focusable" onClick={start}>
          {title}
        </button>
      </Tip>
    </Text>
  );
}
