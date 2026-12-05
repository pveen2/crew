// The team's design kit: what every design frame is drawn with. It lives in the team folder's
// design/ folder, next to crew.config.ts:
//
//   design/kit.css    @font-face rules, custom properties and base styles. url(...)s are relative
//                     to design/ (fonts/brand.woff2, logo.svg).
//   design/kit.json   optional: { "fonts": [...], "sizes": [...], "colors": [...] }, each a list of
//                     { label, value, hex? } for the text toolbar. A list given here is used as it is.
//   design/<files>    the fonts, logos and images kit.css names.
//
// A list kit.json leaves out is read from kit.css, by these names:
//   --color-<name>: #rrggbb     a colour: value var(--color-<name>), label "<Name>"
//   --type-<number>: ...        a type size: value var(--type-<number>), label "<number>"
//   --font-<name>: <families>   a font: value var(--font-<name>), label its first family
// Without --font-* properties the families of the @font-face rules are offered instead.
// Without a design/ folder Crew's plain default kit is used: system fonts, a few neutral colours.

import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { extname, join, sep } from 'node:path';
import { DESIGN_FILE, designRefs, type DesignKit, type DesignKitChoice } from '@crew/protocol';

/** What a kit file may be, by extension: fonts, images and the stylesheet. */
export const KIT_FILE_TYPES: Record<string, string> = {
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
};

/** A kit file bigger than this is not served (a font or a logo is far smaller). */
const MAX_KIT_FILE = 10 * 1024 * 1024;
/** kit.css and kit.json, each. */
const MAX_KIT_TEXT = 500_000;

export const DEFAULT_KIT_CSS = `:root{
--font-sans:-apple-system,BlinkMacSystemFont,"Helvetica Neue",Helvetica,Arial,sans-serif;
--font-serif:Georgia,"Times New Roman",serif;
--font-mono:ui-monospace,Menlo,Consolas,monospace;
--color-ink:#111111;
--color-white:#ffffff;
--color-grey:#6b6b6b;
--color-paper:#f4f2ee;
--color-accent:#2f5bea;
--type-12:12px;--type-14:14px;--type-16:16px;--type-20:20px;--type-24:24px;--type-32:32px;
--type-40:40px;--type-48:48px;--type-64:64px;--type-80:80px;--type-96:96px;--type-120:120px;--type-160:160px;
}
body{font-family:var(--font-sans);color:var(--color-ink);line-height:1.2}
h1,h2,h3,p{margin:0}`;

export interface LoadedDesignKit {
  kit: DesignKit;
  /** The design/ folder (real path), or null for the default kit. */
  dir: string | null;
  /** What went wrong reading the kit (it still works, with less). */
  warnings: string[];
  /** A file of the kit by its name after `kit/`, checked: inside design/, a known type, not too big. */
  file(name: string): { mime: string; data: Buffer } | undefined;
}

const cache = new Map<string, { key: string; loaded: LoadedDesignKit }>();

/**
 * The kit of the team at `teamRoot` (cached until one of its files changes). The design/ folder,
 * kit.css, kit.json and every file they name must really be inside the team folder: a link that
 * leads out of it (to another folder of this machine) is not followed.
 */
export function loadDesignKit(teamRoot: string): LoadedDesignKit {
  let dir: string | null = null;
  try {
    const root = realpathSync(teamRoot);
    const real = realpathSync(join(root, 'design'));
    if (real.startsWith(root + sep) && containedFile(real, 'kit.css')) dir = real;
  } catch {
    dir = null;
  }
  if (!dir) return defaultKit();
  const hit = cache.get(dir);
  if (hit && hit.key === statKey(dir, kitRefs(hit.loaded.kit.css))) return hit.loaded;
  const loaded = readKit(dir);
  cache.set(dir, { key: statKey(dir, kitRefs(loaded.kit.css)), loaded });
  return loaded;
}

let defaultLoaded: LoadedDesignKit | undefined;
export function defaultKit(): LoadedDesignKit {
  if (!defaultLoaded) {
    const css = DEFAULT_KIT_CSS;
    const derived = deriveChoices(css);
    defaultLoaded = {
      kit: { version: `default-${hash(css).slice(0, 12)}`, css, ...derived },
      dir: null,
      warnings: [],
      file: () => undefined,
    };
  }
  return defaultLoaded;
}

/** Sizes and times of kit.css, kit.json and the files kit.css names: changes when any of them does. */
function statKey(dir: string, refs: string[]): string {
  const parts: string[] = [];
  for (const name of ['kit.css', 'kit.json', ...refs]) {
    try {
      const st = statSync(join(dir, name));
      parts.push(`${name}:${st.size}:${st.mtimeMs}`);
    } catch {
      parts.push(`${name}:-`);
    }
  }
  return parts.join('|');
}

/** The `kit/<file>` names in rewritten kit css, without the `kit/`. */
function kitRefs(css: string): string[] {
  return designRefs(css, 'css')
    .filter((r) => r.startsWith('kit/'))
    .map((r) => r.slice('kit/'.length));
}

function hash(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** A plain file inside dir (links followed must stay inside), by its real path, or undefined. */
function containedFile(dir: string, name: string): string | undefined {
  try {
    const real = realpathSync(join(dir, name));
    if (!real.startsWith(dir + sep) || !statSync(real).isFile()) return undefined;
    return real;
  } catch {
    return undefined;
  }
}

/** A file inside dir by a DESIGN_FILE name: a real file there (links followed must stay inside), or undefined. */
function kitPath(dir: string, name: string): string | undefined {
  if (!DESIGN_FILE.test(name) || name.split('/').some((p) => p === '.' || p === '..')) return undefined;
  if (!KIT_FILE_TYPES[extname(name).toLowerCase()]) return undefined;
  return containedFile(dir, name);
}

/**
 * At most `max` bytes of a file found by its real path: opened without following a link (one put
 * there since it was checked is refused), and read no further than the cap even if it grew.
 */
function readCapped(real: string, max: number): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return undefined;
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (!n) break;
      off += n;
    }
    return buf.subarray(0, off);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** kit.css or kit.json, if it is a plain file inside design/ within the size cap. */
function readText(dir: string, name: string, warnings: string[]): string {
  const real = containedFile(dir, name);
  if (!real) return '';
  const data = readCapped(real, MAX_KIT_TEXT);
  if (!data) {
    warnings.push(`design/${name} is larger than ${MAX_KIT_TEXT} bytes (or could not be read) and was left out.`);
    return '';
  }
  return data.toString('utf8');
}

function readKit(dir: string): LoadedDesignKit {
  const warnings: string[] = [];
  const rawCss = readText(dir, 'kit.css', warnings);
  const css = rewriteKitUrls(rawCss, warnings);
  const jsonText = readText(dir, 'kit.json', warnings);
  const given = parseKitJson(jsonText, warnings);
  const derived = deriveChoices(css);
  // The version covers everything that changes how a frame looks: the css, the toolbar and the files.
  const h = createHash('sha256').update(css).update('\0').update(jsonText);
  for (const ref of kitRefs(css)) {
    const p = kitPath(dir, ref);
    const data = p ? readCapped(p, MAX_KIT_FILE) : undefined;
    if (!data) {
      warnings.push(`design/kit.css names ${ref}, which is not a font or image file in design/.`);
      continue;
    }
    h.update('\0').update(ref).update('\0').update(data);
  }
  for (const w of warnings) console.warn(`[design kit] ${w}`);
  return {
    kit: {
      version: h.digest('hex').slice(0, 16),
      css,
      fonts: given.fonts ?? derived.fonts,
      sizes: given.sizes ?? derived.sizes,
      colors: given.colors ?? derived.colors,
    },
    dir,
    warnings,
    file(name) {
      const p = kitPath(dir, name);
      const data = p ? readCapped(p, MAX_KIT_FILE) : undefined;
      return data ? { mime: KIT_FILE_TYPES[extname(name).toLowerCase()]!, data } : undefined;
    },
  };
}

/**
 * Relative url(...)s in kit.css become `kit/<file>`, the name frames are drawn with. Links to the
 * web, data: urls and fragments stay as they are; a path that leaves design/ is dropped.
 */
export function rewriteKitUrls(css: string, warnings: string[] = []): string {
  // Comments are passed over: a url(...) written in one is not a file.
  return css.replace(/\/\*[\s\S]*?\*\/|url\(\s*(["']?)([^"')]+?)\1\s*\)/g, (match, _q: string, raw: string | undefined) => {
    if (raw === undefined) return match;
    const url = raw.trim();
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(url)) return match;
    const clean = url.replace(/^\.\//, '').split(/[?#]/)[0]!;
    if (url.startsWith('/') || clean.split('/').some((p) => p === '..' || p === '.') || !DESIGN_FILE.test(clean)) {
      warnings.push(`design/kit.css: url(${url}) must name a file inside design/; it was left out.`);
      return 'url("")';
    }
    return `url("kit/${clean}")`;
  });
}

function choiceList(value: unknown, field: string, warnings: string[]): DesignKitChoice[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    warnings.push(`design/kit.json: "${field}" must be a list; it was read from kit.css instead.`);
    return undefined;
  }
  const out: DesignKitChoice[] = [];
  for (const item of value) {
    const o = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const label = typeof o.label === 'string' ? o.label.trim().slice(0, 60) : '';
    const v = typeof o.value === 'string' ? o.value.trim().slice(0, 300) : '';
    if (!label || !v || /[;{}<>]/.test(v)) {
      warnings.push(`design/kit.json: an entry in "${field}" needs a label and a CSS value; it was left out.`);
      continue;
    }
    const hex = typeof o.hex === 'string' && /^#[0-9a-f]{6}$/i.test(o.hex) ? o.hex.toLowerCase() : undefined;
    out.push({ label, value: v, ...(hex ? { hex } : {}) });
  }
  return out;
}

export function parseKitJson(text: string, warnings: string[] = []): Partial<Pick<DesignKit, 'fonts' | 'sizes' | 'colors'>> {
  if (!text.trim()) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    warnings.push('design/kit.json is not valid JSON; the toolbar is read from kit.css.');
    return {};
  }
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const fonts = choiceList(o.fonts, 'fonts', warnings);
  const sizes = choiceList(o.sizes, 'sizes', warnings);
  const colors = choiceList(o.colors, 'colors', warnings);
  return { ...(fonts ? { fonts } : {}), ...(sizes ? { sizes } : {}), ...(colors ? { colors } : {}) };
}

/** "#abc" or "#aabbcc" (any case) as "#aabbcc"; anything else undefined. */
function hex6(value: string): string | undefined {
  const v = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(v)) return v;
  if (/^#[0-9a-f]{3}$/.test(v)) return `#${[...v.slice(1)].map((c) => c + c).join('')}`;
  return undefined;
}

const titleCase = (name: string) => {
  const words = name.replace(/[-_]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** The first family of a font-family list, unquoted. */
function firstFamily(value: string): string {
  return value.split(',')[0]!.trim().replace(/^["']|["']$/g, '');
}

/** The text toolbar's choices, read from the kit's css (see the top of this file). */
export function deriveChoices(css: string): Pick<DesignKit, 'fonts' | 'sizes' | 'colors'> {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const props = new Map<string, string>();
  for (const m of plain.matchAll(/(--[A-Za-z0-9_-]+)\s*:\s*([^;}]+)/g)) {
    if (!props.has(m[1]!)) props.set(m[1]!, m[2]!.trim());
  }
  const colors: DesignKitChoice[] = [];
  const sizes: Array<DesignKitChoice & { n: number }> = [];
  const fonts: DesignKitChoice[] = [];
  for (const [name, value] of props) {
    let m: RegExpExecArray | null;
    if ((m = /^--color-([A-Za-z0-9_-]+)$/.exec(name))) {
      const hex = hex6(value);
      if (hex) colors.push({ label: titleCase(m[1]!), value: `var(${name})`, hex });
    } else if ((m = /^--type-(\d+(?:\.\d+)?)$/.exec(name))) {
      sizes.push({ label: m[1]!, value: `var(${name})`, n: Number(m[1]) });
    } else if (/^--font-[A-Za-z0-9_-]+$/.test(name)) {
      const family = firstFamily(value);
      if (family && !family.startsWith('var(')) fonts.push({ label: family.startsWith('-apple-system') ? 'System' : family, value: `var(${name})` });
    }
  }
  if (!fonts.length) {
    const seen = new Set<string>();
    for (const face of plain.matchAll(/@font-face\s*{([^}]*)}/g)) {
      const fam = /font-family\s*:\s*([^;]+)/.exec(face[1]!)?.[1];
      const family = fam ? firstFamily(fam) : '';
      if (!family || seen.has(family)) continue;
      seen.add(family);
      fonts.push({ label: family, value: `"${family}", sans-serif` });
    }
  }
  return { fonts, sizes: sizes.sort((a, b) => a.n - b.n).map(({ n: _n, ...c }) => c), colors };
}

/**
 * The kit in words, for agents' tool descriptions: what to write instead of raw fonts, sizes and
 * colours, so the owner can change them with the toolbar.
 */
export function designKitGuide(kit: DesignKit): string {
  const list = (items: DesignKitChoice[], show: (c: DesignKitChoice) => string) => (items.length ? items.map(show).join(', ') : 'none');
  return (
    `Every frame loads the team's design kit. Fonts: ${list(kit.fonts, (c) => `${c.value} (${c.label})`)}. ` +
    `Type sizes, named by pixel size: ${list(kit.sizes, (c) => c.value)}. ` +
    `Colours: ${list(kit.colors, (c) => `${c.value}${c.hex ? ` ${c.hex}` : ''}`)}. ` +
    'Use these for every font, font size and text colour, so the owner can change them with the toolbar. ' +
    'Kit files (fonts, logos) are named kit/<file>.'
  );
}
