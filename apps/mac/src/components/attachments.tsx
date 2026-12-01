// Images and PDFs in messages: the attach button, paste and drop handling, the tray of
// picked files under construction, and the attachments shown in a thread.

import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from 'react';
import type { Attachment } from '@crew/protocol';
import { IconButton } from '@crew/ui';
import { attachmentUrl } from '../store';

const ACCEPT = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf'];
const isPdf = (mime: string) => mime === 'application/pdf';
const MAX_FILES = 8;
const MAX_BYTES = 10 * 1024 * 1024;
/** All files of one message together: sent as base64 JSON (a third larger), which the conductor caps at 60 MB. */
const MAX_TOTAL_BYTES = 36 * 1024 * 1024;
const TOO_MUCH = 'At most 36 MB of files per message; some were skipped.';

/** A PDF whose type the browser could not tell (an empty File.type) is still a PDF. */
const typed = (f: File) => (!f.type && /\.pdf$/i.test(f.name) ? new File([f], f.name, { type: 'application/pdf' }) : f);

/** State and handlers for images and PDFs attached to a message that is being written. */
/** `initial`: files already picked, e.g. a draft kept while the composer was not on screen. */
export function useAttachments(initial?: File[]) {
  const [files, setFiles] = useState<File[]>(initial ?? []);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);

  const add = (list: Iterable<File>) => {
    const picked = [...list].map(typed);
    const accepted = picked.filter((f) => ACCEPT.includes(f.type));
    const problems: string[] = [];
    if (accepted.length < picked.length) problems.push('Only images (PNG, JPEG, GIF, WebP) and PDFs can be attached.');
    const empty = accepted.filter((f) => !f.size);
    if (empty.length) problems.push('Empty files were skipped.');
    const small = accepted.filter((f) => f.size && f.size <= MAX_BYTES);
    if (small.length < accepted.length - empty.length) problems.push('Files larger than 10 MB were skipped.');
    // Checked against the files already picked, so the error is known before it is shown.
    const next = [...files, ...small];
    if (next.length > MAX_FILES) problems.push(`At most ${MAX_FILES} files per message.`);
    const kept: File[] = [];
    let total = 0;
    for (const f of next.slice(0, MAX_FILES)) {
      if (total + f.size > MAX_TOTAL_BYTES) {
        if (!problems.includes(TOO_MUCH)) problems.push(TOO_MUCH);
        continue;
      }
      total += f.size;
      kept.push(f);
    }
    setFiles(kept);
    setError(problems.join(' '));
  };

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = [...e.clipboardData.files];
    if (!pasted.length) return;
    e.preventDefault();
    add(pasted);
  };

  const dropProps = {
    onDragOver: (e: DragEvent) => {
      if ([...e.dataTransfer.items].some((i) => i.kind === 'file')) e.preventDefault();
    },
    onDrop: (e: DragEvent) => {
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      add(e.dataTransfer.files);
    },
  };

  const button = (
    <>
      <input
        ref={input}
        type="file"
        accept={ACCEPT.join(',')}
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) add(e.target.files);
          e.target.value = '';
        }}
      />
      <IconButton icon="attach" label="Attach images or PDFs" title="Attach images or PDFs (or paste / drop them)" onClick={() => input.current?.click()} />
    </>
  );

  return {
    files,
    error,
    button,
    onPaste,
    dropProps,
    remove: (i: number) => setFiles((cur) => cur.filter((_, j) => j !== i)),
    clear: () => {
      setFiles([]);
      setError('');
    },
  };
}

/** Thumbnails of the files about to be sent, each with a remove button. */
export function AttachmentTray({ files, onRemove }: { files: File[]; onRemove: (i: number) => void }) {
  const urls = useMemo(() => files.map((f) => URL.createObjectURL(f)), [files]);
  useEffect(() => () => urls.forEach((u) => URL.revokeObjectURL(u)), [urls]);
  if (!files.length) return null;
  return (
    <div className="attach-tray">
      {files.map((f, i) => (
        <span key={urls[i]} className="attach-thumb" title={f.name}>
          {isPdf(f.type) ? <span className="attach-pdf">PDF</span> : <img src={urls[i]} alt={f.name} />}
          <IconButton icon="close" label={`Remove ${f.name}`} className="attach-remove" onClick={() => onRemove(i)} />
        </span>
      ))}
    </div>
  );
}

/** Images and PDFs attached to a message in a thread. Click an image to open it full size, a PDF to save it. */
export function MessageImages({ threadId, attachments }: { threadId: string; attachments: Attachment[] }) {
  return (
    <div className="message-images">
      {attachments.map((a) => (
        isPdf(a.mime) ? <MessagePdf key={a.file} threadId={threadId} attachment={a} /> : <MessageImage key={a.file} threadId={threadId} attachment={a} />
      ))}
    </div>
  );
}

function MessagePdf({ threadId, attachment }: { threadId: string; attachment: Attachment }) {
  const [failed, setFailed] = useState(false);
  const save = () =>
    attachmentUrl(threadId, attachment.file).then(
      (url) => {
        const a = document.createElement('a');
        a.href = url;
        a.download = attachment.name;
        a.click();
      },
      () => setFailed(true),
    );
  return (
    <button type="button" className="message-file" title={failed ? `${attachment.name} could not be loaded` : `Save ${attachment.name}`} onClick={() => void save()}>
      <span className="message-file-kind">PDF</span>
      <span className="message-file-name">{attachment.name}</span>
    </button>
  );
}

function MessageImage({ threadId, attachment }: { threadId: string; attachment: Attachment }) {
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    attachmentUrl(threadId, attachment.file).then(
      (u) => live && setUrl(u),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [threadId, attachment.file]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  let body: ReactNode;
  if (failed) body = <span className="message-image-missing">{attachment.name}</span>;
  else if (!url) body = <span className="message-image-loading" />;
  else body = <img src={url} alt={attachment.name} />;

  return (
    <>
      <button type="button" className="message-image" title={attachment.name} onClick={() => url && setOpen(true)}>
        {body}
      </button>
      {open && url ? (
        <div className="image-lightbox" role="dialog" aria-label={attachment.name} onClick={() => setOpen(false)}>
          <img src={url} alt={attachment.name} />
        </div>
      ) : null}
    </>
  );
}

/** Picked files shown as in a sent message, before the conductor has them (a thread being started). */
export function LocalMessageImages({ files }: { files: File[] }) {
  const urls = useMemo(() => files.map((f) => URL.createObjectURL(f)), [files]);
  useEffect(() => () => urls.forEach((u) => URL.revokeObjectURL(u)), [urls]);
  if (!files.length) return null;
  return (
    <div className="message-images">
      {files.map((f, i) =>
        isPdf(f.type) ? (
          <span key={urls[i]} className="message-file">
            <span className="message-file-kind">PDF</span>
            <span className="message-file-name">{f.name}</span>
          </span>
        ) : (
          <span key={urls[i]} className="message-image">
            <img src={urls[i]} alt={f.name} />
          </span>
        ),
      )}
    </div>
  );
}
