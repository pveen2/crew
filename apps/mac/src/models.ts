// The models the owner can pick for the lead when starting a thread (and as the
// default in Settings). Model and effort are one choice. Specialists keep theirs.

import type { ConnectionStatus, Engine } from '@crew/protocol';

export interface LeadModel {
  /** `<engine>/<model>[@effort]`, as in agent.ts. */
  ref: string;
  engine: Engine;
  label: string;
}

export const LEAD_MODELS: LeadModel[] = [
  { ref: 'claude-code/opus@high', engine: 'claude-code', label: 'Opus 5.5 · high' },
  { ref: 'claude-code/sonnet@high', engine: 'claude-code', label: 'Sonnet · high' },
  { ref: 'codex/gpt-6.2-sol@high', engine: 'codex', label: 'GPT-6.2 Sol · high' },
  { ref: 'codex/gpt-6.2-astra@high', engine: 'codex', label: 'GPT-6.2 Astra · high' },
  { ref: 'antigravity/gemini-4-neon-high', engine: 'antigravity', label: 'Gemini 4 Neon · high' },
  { ref: 'grok/grok-4.6', engine: 'grok', label: 'Grok 4.6' },
];

const CONNECTION: Record<Engine, ConnectionStatus['id']> = { 'claude-code': 'claude', codex: 'codex', grok: 'grok', antigravity: 'antigravity' };

/** The conductor is signed in to this engine. Before the first check, every engine counts. */
export function engineReady(connections: ConnectionStatus[], engine: Engine): boolean {
  if (!connections.length) return true;
  return connections.some((c) => c.id === CONNECTION[engine] && c.status === 'connected');
}

/** Models on engines the conductor is signed in to. */
export function signedInModels(connections: ConnectionStatus[]): LeadModel[] {
  return LEAD_MODELS.filter((m) => engineReady(connections, m.engine));
}

/** The engine of a `<engine>/<model>[@effort]` ref. */
export function refEngine(ref: string): Engine {
  return ref.slice(0, ref.indexOf('/')) as Engine;
}

/** "Opus 5.5 · high" for a known ref, else the ref itself. */
export function refLabel(ref: string): string {
  return LEAD_MODELS.find((m) => m.ref === ref)?.label ?? ref;
}

/** "Opus 5.5 · high" for a known model, else "opus · high". `reasoning`: '' or null leaves effort out. */
export function modelLabel(engine: Engine, model: string, reasoning?: string | null): string {
  const ref = `${engine}/${model}${reasoning ? `@${reasoning}` : ''}`;
  const exact = LEAD_MODELS.find((m) => m.ref === ref);
  if (exact) return exact.label;
  // A known model at another (or no) effort: its name, then the effort if there is one.
  const base = `${engine}/${model}`;
  const known = LEAD_MODELS.find((m) => m.ref === base || m.ref.startsWith(`${base}@`));
  const name = known ? known.label.split(' · ')[0]! : model;
  return [name, reasoning].filter(Boolean).join(' · ');
}
