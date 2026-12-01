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
];

const CONNECTION: Record<Engine, ConnectionStatus['id']> = { 'claude-code': 'claude', codex: 'codex', grok: 'grok', antigravity: 'antigravity' };

/** Models on engines the conductor is signed in to. Before the first check, all of them. */
export function signedInModels(connections: ConnectionStatus[]): LeadModel[] {
  if (!connections.length) return LEAD_MODELS;
  return LEAD_MODELS.filter((m) => connections.some((c) => c.id === CONNECTION[m.engine] && c.status === 'connected'));
}

/** "Opus 5.5 · high" for a known model, else "opus · high". `reasoning`: '' or null leaves effort out. */
export function modelLabel(engine: Engine, model: string, reasoning?: string | null): string {
  const ref = `${engine}/${model}${reasoning ? `@${reasoning}` : ''}`;
  return LEAD_MODELS.find((m) => m.ref === ref)?.label ?? [model, reasoning].filter(Boolean).join(' · ');
}
