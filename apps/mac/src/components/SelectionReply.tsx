// Reply to a selection: select text in a thread, click Reply, and the passage goes into the
// composer as a quote card. Sent, it travels as a Markdown quote ("> …") ahead of the message,
// so the agent reads it as any quote; the chat shows it as the same card above your bubble.

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Icon, IconButton } from '@crew/ui';
import { Markdown } from './common';

/** Window event: a passage to quote in a thread's composer. detail: { threadId, text }. */
export const QUOTE_SELECTION = 'crew:quote-selection';

/** Longest passage kept: a quote is a pointer to a passage, not a copy of the whole message. */
const MAX_QUOTE = 2000;

/** The message as sent: each quote as a Markdown quote, a blank line apart, then the text. */
export function withQuotes(quotes: string[], body: string): string {
  if (!quotes.length) return body;
  const quoted = quotes.map((q) =>
    q
      .split('\n')
      .map((l) => (l.trim() ? `> ${l}` : '>'))
      .join('\n'),
  );
  return [...quoted, body].filter(Boolean).join('\n\n');
}

/**
 * The quotes at the start of a message, and the rest. Only when there is a rest (or `bare`: the
 * message has images, so the quotes are not all of it): a message that is only a quote stays as it is.
 */
export function splitQuotes(text: string, bare = false): { quotes: string[]; rest: string } {
  const lines = text.split('\n');
  const quotes: string[] = [];
  let current: string[] | null = null;
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^ {0,3}>/.test(line)) {
      current ??= [];
      current.push(line.replace(/^ {0,3}> ?/, ''));
    } else if (!line.trim()) {
      if (current) quotes.push(current.join('\n').trim());
      current = null;
    } else break;
  }
  if (current) quotes.push(current.join('\n').trim());
  const rest = lines.slice(i).join('\n').trim();
  const kept = quotes.filter(Boolean);
  return (rest || bare) && kept.length ? { quotes: kept, rest } : { quotes: [], rest: text };
}

/** Quote cards: in the composer (with remove), or above a sent message. */
export function QuoteCards({ quotes, onRemove }: { quotes: string[]; onRemove?: (i: number) => void }) {
  if (!quotes.length) return null;
  return (
    <div className={onRemove ? 'quote-tray' : 'quote-tray quote-tray--sent'}>
      {quotes.map((q, i) => (
        <span key={`${i}:${q.slice(0, 40)}`} className="quote-card" title={q}>
          {/* Sent: as Markdown, so a quote typed by hand keeps its links and formatting. */}
          {onRemove ? <span className="quote-card__text">{q}</span> : <Markdown text={q} className="quote-card__text md--small" />}
          <span className="quote-card__tag">
            <Icon name="chats" size={12} />
            Selection
          </span>
          {onRemove ? <IconButton icon="close" label="Remove quote" className="attach-remove quote-card__remove" onClick={() => onRemove(i)} /> : null}
        </span>
      ))}
    </div>
  );
}

/** Text selected inside the chat (not in the composer or a field), trimmed; '' for none. */
function selectedIn(root: HTMLElement): { text: string; rect: DOMRect } | null {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const within = (n: Node | null) => {
    const el = n instanceof Element ? n : n?.parentElement;
    return Boolean(el && root.contains(el) && el.closest('.chat') && !el.closest('.composer-dock, input, textarea, [contenteditable]'));
  };
  if (!within(range.startContainer) || !within(range.endContainer)) return null;
  const text = sel.toString().replace(/\n{3,}/g, '\n\n').trim();
  if (!text) return null;
  const rect = range.getBoundingClientRect();
  if (!rect.width && !rect.height) return null;
  return { text: text.slice(0, MAX_QUOTE), rect };
}

/** The Reply pill under a selection in the chat. `scroller` is the chat's scrolling element. */
export function SelectionReply({ threadId, scroller }: { threadId: string; scroller: RefObject<HTMLElement | null> }) {
  const [picked, setPicked] = useState<{ text: string; rect: DOMRect } | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const pill = useRef<HTMLDivElement>(null);
  const pointerDown = useRef(false);

  useEffect(() => {
    const root = scroller.current;
    if (!root) return;
    const read = () => setPicked(selectedIn(root));
    // While dragging nothing shows; on release (mouse or Shift+arrows) it does.
    const onDown = (e: PointerEvent) => {
      if (pill.current?.contains(e.target as Node)) return;
      pointerDown.current = true;
      setPicked(null);
    };
    const onUp = () => {
      pointerDown.current = false;
      // After the click has settled the selection (a click inside one clears it).
      setTimeout(read);
    };
    const onChange = () => {
      if (pointerDown.current) return;
      const sel = document.getSelection();
      if (!sel || sel.isCollapsed) setPicked(null);
      else read();
    };
    const onScroll = () => setPicked((p) => (p ? selectedIn(root) : p));
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('selectionchange', onChange);
    root.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('pointerup', onUp, true);
      document.removeEventListener('selectionchange', onChange);
      root.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [scroller]);

  // Under the selection, centred on it, kept inside the chat; above it when there is no room below.
  useLayoutEffect(() => {
    const root = scroller.current;
    const el = pill.current;
    if (!picked || !root || !el) {
      setPos(null);
      return;
    }
    // The visible chat: the scroller down to the composer dock, which the pill must not cover.
    const box = root.getBoundingClientRect();
    const dockTop = root.querySelector('.composer-dock')?.getBoundingClientRect().top ?? box.bottom;
    const bottom = Math.min(box.bottom, dockTop);
    const { width, height } = el.getBoundingClientRect();
    const gap = 8;
    const left = Math.min(Math.max(picked.rect.left + picked.rect.width / 2 - width / 2, box.left + gap), box.right - width - gap);
    const below = picked.rect.bottom + gap;
    const top = below + height <= bottom - gap ? below : Math.max(picked.rect.top - height - gap, box.top + gap);
    // Scrolled out of sight (or under the composer): no pill.
    if (picked.rect.bottom < box.top || picked.rect.top > bottom) setPos(null);
    else setPos({ left, top });
  }, [picked, scroller]);

  if (!picked) return null;
  const reply = () => {
    window.dispatchEvent(new CustomEvent(QUOTE_SELECTION, { detail: { threadId, text: picked.text } }));
    document.getSelection()?.removeAllRanges();
    setPicked(null);
  };
  return createPortal(
    <div
      ref={pill}
      className="selection-reply"
      style={pos ? { left: pos.left, top: pos.top } : { visibility: 'hidden', left: 0, top: 0 }}
      // Keeps the selection while clicking.
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
    >
      <button type="button" className="selection-reply__button cr-focusable" onClick={reply}>
        <Icon name="reply" size={13} />
        Reply
      </button>
    </div>,
    document.querySelector('.cr-root') ?? document.body,
  );
}
