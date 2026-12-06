// Reading a design frame's html the way a browser tokenises it, without a DOM: one small pass that
// knows comments, raw text elements (<style>, <script>, …), quoted and unquoted attribute values and
// character references. The conductor (turning a saved page back into a frame, checking which files
// a frame names), the renderer and the app (resolving those files for display and export) all use
// it, so they agree on what a frame names: a regular expression over the text cannot tell a url in
// a <style> block from the same characters in a comment, a CSS string or another attribute.

export interface HtmlAttr {
  /** Lowercase, as the browser reads it. */
  name: string;
  /** Decoded (character references resolved). */
  value: string;
  /** Where the raw value is in the text (without its quotes); both -1 for an attribute without a value. */
  valueStart: number;
  valueEnd: number;
  quote: '"' | "'" | '';
}

export type HtmlToken =
  | { type: 'text'; start: number; end: number }
  | { type: 'comment'; start: number; end: number }
  /** <!doctype …>, <?…>, <!…>. */
  | { type: 'decl'; start: number; end: number }
  /** `ambiguous`: see the raw token after it. */
  | { type: 'start'; start: number; end: number; name: string; attrs: HtmlAttr[]; selfClosing: boolean; ambiguous?: true }
  | { type: 'end'; start: number; end: number; name: string }
  /**
   * The content of a raw text element (<style>, <script>, <textarea>, <title>, …), up to its end tag.
   * `ambiguous`: a browser may read it as text or as markup (below), so it is no use to read: it runs
   * through its end tag as either reading finds it, and everything that draws a frame takes it out
   * with its start tag (withoutNestedPages).
   */
  | { type: 'raw'; start: number; end: number; name: string; ambiguous?: true };

/** Elements whose content is text up to their own end tag, as a browser reads them. */
const RAW_TEXT = new Set(['style', 'script', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);
/** Ambiguous elements inside ambiguous ones this deep: the rest of the html is one region. */
const AMBIGUOUS_DEPTH = 16;

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  colon: ':',
  sol: '/',
  bsol: '\\',
  period: '.',
  comma: ',',
  lpar: '(',
  rpar: ')',
  semi: ';',
  equals: '=',
  quest: '?',
  excl: '!',
  num: '#',
  percnt: '%',
  plus: '+',
  lowbar: '_',
  hyphen: '-',
  dash: '-',
  Tab: '\t',
  NewLine: '\n',
  grave: '`',
  commat: '@',
  dollar: '$',
  ast: '*',
  lsqb: '[',
  rsqb: ']',
  lcub: '{',
  rcub: '}',
};

/** Character references resolved in one pass, so "&amp;quot;" stays "&quot;" (decoded once, never twice). */
export function decodeHtml(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g, (match, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name !== undefined) return NAMED[name] ?? NAMED[name.toLowerCase()] ?? match;
    const code = dec !== undefined ? Number(dec) : parseInt(hex!, 16);
    if (!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return '\ufffd';
    return String.fromCodePoint(code);
  });
}

/** Text for an attribute value in double quotes (or for a text node): the characters that would end or change it. */
export function escapeHtmlAttr(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const isSpace = (c: string | undefined) => c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f';

/**
 * The tokens of html, in order, covering every character once.
 *
 * Where a browser's reading depends on more than the text, a raw text element is marked ambiguous
 * (Chrome and Electron checked): a <noscript> is text where scripts may run (a render, an export) but
 * markup where they may not (the artboard's sandboxed frames), so "<noscript><iframe srcdoc>" is a
 * nested page there. And after an <svg> or a <math> the browser may be in foreign content, where
 * <style>, <title>, <script>, <textarea> and the rest are plain elements whose content is markup
 * ("<svg><style><p><iframe srcdoc>" is a nested page), except at the points where html comes back
 * (foreignObject, desc, title, mtext, …). Telling those apart needs the browser's whole tree; so inside
 * an <svg> or a <math> (and for the rest of the frame once one of those points was seen in it), such
 * an element whose content holds a "<" is ambiguous (one that holds none reads the same either way:
 * an icon's <style> stays). After a plain logo's </svg>, a <style> is a <style> again. <template> content is markup either way, as
 * here.
 */
/** Elements of svg and MathML whose content is html again. */
const HTML_INSIDE_FOREIGN = new Set(['foreignobject', 'desc', 'title', 'annotation-xml', 'mi', 'mo', 'mn', 'ms', 'mtext']);

export function tokenizeHtml(html: string): HtmlToken[] {
  return tokenize(html, 0, false, null, 0).tokens;
}

/**
 * Tokens from `from`; with `until`, only up to and including the first end tag of that name (the end
 * of an ambiguous element read as markup). `foreign`: the text is, or may be, inside an <svg> or <math>.
 */
function tokenize(html: string, from: number, foreign: boolean, until: string | null, depth: number): { tokens: HtmlToken[]; end: number } {
  const out: HtmlToken[] = [];
  const n = html.length;
  let i = from;
  let textStart = from;
  /** The <svg> and <math> elements open here. Once they close, html reads as html again. */
  const open: string[] = [];
  const flushText = (to: number) => {
    if (to > textStart) out.push({ type: 'text', start: textStart, end: to });
  };
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt < 0) break;
    i = lt;
    if (html.startsWith('<!--', i)) {
      flushText(i);
      // "<!-->" and "<!--->" end at once, as in a browser.
      let end: number;
      if (html.startsWith('>', i + 4)) end = i + 5;
      else if (html.startsWith('->', i + 4)) end = i + 6;
      else {
        const close = html.indexOf('-->', i + 4);
        end = close < 0 ? n : close + 3;
      }
      out.push({ type: 'comment', start: i, end });
      i = textStart = end;
      continue;
    }
    const next = html[i + 1];
    if (next === '!' || next === '?') {
      flushText(i);
      const close = html.indexOf('>', i + 2);
      const end = close < 0 ? n : close + 1;
      out.push({ type: 'decl', start: i, end });
      i = textStart = end;
      continue;
    }
    const closing = next === '/';
    const nameAt = closing ? i + 2 : i + 1;
    if (!/[A-Za-z]/.test(html[nameAt] ?? '')) {
      // "</>" is dropped by a browser, "</ x>" is a bogus comment; a lone "<" is text.
      if (closing && html[nameAt] === '>') {
        flushText(i);
        out.push({ type: 'comment', start: i, end: nameAt + 1 });
        i = textStart = nameAt + 1;
      } else if (closing && nameAt < n) {
        flushText(i);
        const close = html.indexOf('>', nameAt);
        const end = close < 0 ? n : close + 1;
        out.push({ type: 'comment', start: i, end });
        i = textStart = end;
      } else i += 1;
      continue;
    }
    flushText(i);
    let j = nameAt;
    while (j < n && !isSpace(html[j]) && html[j] !== '/' && html[j] !== '>') j++;
    const name = html.slice(nameAt, j).toLowerCase();
    const attrs: HtmlAttr[] = [];
    let selfClosing = false;
    // Attributes, up to the first > outside a quoted value.
    while (j < n) {
      while (j < n && (isSpace(html[j]) || (html[j] === '/' && html[j + 1] !== '>'))) j++;
      if (j >= n) break;
      if (html[j] === '>') {
        j++;
        break;
      }
      if (html[j] === '/' && html[j + 1] === '>') {
        selfClosing = true;
        j += 2;
        break;
      }
      const an = j;
      // The first character of a name may be "=" (a browser keeps it as part of the name).
      j++;
      while (j < n && !isSpace(html[j]) && html[j] !== '/' && html[j] !== '>' && html[j] !== '=') j++;
      const attrName = html.slice(an, j).toLowerCase();
      let k = j;
      while (k < n && isSpace(html[k])) k++;
      if (html[k] !== '=') {
        attrs.push({ name: attrName, value: '', valueStart: -1, valueEnd: -1, quote: '' });
        continue;
      }
      k++;
      while (k < n && isSpace(html[k])) k++;
      const q = html[k];
      if (q === '"' || q === "'") {
        const close = html.indexOf(q, k + 1);
        const vEnd = close < 0 ? n : close;
        attrs.push({ name: attrName, value: decodeHtml(html.slice(k + 1, vEnd)), valueStart: k + 1, valueEnd: vEnd, quote: q });
        j = close < 0 ? n : close + 1;
      } else {
        let e = k;
        while (e < n && !isSpace(html[e]) && html[e] !== '>') e++;
        attrs.push({ name: attrName, value: decodeHtml(html.slice(k, e)), valueStart: k, valueEnd: e, quote: '' });
        j = e;
      }
    }
    if (closing) {
      out.push({ type: 'end', start: i, end: j, name });
      i = textStart = j;
      // Its end tag closes an <svg> or <math>, and what was opened inside it.
      const at = open.lastIndexOf(name);
      if (at >= 0) open.length = at;
      if (until === name) return { tokens: out, end: j };
      continue;
    }
    const start: Extract<HtmlToken, { type: 'start' }> = { type: 'start', start: i, end: j, name, attrs, selfClosing };
    out.push(start);
    i = textStart = j;
    if ((name === 'svg' || name === 'math') && !selfClosing) open.push(name);
    // Inside these html comes back, and an "</svg>" there closes nothing in a browser: from here on
    // the count of open elements cannot be trusted, so the rest of the frame counts as foreign.
    else if (open.length && HTML_INSIDE_FOREIGN.has(name)) foreign = true;
    const inForeign = foreign || open.length > 0;
    if (RAW_TEXT.has(name)) {
      let stop = n;
      if (name !== 'plaintext') {
        const end = new RegExp(`</${name}[\\s/>]`, 'gi');
        end.lastIndex = i;
        const m = end.exec(html);
        if (m) stop = m.index;
      }
      if (name !== 'noscript' && !(inForeign && html.slice(i, stop).includes('<'))) {
        if (stop > i) out.push({ type: 'raw', start: i, end: stop, name });
        i = textStart = stop;
        continue;
      }
      // Read as text, it ends at its end tag; read as markup, at the first end tag of its name that
      // is a tag. Its region runs to the later of the two, so taking it out leaves the same page
      // either way.
      let regionEnd = n;
      if (depth < AMBIGUOUS_DEPTH) {
        const asText = stop < n ? tokenize(html, stop, inForeign, name, depth + 1).end : n;
        const asMarkup = tokenize(html, i, inForeign, name, depth + 1).end;
        regionEnd = Math.max(asText, asMarkup);
      }
      start.ambiguous = true;
      if (regionEnd > i) out.push({ type: 'raw', start: i, end: regionEnd, name, ambiguous: true });
      // Read as markup, it may have opened an <svg> or a <math> that the page goes on in.
      if (/<(?:svg|math)[\s/>]/i.test(html.slice(i, regionEnd))) foreign = true;
      i = textStart = regionEnd;
    }
  }
  flushText(n);
  return { tokens: out, end: n };
}

// ---------------------------------------------------------------------------
// Urls in CSS

export interface CssUrl {
  /** The url as CSS reads it (escapes and quotes taken off, trimmed). */
  url: string;
  /** Where its raw text is (inside the quotes, if any). */
  start: number;
  end: number;
  quoted: boolean;
  /** url(), an image-set() string, or an @import string. */
  kind: 'url' | 'image-set' | 'import';
}

/** Every url a piece of CSS names: url(…), the strings of image-set(…), and @import "…". Comments and other strings are passed over. */
export function cssUrls(css: string): CssUrl[] {
  const out: CssUrl[] = [];
  const n = css.length;
  /** Depth of image-set( … ) we are in: its plain strings are urls too. */
  const imageSetAt: number[] = [];
  let depth = 0;
  let importPending = false;
  let i = 0;
  const readString = (at: number): { value: string; end: number } => {
    const q = css[at]!;
    let j = at + 1;
    let value = '';
    while (j < n && css[j] !== q && css[j] !== '\n') {
      if (css[j] === '\\' && j + 1 < n) {
        value += css[j + 1];
        j += 2;
      } else value += css[j++];
    }
    return { value, end: j };
  };
  while (i < n) {
    const c = css[i]!;
    if (c === '/' && css[i + 1] === '*') {
      const close = css.indexOf('*/', i + 2);
      i = close < 0 ? n : close + 2;
      continue;
    }
    if (c === '"' || c === "'") {
      const s = readString(i);
      if (importPending) out.push({ url: s.value.trim(), start: i + 1, end: s.end, quoted: true, kind: 'import' });
      else if (imageSetAt.length && imageSetAt.at(-1) === depth) out.push({ url: s.value.trim(), start: i + 1, end: s.end, quoted: true, kind: 'image-set' });
      importPending = false;
      i = s.end + 1;
      continue;
    }
    if (c === '@' && /^@import\b/i.test(css.slice(i, i + 8))) {
      importPending = true;
      i += 7;
      continue;
    }
    if (c === ';' || c === '{' || c === '}') importPending = false;
    if (/[A-Za-z-]/.test(c) && (i === 0 || !/[A-Za-z0-9_-]/.test(css[i - 1]!))) {
      const word = /^[A-Za-z-][A-Za-z0-9_-]*/.exec(css.slice(i, i + 40))![0];
      const lower = word.toLowerCase();
      if (css[i + word.length] === '(') {
        if (lower === 'url') {
          let j = i + 4;
          while (j < n && isSpace(css[j])) j++;
          if (css[j] === '"' || css[j] === "'") {
            const s = readString(j);
            out.push({ url: s.value.trim(), start: j + 1, end: s.end, quoted: true, kind: importPending ? 'import' : 'url' });
            const close = css.indexOf(')', s.end);
            i = close < 0 ? n : close + 1;
          } else {
            const close = css.indexOf(')', j);
            let e = close < 0 ? n : close;
            while (e > j && isSpace(css[e - 1])) e--;
            out.push({ url: css.slice(j, e).replace(/\\(.)/g, '$1'), start: j, end: e, quoted: false, kind: importPending ? 'import' : 'url' });
            i = close < 0 ? n : close + 1;
          }
          importPending = false;
          continue;
        }
        depth += 1;
        if (lower === 'image-set' || lower === '-webkit-image-set') imageSetAt.push(depth);
        i += word.length + 1;
        continue;
      }
      i += word.length;
      continue;
    }
    if (c === '(') depth += 1;
    if (c === ')') {
      if (imageSetAt.at(-1) === depth) imageSetAt.pop();
      depth = Math.max(0, depth - 1);
    }
    i += 1;
  }
  return out;
}

/** CSS with each url `fn` gives a new value for swapped (fn answers undefined: left as it is). */
export function mapCssUrls(css: string, fn: (url: string, kind: CssUrl['kind']) => string | undefined): string {
  let out = '';
  let at = 0;
  for (const u of cssUrls(css)) {
    const next = fn(u.url, u.kind);
    if (next === undefined || next === u.url) continue;
    out += css.slice(at, u.start);
    // An unquoted url() keeps working with any address only in quotes.
    out += u.quoted ? next.replace(/[\\"']/g, '\\$&').replace(/\n/g, '\\a ') : /[\s()"'\\]/.test(next) ? `"${next.replace(/[\\"]/g, '\\$&')}"` : next;
    at = u.end;
  }
  return at ? out + css.slice(at) : css;
}

// ---------------------------------------------------------------------------
// Urls in html

/** Attributes whose value is one url, on any element. */
const URL_ATTRS = new Set(['src', 'href', 'xlink:href', 'poster', 'data', 'background', 'lowsrc', 'dynsrc']);
/** Attributes whose value is a list of image candidates ("a.png 1x, b.png 2x"). */
const SRCSET_ATTRS = new Set(['srcset', 'imagesrcset']);

export interface HtmlUrlPlace {
  /** The element, lowercase. */
  tag: string;
  /** The attribute ("style" for an inline style), or "style-element" for a <style> block. */
  attr: string;
  /** For CSS: url(), image-set() or @import. */
  css?: CssUrl['kind'];
}

/** The candidates of a srcset value, with where each url sits in it. */
function srcsetUrls(value: string): Array<{ url: string; start: number; end: number }> {
  const out: Array<{ url: string; start: number; end: number }> = [];
  let i = 0;
  const n = value.length;
  while (i < n) {
    while (i < n && (isSpace(value[i]) || value[i] === ',')) i++;
    if (i >= n) break;
    const start = i;
    while (i < n && !isSpace(value[i])) i++;
    let end = i;
    // A url ends before trailing commas; descriptors follow up to the next comma.
    while (end > start && value[end - 1] === ',') end--;
    if (end > start) out.push({ url: value.slice(start, end), start, end });
    if (end === i) {
      while (i < n && value[i] !== ',') {
        if (value[i] === '(') {
          const close = value.indexOf(')', i);
          i = close < 0 ? n : close + 1;
        } else i++;
      }
    }
  }
  return out;
}

/** A value for an attribute that had `quote` (or none), written back so it reads as `value`. */
function attrText(value: string, quote: HtmlAttr['quote']): string {
  if (quote === "'") return value.replace(/&/g, '&amp;').replace(/'/g, '&#39;');
  if (quote === '"') return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return /^[^\s"'=<>`]+$/.test(value) ? value.replace(/&/g, '&amp;') : `"${value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`;
}

/**
 * Every url html names, where a browser would load one: url attributes (any case), every srcset
 * candidate, inline styles and <style> blocks (url(), image-set(), @import). Values are decoded.
 */
export function htmlUrls(html: string): Array<{ url: string } & HtmlUrlPlace> {
  const out: Array<{ url: string } & HtmlUrlPlace> = [];
  mapHtmlUrls(html, (url, place) => {
    out.push({ url, ...place });
    return undefined;
  });
  return out;
}

/**
 * html with each url `fn` gives a new value for swapped, in the places htmlUrls reads. Nothing
 * else changes: attributes and styles without a swap keep their exact text.
 */
export function mapHtmlUrls(html: string, fn: (url: string, place: HtmlUrlPlace) => string | undefined): string {
  const swaps: Array<{ start: number; end: number; text: string }> = [];
  for (const t of tokenizeHtml(html)) {
    // What a browser may read either way is never drawn (withoutNestedPages takes it out).
    if (t.type === 'raw' && t.ambiguous) continue;
    if (t.type === 'raw' && t.name === 'style') {
      const css = html.slice(t.start, t.end);
      const next = mapCssUrls(css, (url, kind) => fn(url, { tag: 'style', attr: 'style-element', css: kind }));
      if (next !== css) swaps.push({ start: t.start, end: t.end, text: next });
      continue;
    }
    if (t.type !== 'start') continue;
    for (const a of t.attrs) {
      if (a.valueStart < 0) continue;
      let next: string | undefined;
      if (URL_ATTRS.has(a.name)) {
        const url = a.value.trim();
        const swapped = url ? fn(url, { tag: t.name, attr: a.name }) : undefined;
        if (swapped !== undefined && swapped !== url) next = swapped;
      } else if (SRCSET_ATTRS.has(a.name)) {
        let value = a.value;
        let changed = false;
        for (const c of srcsetUrls(a.value).reverse()) {
          const swapped = fn(c.url, { tag: t.name, attr: a.name });
          if (swapped === undefined || swapped === c.url) continue;
          value = value.slice(0, c.start) + swapped + value.slice(c.end);
          changed = true;
        }
        if (changed) next = value;
      } else if (a.name === 'style') {
        const css = mapCssUrls(a.value, (url, kind) => fn(url, { tag: t.name, attr: 'style', css: kind }));
        if (css !== a.value) next = css;
      }
      if (next === undefined) continue;
      const text = attrText(next, a.quote);
      // An unquoted value that needs quotes now gets them in place of the bare one.
      swaps.push({ start: a.valueStart, end: a.valueEnd, text });
    }
  }
  if (!swaps.length) return html;
  swaps.sort((a, b) => a.start - b.start);
  let out = '';
  let at = 0;
  for (const s of swaps) {
    out += html.slice(at, s.start) + s.text;
    at = s.end;
  }
  return out + html.slice(at);
}

/** Elements whose src is a picture (a <source> may be a picture's or a video's: counted as a picture). */
const IMAGE_SRC_TAGS = new Set(['img', 'input', 'image', 'source']);
/** SVG elements whose href draws a picture. */
const IMAGE_HREF_TAGS = new Set(['image', 'feimage']);

/** Whether a url in this place is a picture drawn in the frame (not a link, a stylesheet, a video or a nested page). */
export function isImagePlace(place: HtmlUrlPlace): boolean {
  if (place.css) return place.css !== 'import';
  switch (place.attr) {
    case 'src':
    case 'lowsrc':
      return IMAGE_SRC_TAGS.has(place.tag);
    case 'href':
    case 'xlink:href':
      return IMAGE_HREF_TAGS.has(place.tag);
    case 'srcset':
    case 'poster':
    case 'background':
      return true;
    default:
      return false;
  }
}

/** Elements that would draw a page (or a plugin) inside a frame. */
const NESTED_PAGES = new Set(['iframe', 'frame', 'frameset', 'object', 'embed', 'portal', 'fencedframe', 'applet']);

/**
 * html without nested pages of any kind (<iframe src> or srcdoc, <frame>, <object>, <embed>, …),
 * as every place draws a frame: the artboard, an export and a render. A policy cannot keep them all
 * out (an <iframe srcdoc> loads nothing, so frame-src does not apply), so they are not there at all.
 * What an <object> holds for when it cannot load stays, as a browser would show it. Elements a
 * browser may read as text or as markup (a <noscript>; after an <svg>, a <style> holding a "<": see
 * tokenizeHtml) go too, whole, so every place draws the same page and none hides a nested one.
 */
export function withoutNestedPages(html: string): string {
  let out = '';
  let at = 0;
  for (const t of tokenizeHtml(html)) {
    if (((t.type === 'start' || t.type === 'raw') && t.ambiguous) || ((t.type === 'start' || t.type === 'end' || t.type === 'raw') && NESTED_PAGES.has(t.name))) {
      out += html.slice(at, t.start);
      at = t.end;
    }
  }
  return at ? out + html.slice(at) : html;
}

// ---------------------------------------------------------------------------
// A page's <body> inside a frame

/** Attributes of a page's <body> a frame keeps, on its <div data-crew-body> wrapper. */
export const CREW_BODY_ATTRS = new Set(['class', 'style', 'id', 'dir', 'lang']);

/** The <style> elements (with blank text and comments between them) html starts with, and the rest. */
export function splitLeadingStyles(html: string): { styles: string; rest: string } {
  const tokens = tokenizeHtml(html);
  let end = 0;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type === 'comment' || (t.type === 'text' && !html.slice(t.start, t.end).trim())) continue;
    if (t.type !== 'start' || t.name !== 'style') break;
    let j = i + 1;
    if (tokens[j]?.type === 'raw') j++;
    const close = tokens[j];
    if (close?.type !== 'end' || close.name !== 'style') break;
    end = close.end;
    i = j;
  }
  return { styles: html.slice(0, end).trim(), rest: html.slice(end) };
}

/**
 * A frame made from a page whose <body> had a class or a style: its <style> blocks, then one
 * <div data-crew-body> wrapper holding the body's content and those attributes. Null for any other
 * frame (or a wrapper with attributes a body would not have).
 */
export function liftCrewBody(html: string): { styles: string; attrs: { name: string; value: string }[]; inner: string } | null {
  if (!html.includes('data-crew-body')) return null;
  const { styles, rest } = splitLeadingStyles(html);
  const tokens = tokenizeHtml(rest);
  const blank = (t: HtmlToken) => t.type === 'comment' || (t.type === 'text' && !rest.slice(t.start, t.end).trim());
  let i = 0;
  while (i < tokens.length && blank(tokens[i]!)) i++;
  const open = tokens[i];
  if (open?.type !== 'start' || open.name !== 'div' || !open.attrs.some((a) => a.name === 'data-crew-body')) return null;
  if (open.attrs.some((a) => a.name !== 'data-crew-body' && !CREW_BODY_ATTRS.has(a.name))) return null;
  let depth = 1;
  let k = i + 1;
  for (; k < tokens.length; k++) {
    const t = tokens[k]!;
    if (t.type === 'start' && t.name === 'div') depth++;
    else if (t.type === 'end' && t.name === 'div' && --depth === 0) break;
  }
  if (k >= tokens.length || tokens.slice(k + 1).some((t) => !blank(t))) return null;
  return {
    styles,
    attrs: open.attrs.filter((a) => a.name !== 'data-crew-body').map((a) => ({ name: a.name, value: a.value })),
    inner: rest.slice(open.end, tokens[k]!.start),
  };
}

/** The frame form of a page's body: its leading <style> blocks, then the wrapper with the body's attributes around the rest. */
export function wrapCrewBody(styles: string, attrs: readonly { name: string; value: string }[], inner: string): string {
  const wrapper = `<div data-crew-body${attrs.map((a) => ` ${a.name}="${escapeHtmlAttr(a.value)}"`).join('')}>\n${inner.trim()}\n</div>`;
  return styles.trim() ? `${styles.trim()}\n${wrapper}` : wrapper;
}
