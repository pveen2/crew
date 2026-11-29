// API prices per model, for engines whose CLI reports tokens but no cost
// (Antigravity, for one). Claude Code and Grok report their own cost; that
// always wins.
//
// Prices come from LiteLLM's public price list, the same source T3 Code uses:
// fetched at most once a day, kept in ~/.crew/prices.json, and the last good
// copy is used while offline.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Usage } from '@crew/protocol';
import { paths } from './config.ts';

/**
 * Engines whose CLI reports no cost. Claude Code and Grok price their own turns
 * (a Claude turn without a cost was cut off before its result: left as is).
 */
export const LIST_PRICED_ENGINES: ReadonlySet<string> = new Set(['antigravity', 'codex']);

const PRICES_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const cacheFile = () => join(paths.home, 'prices.json');

/** Dollars per token. */
export interface Rate {
  input: number;
  output: number;
  cacheRead: number;
}

let table = new Map<string, Rate>();
let fetchedAt = 0;
let refreshing: Promise<boolean> | null = null;
const listeners: Array<() => void> = [];
/** Runs after every fresh price list. */
export function onPrices(fn: () => void): void {
  listeners.push(fn);
}

/** After a failed fetch, wait before trying again rather than trying on every turn. */
let retryAt = 0;

/** LiteLLM prefixes for the model makers' own APIs; their price wins over resellers'. */
const MAKERS = new Set(['gemini', 'openai', 'anthropic', 'xai']);

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * Builds the lookup table from LiteLLM's JSON. Every entry is kept under its full
 * key ("gemini/gemini-4-neon"); the bare name ("gemini-4-neon") is added too, at the
 * model maker's own price when resellers differ, and left out when that is unclear.
 */
export function parsePrices(doc: unknown): Map<string, Rate> {
  const out = new Map<string, Rate>();
  if (!doc || typeof doc !== 'object') return out;
  const bare = new Map<string, { rate: Rate | null; own: boolean }>();
  for (const [name, raw] of Object.entries(doc as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue;
    const e = raw as Record<string, unknown>;
    const input = num(e.input_cost_per_token);
    const output = num(e.output_cost_per_token);
    // A model without both rates would be undercounted; leave it unpriced.
    if (input === null || output === null) continue;
    const rate = { input, output, cacheRead: num(e.cache_read_input_token_cost) ?? input };
    const key = name.trim().toLowerCase();
    out.set(key, rate);
    const slash = key.lastIndexOf('/');
    if (slash === -1) continue;
    const b = key.slice(slash + 1);
    const own = MAKERS.has(key.slice(0, slash));
    const held = bare.get(b);
    if (!held || (own && !held.own)) bare.set(b, { rate, own });
    else if (own === held.own && held.rate && !sameRate(held.rate, rate)) held.rate = null;
  }
  for (const [b, { rate }] of bare) if (rate && !out.has(b)) out.set(b, rate);
  return out;
}

function sameRate(a: Rate, b: Rate): boolean {
  return a.input === b.input && a.output === b.output && a.cacheRead === b.cacheRead;
}

/**
 * The price for a Crew model id: "gemini-4-neon-high", "antigravity/gemini-4-neon-high"
 * and "gemini-4-neon" all find Gemini 4 Neon. Effort suffixes do not change the price.
 */
export function rateFor(model: string, prices: Map<string, Rate> = table): Rate | null {
  const key = model.trim().toLowerCase();
  if (!key) return null;
  for (const k of [key, stripEffort(key)]) {
    const hit = prices.get(k) ?? prices.get(k.slice(k.lastIndexOf('/') + 1));
    if (hit) return hit;
  }
  return null;
}

function stripEffort(key: string): string {
  return key.replace(/-(minimal|low|medium|high|xhigh|max)$/, '');
}

/** Cost at API prices, or null when the model has no known price. Thinking tokens are part of output. */
export function costOf(model: string, u: Pick<Usage, 'inputTokens' | 'outputTokens' | 'cachedInputTokens'>, prices: Map<string, Rate> = table): number | null {
  const rate = rateFor(model, prices);
  if (!rate) return null;
  const cached = Math.min(u.cachedInputTokens ?? 0, u.inputTokens);
  return (u.inputTokens - cached) * rate.input + cached * rate.cacheRead + u.outputTokens * rate.output;
}

/** Fills in the cost of a usage the engine did not price. */
export function priceUsage(model: string, usage: Usage | undefined): Usage | undefined {
  if (!usage || usage.costUsd !== null || usage.inputTokens + usage.outputTokens === 0) return usage;
  const cost = costOf(model, usage);
  return cost === null ? usage : { ...usage, costUsd: cost };
}

/** Loads the kept copy; then fetches a fresh one when it is older than a day. True when prices changed. */
export async function loadPrices(): Promise<boolean> {
  if (fetchedAt === 0) {
    try {
      const kept = JSON.parse(readFileSync(cacheFile(), 'utf8')) as { fetchedAt: number; prices: unknown };
      table = parsePrices(kept.prices);
      fetchedAt = Number(kept.fetchedAt) || 1;
    } catch {
      // No copy yet.
    }
  }
  if ((Date.now() - fetchedAt < MAX_AGE_MS && table.size) || Date.now() < retryAt) return false;
  refreshing ??= refresh().finally(() => (refreshing = null));
  return refreshing;
}

async function refresh(): Promise<boolean> {
  try {
    const res = await fetch(PRICES_URL, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const doc = (await res.json()) as unknown;
    const next = parsePrices(doc);
    if (next.size < 100) throw new Error('price list looks incomplete');
    table = next;
    fetchedAt = Date.now();
    try {
      writeFileSync(cacheFile(), JSON.stringify({ fetchedAt, prices: doc }), { mode: 0o600 });
    } catch (err) {
      console.warn(`Could not keep model prices (${(err as Error).message}).`);
    }
    for (const fn of listeners) fn();
    return true;
  } catch (err) {
    console.warn(`Could not fetch model prices (${(err as Error).message}); ${table.size ? 'using the kept copy' : 'unpriced tokens stay unpriced'}.`);
    retryAt = Date.now() + 60 * 60 * 1000;
    return false;
  }
}
