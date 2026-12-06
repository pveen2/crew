// Images, videos and PDFs in messages: the attach button, paste and drop handling, the tray of
// picked files under construction, and the attachments shown in a thread.

import { displayBlob } from '../blob-url';
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Attachment } from '@crew/protocol';
import { Icon, IconButton, toast } from '@crew/ui';
import { attachmentBlob, normalizeMediaMime, pinFile } from '../store';
import { mediaFile } from '../media';
import { PinnableImage } from './Boards';
import { ImageLightbox } from './ImageZoom';
import { AttachMediaPicker } from './MediaPicker';

const ACCEPT = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'video/quicktime', 'application/pdf'];
const FILE_ACCEPT = [...ACCEPT, '.mp4', '.m4v', '.webm', '.mov', '.pdf'].join(',');
const isPdf = (mime: string) => mime === 'application/pdf';
const isVideo = (mime: string) => mime.startsWith('video/');
const MAX_FILES = 8;

/**
 * Optional origin key for an attached File (e.g. `media:<id>` or `pin:<board>:<file>`), preserved
 * across image shrinking so the picker can show which items are already attached and toggle them.
 */
const fileSourceKeys = new WeakMap<File, string>();

export function tagFileSource(file: File, key: string): File {
  fileSourceKeys.set(file, key);
  return file;
}

export function fileSourceKey(file: File): string | undefined {
  return fileSourceKeys.get(file);
}

export const mediaSourceKey = (id: string) => `media:${id}`;
export const pinSourceKey = (boardId: string, file: string) => `pin:${boardId}:${file}`;
/** Checked after large images are scaled down, so a huge screenshot still fits. */
const MAX_BYTES = 10 * 1024 * 1024;
/** Videos in messages can be larger than images while staying under the conductor's 60 MB JSON cap. */
const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
/** Bigger images are not even decoded. */
const MAX_PICKED_BYTES = 50 * 1024 * 1024;
/** All files of one message together: sent as base64 JSON (a third larger), which the conductor caps at 60 MB. */
const MAX_TOTAL_BYTES = 36 * 1024 * 1024;
const TOO_MUCH = 'At most 36 MB of files per message; some were skipped.';

/** Images wider or taller than this are scaled down before upload: a Retina screenshot is many MB. */
const MAX_IMAGE_SIDE = 2048;
/** Smaller images go as they are. */
const SHRINK_ABOVE_BYTES = 1024 * 1024;

/** An animated PNG (an acTL chunk before the image data) or WebP (an ANIM chunk): a JPEG would keep one frame. */
async function isAnimated(f: File): Promise<boolean> {
  if (f.type === 'image/jpeg') return false;
  const head = new Uint8Array(await f.slice(0, 256 * 1024).arrayBuffer());
  const tag = f.type === 'image/png' ? 'acTL' : 'ANIM';
  const end = f.type === 'image/png' ? 'IDAT' : '';
  for (let i = 0; i + 4 <= head.length; i++) {
    const s = String.fromCharCode(head[i]!, head[i + 1]!, head[i + 2]!, head[i + 3]!);
    if (s === tag) return true;
    if (end && s === end) return false;
  }
  return false;
}

/**
 * A large PNG, JPEG or WebP as a JPEG of at most MAX_IMAGE_SIDE px, on white (JPEG has no
 * transparency). GIFs, animated PNGs and WebPs, and PDFs go as they are, as does a small image
 * that would not get smaller.
 */
export async function shrinkImage(f: File): Promise<File> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(f.type)) return f;
  try {
    if (await isAnimated(f)) return f;
    const bitmap = await createImageBitmap(f);
    const long = Math.max(bitmap.width, bitmap.height);
    if (long <= MAX_IMAGE_SIDE && f.size <= SHRINK_ABOVE_BYTES) {
      bitmap.close();
      return f;
    }
    const scale = Math.min(1, MAX_IMAGE_SIDE / long);
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      bitmap.close();
      return f;
    }
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 });
    // Kept when re-encoding gains nothing, unless it is too large to go as it is.
    if (blob.size >= f.size && long <= MAX_IMAGE_SIDE) return f;
    const out = new File([blob], `${f.name.replace(/\.[^.]*$/, '') || 'image'}.jpg`, { type: 'image/jpeg' });
    const src = fileSourceKeys.get(f);
    if (src) fileSourceKeys.set(out, src);
    return out;
  } catch {
    return f; // an image the browser cannot decode goes as it is
  }
}

/** A file whose type the browser could not tell (empty File.type, or video/x-m4v) is inferred from its extension. */
const typed = (f: File) => {
  const mime = normalizeMediaMime(f.type, f.name);
  if (!mime || mime === f.type) return f;
  const out = new File([f], f.name, { type: mime, lastModified: f.lastModified });
  const src = fileSourceKeys.get(f);
  if (src) fileSourceKeys.set(out, src);
  return out;
};

/**
 * Composers on screen, newest last. A file dropped anywhere in the window (on the conversation,
 * not only on the composer) goes to the newest one, as in a chat app.
 */
const dropTargets: ((files: FileList) => void)[] = [];
let listening = false;
const hasFiles = (e: globalThis.DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files');
/** A dialog over the page: the composer behind it is out of reach, so a drop is not for it. */
const dialogOpen = () => !!document.querySelector('[role="dialog"], [role="alertdialog"]');
function listenForDrops() {
  if (listening) return;
  listening = true;
  document.addEventListener('dragover', (e) => {
    if (!dropTargets.length || e.defaultPrevented || !hasFiles(e) || dialogOpen()) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  });
  document.addEventListener('drop', (e) => {
    // Handled already: a composer's own drop area, or a field that takes files itself.
    if (!dropTargets.length || e.defaultPrevented || !e.dataTransfer?.files.length || dialogOpen()) return;
    e.preventDefault();
    dropTargets[dropTargets.length - 1]!(e.dataTransfer.files);
  });
}

/** Picked files a message can carry: images, videos and PDFs only, images shrunk to fit; and what was left out. */
async function prepareFiles(picked: File[]): Promise<{ files: File[]; problems: string[] }> {
  const typedPicks = picked.map(typed);
  const accepted = typedPicks.filter((f) => ACCEPT.includes(f.type));
  const problems: string[] = [];
  if (accepted.length < typedPicks.length) problems.push('Only images (PNG, JPEG, GIF, WebP), videos (MP4, MOV, WebM) and PDFs can be attached.');
  const empty = accepted.filter((f) => !f.size);
  if (empty.length) problems.push('Empty files were skipped.');
  const candidates = accepted.filter((f) => f.size && (isVideo(f.type) ? f.size <= MAX_VIDEO_BYTES : f.size <= MAX_PICKED_BYTES));
  const shrunk = await Promise.all(candidates.map((f) => (isVideo(f.type) ? f : shrinkImage(f))));
  const small = shrunk.filter((f) => f.size <= (isVideo(f.type) ? MAX_VIDEO_BYTES : MAX_BYTES));
  if (small.length < accepted.length - empty.length) {
    const anyVideoTooBig = accepted.some((f) => isVideo(f.type) && f.size > MAX_VIDEO_BYTES);
    problems.push(anyVideoTooBig ? 'Files larger than 10 MB (25 MB for videos) were skipped.' : 'Files larger than 10 MB were skipped.');
  }
  return { files: small, problems };
}

/** Prepared files added to `existing`: at most MAX_FILES and MAX_TOTAL_BYTES. `problems` says what was left out. */
function fitFiles(existing: File[], prepared: { files: File[]; problems: string[] }): { kept: File[]; problems: string } {
  const problems = [...prepared.problems];
  const seenSources = new Set<string>();
  for (const f of existing) {
    const src = fileSourceKeys.get(f);
    if (src) seenSources.add(src);
  }
  const fresh: File[] = [];
  for (const f of prepared.files) {
    const src = fileSourceKeys.get(f);
    if (src && seenSources.has(src)) continue;
    if (src) seenSources.add(src);
    fresh.push(f);
  }
  const next = [...existing, ...fresh];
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
  return { kept, problems: problems.join(' ') };
}

/** State and handlers for images and PDFs attached to a message that is being written. */
/** `initial`: files already picked, e.g. a draft kept while the composer was not on screen. */
export function useAttachments(initial?: File[], opts?: { side?: 'top' | 'bottom' }) {
  const [files, setFiles] = useState<File[]>(initial ?? []);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);

  // The files as they are now, for picks that finish after a re-render.
  const current = useRef(files);
  current.current = files;
  // Picks are shrunk one after another, so they land in the order they were made.
  const queue = useRef<Promise<void>>(Promise.resolve());
  // Picks still being shrunk: a message waits for them, or it would go without them. (One that
  // finishes after a send was picked after it, so it is for the next message.)
  const [processing, setProcessing] = useState(0);

  const add = (list: Iterable<File>) => {
    const picked = [...list].map(typed);
    setProcessing((n) => n + 1);
    const run = queue.current.then(() => addNow(picked)).finally(() => setProcessing((n) => n - 1));
    queue.current = run.catch(() => undefined);
    return run;
  };

  const addNow = async (picked: File[]) => {
    // Shrunk first, then checked against the files picked by then (one removed meanwhile stays out).
    const { kept, problems } = fitFiles(current.current, await prepareFiles(picked));
    current.current = kept;
    setFiles(kept);
    setError(problems);
  };

  // Drops anywhere in the window come here while this is the newest composer.
  const addRef = useRef(add);
  addRef.current = add;
  useEffect(() => {
    const target = (list: FileList) => void addRef.current([...list]);
    dropTargets.push(target);
    listenForDrops();
    return () => {
      const i = dropTargets.indexOf(target);
      if (i >= 0) dropTargets.splice(i, 1);
    };
  }, []);

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = [...e.clipboardData.files];
    if (!pasted.length) return;
    e.preventDefault();
    void add(pasted);
  };

  const dropProps = {
    onDragOver: (e: DragEvent) => {
      if ([...e.dataTransfer.items].some((i) => i.kind === 'file')) e.preventDefault();
    },
    onDrop: (e: DragEvent) => {
      if (!e.dataTransfer.files.length) return;
      e.preventDefault();
      void add([...e.dataTransfer.files]);
    },
  };

  const selectedKeys = useMemo(() => {
    const set = new Set<string>();
    for (const f of files) {
      const src = fileSourceKeys.get(f);
      if (src) set.add(src);
    }
    return set;
  }, [files]);

  const removeBySource = (sourceKey: string) => {
    current.current = current.current.filter((f) => fileSourceKeys.get(f) !== sourceKey);
    setFiles(current.current);
  };

  const addAsync = async (load: () => Promise<File>) => {
    setProcessing((n) => n + 1);
    try {
      const file = await load();
      await add([file]);
    } finally {
      setProcessing((n) => n - 1);
    }
  };

  const button = (
    <>
      <input
        ref={input}
        type="file"
        accept={FILE_ACCEPT}
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files) void add([...e.target.files]);
          e.target.value = '';
        }}
      />
      <AttachMediaPicker
        side={opts?.side}
        allowVideos
        uploadLabel="Upload from computer…"
        uploadHint="Images, videos & PDFs"
        selectedKeys={selectedKeys}
        full={files.length >= MAX_FILES}
        onUploadClick={() => input.current?.click()}
        onToggleMedia={async (item, selected) => {
          const key = mediaSourceKey(item.id);
          if (selected) {
            removeBySource(key);
            return;
          }
          await addAsync(async () => tagFileSource(await mediaFile(item), key));
        }}
        onTogglePin={async (boardId, pin, selected) => {
          const key = pinSourceKey(boardId, pin.file);
          if (selected) {
            removeBySource(key);
            return;
          }
          await addAsync(async () => tagFileSource(await pinFile(boardId, pin), key));
        }}
        trigger={
          <IconButton
            icon="attach"
            label="Attach files, generated media, or board pins"
            title="Attach from computer, Create, or Boards (or paste / drop files)"
          />
        }
      />
    </>
  );

  return {
    files,
    /** Picks still being shrunk; sending waits until there are none. */
    processing: processing > 0,
    error,
    button,
    add,
    onPaste,
    dropProps,
    remove: (i: number) => {
      current.current = current.current.filter((_, j) => j !== i);
      setFiles(current.current);
    },
    /** Put back files kept elsewhere (a thread that could not be sent). */
    replace: (list: File[]) => {
      current.current = list;
      setFiles(list);
    },
    /** Take out the files a message just sent; files picked while it was sending stay. */
    clearSent: (sent: File[]) => {
      current.current = current.current.filter((f) => !sent.includes(f));
      setFiles(current.current);
      setError('');
    },
    clear: () => {
      current.current = [];
      setFiles([]);
      setError('');
    },
  };
}

/** Thumbnails of the files about to be sent, each with a remove button. */
export function AttachmentTray({ files, onRemove }: { files: File[]; onRemove: (i: number) => void }) {
  const urls = useObjectUrls(files);
  if (!files.length) return null;
  return (
    <div className="attach-tray">
      {files.map((f, i) => (
        <span key={urls[i] ?? `${i}:${f.name}`} className="attach-thumb" title={f.name}>
          {isPdf(f.type) ? (
            <span className="attach-pdf">PDF</span>
          ) : isVideo(f.type) ? (
            <>
              {urls[i] ? <video src={urls[i]} muted playsInline preload="metadata" aria-label={f.name} /> : null}
              <span className="attach-video-badge" aria-hidden>
                <Icon name="play" size={11} />
              </span>
            </>
          ) : urls[i] ? (
            <img src={urls[i]} alt={f.name} />
          ) : null}
          <IconButton icon="close" label={`Remove ${f.name}`} className="attach-remove" onClick={() => onRemove(i)} />
        </span>
      ))}
    </div>
  );
}

/**
 * blob: URLs for files, made and revoked by the same effect: one made in render and revoked in a
 * cleanup breaks when React runs the effects twice (Strict Mode), as for files already there on mount.
 */
function useObjectUrls(files: File[]): string[] {
  const [urls, setUrls] = useState<string[]>([]);
  useEffect(() => {
    const made = files.map((f) => URL.createObjectURL(f));
    setUrls(made);
    return () => made.forEach((u) => URL.revokeObjectURL(u));
  }, [files]);
  return urls.length === files.length ? urls : [];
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
    attachmentBlob(threadId, attachment.file).then(
      (blob) => {
        const url = URL.createObjectURL(blob);
        setFailed(false);
        const a = document.createElement('a');
        a.href = url;
        a.download = attachment.name;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      },
      () => {
        setFailed(true);
        toast.error({ title: `Could not open ${attachment.name}` });
      },
    );
  return (
    <button type="button" className="message-file cr-focusable" title={failed ? `${attachment.name} could not be loaded` : `Save ${attachment.name}`} onClick={() => void save()}>
      <span className="message-file-kind">PDF</span>
      <span className="message-file-name">{attachment.name}</span>
    </button>
  );
}

function MessageImage({ threadId, attachment }: { threadId: string; attachment: Attachment }) {
  const video = isVideo(attachment.mime);
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const videoEl = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    setFailed(false);
    return displayBlob(
      attachmentBlob(threadId, attachment.file),
      (u) => setUrl(u),
      () => setFailed(true),
    );
  }, [threadId, attachment.file, attempt]);

  const dismiss = () => {
    setOpen(false);
    requestAnimationFrame(() => trigger.current?.focus());
  };

  // Images open in the zoomable ImageLightbox, which handles its own keys; videos play in a plain dialog.
  useEffect(() => {
    if (!open || !video) return;
    closeBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        dismiss();
      } else if (e.key === 'Tab') {
        if (!videoEl.current) {
          e.preventDefault();
          closeBtn.current?.focus();
        } else {
          const active = document.activeElement;
          const inside = active === closeBtn.current || active === videoEl.current;
          if (!inside) {
            e.preventDefault();
            closeBtn.current?.focus();
          } else if (active === closeBtn.current && e.shiftKey) {
            e.preventDefault();
            videoEl.current.focus();
          } else if (active === videoEl.current && !e.shiftKey) {
            e.preventDefault();
            closeBtn.current?.focus();
          }
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, video]);

  const inlineVideoRef = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = inlineVideoRef.current;
    if (!v || !video || !url || typeof IntersectionObserver === 'undefined') return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) void v.play().catch(() => undefined);
        else v.pause();
      },
      { rootMargin: '120px' },
    );
    io.observe(v);
    return () => io.disconnect();
  }, [video, url]);

  let body: ReactNode;
  if (failed) body = <span className="message-image-missing">{attachment.name} · Retry</span>;
  else if (!url) body = <span className="message-image-loading" />;
  else if (video)
    body = (
      <>
        <video ref={inlineVideoRef} src={url} muted loop playsInline preload="metadata" aria-label={attachment.name} />
        <span className="pin-card__video-badge" aria-hidden>
          <Icon name="play" size={11} />
          Video
        </span>
      </>
    );
  else body = <img src={url} alt={attachment.name} loading="lazy" decoding="async" />;

  const image = (
    <button
      ref={trigger}
      type="button"
      className="message-image cr-focusable"
      aria-label={failed ? `Retry loading ${attachment.name}` : video ? `Play ${attachment.name}` : `View ${attachment.name}`}
      onClick={() => {
        if (failed) setAttempt((n) => n + 1);
        else if (url) setOpen(true);
      }}
    >
      {body}
    </button>
  );
  return (
    <>
      {/* Loaded: Pin on hover, to put it on a board. */}
      {url && !failed ? (
        <PinnableImage threadId={threadId} file={attachment.file}>
          {image}
        </PinnableImage>
      ) : (
        image
      )}
      {open && url && !video ? <ImageLightbox src={url} alt={attachment.name} onClose={dismiss} /> : null}
      {open && url && video
        ? createPortal(
            <div className="image-lightbox" role="dialog" aria-modal="true" aria-label={attachment.name} onClick={dismiss}>
              <IconButton
                ref={closeBtn}
                icon="close"
                label="Close video"
                className="image-lightbox__close"
                onClick={(e) => {
                  e.stopPropagation();
                  dismiss();
                }}
              />
              <video ref={videoEl} src={url} controls autoPlay loop playsInline onClick={(e) => e.stopPropagation()} />
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

/** Picked files shown as in a sent message, before the conductor has them (a thread being started). */
export function LocalMessageImages({ files }: { files: File[] }) {
  const urls = useObjectUrls(files);
  if (!files.length) return null;
  return (
    <div className="message-images">
      {files.map((f, i) =>
        isPdf(f.type) ? (
          <span key={urls[i] ?? `${i}:${f.name}`} className="message-file">
            <span className="message-file-kind">PDF</span>
            <span className="message-file-name">{f.name}</span>
          </span>
        ) : isVideo(f.type) ? (
          <span key={urls[i] ?? `${i}:${f.name}`} className="message-image">
            {urls[i] ? <video src={urls[i]} muted playsInline preload="metadata" aria-label={f.name} /> : null}
            <span className="pin-card__video-badge" aria-hidden>
              <Icon name="play" size={11} />
              Video
            </span>
          </span>
        ) : (
          <span key={urls[i] ?? `${i}:${f.name}`} className="message-image">
            {urls[i] ? <img src={urls[i]} alt={f.name} /> : null}
          </span>
        ),
      )}
    </div>
  );
}

/** What stays in a composer once its message is sent: what was typed after the sent text, else all of it. */
export function afterSend(now: string, sent: string): string {
  if (!now.startsWith(sent)) return now;
  const rest = now.slice(sent.length);
  // Only what was typed after it, on a new line or after a space: "cat" sent while "catalog" is typed is not "alog".
  if (rest && !/^\s/.test(rest)) return now;
  return rest.replace(/^[ \t]*\n|^[ \t]+/, '');
}

// What was being written in a composer that is not on screen, by composer: back on it, it is still there.
const drafts = new Map<string, { text: string; files: File[] }>();

/**
 * Adds files to a composer's kept draft (`key` as useDraft's; New thread's is 'new:') before it
 * opens, with the checks a pick there gets. Resolves with what was left out, and why ('' for nothing).
 */
export async function addToDraft(key: string, files: File[]): Promise<string> {
  const prepared = await prepareFiles(files);
  // The draft as it is now, after the work above: anything typed or picked meanwhile stays.
  const kept = drafts.get(key);
  const { kept: next, problems } = fitFiles(kept?.files ?? [], prepared);
  drafts.set(key, { text: kept?.text ?? '', files: next });
  // A composer already open on it shows them at once.
  window.dispatchEvent(new CustomEvent(DRAFT_ADDED, { detail: key }));
  return problems;
}
const DRAFT_ADDED = 'crew:draft-added';

/** A composer's text and attachments, kept under `key` while you are elsewhere in the app (null: not kept). */
export function useDraft(key: string | null, opts?: { side?: 'top' | 'bottom' }) {
  const [text, setText] = useState(() => (key && drafts.get(key)?.text) || '');
  const images = useAttachments(key ? drafts.get(key)?.files : undefined, opts);
  // Files added to this draft from elsewhere while it is open (Start thread with pins).
  useEffect(() => {
    if (!key) return;
    const onAdded = (e: Event) => {
      const files = (e as CustomEvent<string>).detail === key ? drafts.get(key)?.files : undefined;
      if (files) images.replace(files);
    };
    window.addEventListener(DRAFT_ADDED, onAdded);
    return () => window.removeEventListener(DRAFT_ADDED, onAdded);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!key) return;
    if (text || images.files.length) drafts.set(key, { text, files: images.files });
    else drafts.delete(key);
  }, [key, text, images.files]);
  /** Sent, and the composer is left at once: nothing to bring back. */
  const forget = () => {
    if (key) drafts.delete(key);
  };
  /** A message went out: out of the kept draft too, for a composer closed while it was sending. */
  const sent = (sentText: string, sentFiles: File[]) => {
    const kept = key ? drafts.get(key) : undefined;
    if (!key || !kept) return;
    const left = { text: afterSend(kept.text, sentText), files: kept.files.filter((f) => !sentFiles.includes(f)) };
    if (left.text || left.files.length) drafts.set(key, left);
    else drafts.delete(key);
  };
  return { text, setText, images, forget, sent };
}
