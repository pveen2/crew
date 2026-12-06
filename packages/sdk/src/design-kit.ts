// The team's design kit: what every design frame is drawn with. It lives in the team folder's
// design/ folder, next to crew.config.ts:
//
//   design/kit.css    @font-face rules, custom properties and base styles. url(...)s are relative
//                     to design/ (fonts/brand.woff2, logo.svg).
//   design/kit.json   optional: { "fonts": [...], "sizes": [...], "colors": [...] }, each a list of
//                     { label, value, hex? } for the text toolbar. A list given here is used as it is.
//                     A font may say its face too: { label, value, style: "italic", weight: 300 }.
//                     And "grid": { color?, breakpoints: [{ minWidth, columns, gutter?, margin? }] },
//                     the column grid the owner can show over frames.
//   design/<files>    the fonts, logos and images kit.css names.
//
// A list kit.json leaves out is read from kit.css, by these names:
//   --color-<name>: #rrggbb     a colour: value var(--color-<name>), label "<Name>"
//   --type-<number>: ...        a type size: value var(--type-<number>), label "<number>"
//   --font-<name>: <families>   a font: value var(--font-<name>), label its first family
// Without --font-* properties the families of the @font-face rules are offered instead.
// A font whose style or weight kit.json leaves out takes them from its family's @font-face rule,
// when the family has exactly one (a serif that only comes as an italic at 300).
// Without a design/ folder Crew's plain default kit is used: system fonts, a few neutral colours.

import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { extname, join, sep } from 'node:path';
import { DESIGN_FILE, designGridAt, designRefs, type DesignKit, type DesignKitChoice, type DesignKitGrid } from '@crew/protocol';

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

/** The default kit's grid: twelve plain columns at every width. */
export const DEFAULT_KIT_GRID: DesignKitGrid = { color: '#ff4d8d', breakpoints: [{ minWidth: 0, columns: 12 }] };

let defaultLoaded: LoadedDesignKit | undefined;
export function defaultKit(): LoadedDesignKit {
  if (!defaultLoaded) {
    const css = DEFAULT_KIT_CSS;
    const derived = deriveChoices(css);
    defaultLoaded = {
      kit: { version: `default-${hash(css).slice(0, 12)}`, css, ...derived, grid: DEFAULT_KIT_GRID },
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
      fonts: withFaces(given.fonts ?? derived.fonts, css),
      sizes: given.sizes ?? derived.sizes,
      colors: given.colors ?? derived.colors,
      ...(given.grid ? { grid: given.grid } : {}),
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
    const choice: DesignKitChoice = { label, value: v, ...(hex ? { hex } : {}) };
    if (field === 'fonts') {
      if (o.style !== undefined) {
        const style = faceStyle(o.style);
        if (style) choice.style = style;
        else warnings.push(`design/kit.json: the font "${label}" has style ${JSON.stringify(o.style)}; use "normal" or "italic".`);
      }
      if (o.weight !== undefined) {
        const weight = faceWeight(o.weight);
        if (weight) choice.weight = weight;
        else warnings.push(`design/kit.json: the font "${label}" has weight ${JSON.stringify(o.weight)}; use a number from 1 to 1000.`);
      }
    }
    out.push(choice);
  }
  return out;
}

/** "normal" or "italic" ("oblique" is drawn as the italic), else undefined. */
function faceStyle(value: unknown): 'normal' | 'italic' | undefined {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (v === 'normal') return 'normal';
  if (v === 'italic' || v.startsWith('oblique')) return 'italic';
  return undefined;
}

/** One weight, 1–1000 ("normal" 400, "bold" 700), else undefined (a range like "300 700" too). */
function faceWeight(value: unknown): number | undefined {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : value;
  if (v === 'normal') return 400;
  if (v === 'bold') return 700;
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+(?:\.\d+)?$/.test(v) ? Number(v) : NaN;
  return n >= 1 && n <= 1000 ? n : undefined;
}

const MAX_GRID_COLUMNS = 48;

function gridOf(value: unknown, warnings: string[]): DesignKitGrid | undefined {
  if (value === undefined) return undefined;
  const o = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  if (!o || !Array.isArray(o.breakpoints)) {
    warnings.push('design/kit.json: "grid" must be { "breakpoints": [{ "minWidth", "columns", "gutter"?, "margin"? }], "color"? }; it was left out.');
    return undefined;
  }
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 10_000 ? v : undefined);
  const breakpoints: DesignKitGrid['breakpoints'] = [];
  for (const item of o.breakpoints) {
    const b = item && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const minWidth = num(b.minWidth ?? 0);
    const columns = typeof b.columns === 'number' && Number.isInteger(b.columns) && b.columns >= 1 && b.columns <= MAX_GRID_COLUMNS ? b.columns : undefined;
    const gutter = b.gutter === undefined ? 0 : num(b.gutter);
    const margin = b.margin === undefined ? 0 : num(b.margin);
    if (minWidth === undefined || columns === undefined || gutter === undefined || margin === undefined) {
      warnings.push(`design/kit.json: a grid breakpoint needs a minWidth (pixels, 0 or more) and columns (1 to ${MAX_GRID_COLUMNS}); gutter and margin are pixels. It was left out.`);
      continue;
    }
    if (breakpoints.some((x) => x.minWidth === minWidth)) {
      warnings.push(`design/kit.json: two grid breakpoints have minWidth ${minWidth}; the second was left out.`);
      continue;
    }
    breakpoints.push({ minWidth, columns, ...(gutter ? { gutter } : {}), ...(margin ? { margin } : {}) });
  }
  if (!breakpoints.length) return undefined;
  breakpoints.sort((a, b) => a.minWidth - b.minWidth);
  let color: string | undefined;
  if (o.color !== undefined) {
    color = typeof o.color === 'string' ? hex6(o.color) : undefined;
    if (!color) warnings.push('design/kit.json: the grid\'s "color" must be a hex colour like "#3d7bff"; the default was used.');
  }
  return { ...(color ? { color } : {}), breakpoints };
}

export function parseKitJson(text: string, warnings: string[] = []): Partial<Pick<DesignKit, 'fonts' | 'sizes' | 'colors' | 'grid'>> {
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
  const grid = gridOf(o.grid, warnings);
  return { ...(fonts ? { fonts } : {}), ...(sizes ? { sizes } : {}), ...(colors ? { colors } : {}), ...(grid ? { grid } : {}) };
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

/** The custom properties of css, first definition wins. */
function customProps(plain: string): Map<string, string> {
  const props = new Map<string, string>();
  for (const m of plain.matchAll(/(--[A-Za-z0-9_-]+)\s*:\s*([^;}]+)/g)) {
    if (!props.has(m[1]!)) props.set(m[1]!, m[2]!.trim());
  }
  return props;
}

/** Each @font-face family's faces (by family, lower case): their style and weight as written. */
function fontFaces(plain: string): Map<string, Array<{ style: unknown; weight: unknown }>> {
  const out = new Map<string, Array<{ style: unknown; weight: unknown }>>();
  for (const face of plain.matchAll(/@font-face\s*{([^}]*)}/g)) {
    const body = face[1]!;
    const fam = /font-family\s*:\s*([^;]+)/.exec(body)?.[1];
    const family = fam ? firstFamily(fam).toLowerCase() : '';
    if (!family) continue;
    const style = /font-style\s*:\s*([^;]+)/.exec(body)?.[1]?.trim() ?? 'normal';
    const weight = /font-weight\s*:\s*([^;]+)/.exec(body)?.[1]?.trim() ?? 'normal';
    out.set(family, [...(out.get(family) ?? []), { style, weight }]);
  }
  return out;
}

/** The first family a font value names, through custom properties (var(--font-serif) → "Georgia"). */
function familyOf(value: string, props: Map<string, string>, depth = 0): string {
  const v = /^var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,([^)]*))?\)$/.exec(value.trim());
  if (v) {
    const next = props.get(v[1]!) ?? v[2]?.trim();
    return next && depth < 8 ? familyOf(next, props, depth + 1) : '';
  }
  return firstFamily(value);
}

/**
 * Fonts with the style and weight kit.json left out taken from their family's @font-face rule, when
 * the family has exactly one: switching to it then asks for the face that exists, not a slanted or
 * bolded copy of another.
 */
export function withFaces(fonts: DesignKitChoice[], css: string): DesignKitChoice[] {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const faces = fontFaces(plain);
  if (!faces.size) return fonts;
  const props = customProps(plain);
  return fonts.map((f) => {
    if (f.style && f.weight) return f;
    const list = faces.get(familyOf(f.value, props).toLowerCase());
    if (list?.length !== 1) return f;
    const style = f.style ?? faceStyle(list[0]!.style);
    const weight = f.weight ?? faceWeight(list[0]!.weight);
    return { ...f, ...(style ? { style } : {}), ...(weight ? { weight } : {}) };
  });
}

/** The text toolbar's choices, read from the kit's css (see the top of this file). */
export function deriveChoices(css: string): Pick<DesignKit, 'fonts' | 'sizes' | 'colors'> {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const props = customProps(plain);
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
  const font = (c: DesignKitChoice) => {
    const face = [c.style ? `font-style: ${c.style}` : '', c.weight ? `font-weight: ${c.weight}` : ''].filter(Boolean).join('; ');
    return `${c.label} (font-family: ${c.value}${face ? `; ${face}` : ''})`;
  };
  const faced = kit.fonts.some((c) => c.style || c.weight);
  return (
    `Every frame loads the team's design kit. Fonts: ${list(kit.fonts, font)}. ` +
    (faced ? 'Write a font with its style and weight as listed: the toolbar sets and recognises all of them together. ' : '') +
    `Type sizes, named by pixel size: ${list(kit.sizes, (c) => c.value)}. ` +
    `Colours: ${list(kit.colors, (c) => `${c.value}${c.hex ? ` ${c.hex}` : ''}`)}. ` +
    'Use these for every font, font size and text colour, so the owner can change them with the toolbar. ' +
    'Kit files (fonts, logos) are named kit/<file>.' +
    gridGuide(kit.grid)
  );
}

/** Widths agents' frames often have, to say what the grid is at each. */
const GUIDE_WIDTHS = [1080, 1200, 1440, 390];

/** The grid in words: columns per frame width, so an agent can say which lines a block sits on. */
export function gridGuide(grid: DesignKitGrid | undefined): string {
  if (!grid?.breakpoints.length) return '';
  const px = (n: number) => `${Math.round(n * 100) / 100}px`;
  const sorted = [...grid.breakpoints].sort((a, b) => a.minWidth - b.minWidth);
  const parts = sorted.map((b, i) => {
    const next = sorted[i + 1];
    const range = i === 0 && next ? `frames narrower than ${next.minWidth}px` : next ? `frames ${b.minWidth}px to ${next.minWidth - 1}px wide` : i === 0 ? 'every frame' : `frames ${b.minWidth}px wide and up`;
    const extra = [b.gutter ? `${px(b.gutter)} gutters` : 'no gutters', b.margin ? `${px(b.margin)} margins` : 'no side margins'].join(', ');
    return `${range}: ${b.columns} columns, ${extra}`;
  });
  const examples = GUIDE_WIDTHS.map((w) => {
    const g = designGridAt(grid, w);
    return g ? `${w}px wide: ${g.columns} columns of ${px(g.column)}` : '';
  }).filter(Boolean);
  return (
    ` The kit's column grid (the owner can show it over every frame): ${parts.join('; ')}. ` +
    `Columns divide the frame's width less the margins and gutters equally (${examples.join('; ')}); column n starts at margin + (n - 1) × (column + gutter). ` +
    'Line blocks up with columns, and name them when you describe a layout (e.g. "the headline spans columns 2 to 9").'
  );
}
