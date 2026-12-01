// The models the owner can pick for the lead when starting a thread (and as the
// default in Settings), each with the efforts it takes. Specialists keep theirs.

import type { ConnectionStatus, Engine } from '@crew/protocol';

export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface LeadModel {
  /** `<engine>/<model>`, as in agent.ts without the effort. */
  id: string;
  engine: Engine;
  label: string;
  /** Efforts this model takes, lowest first; empty when the engine picks its own. */
  efforts: Effort[];
}

const CLAUDE_EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export const LEAD_MODELS: LeadModel[] = [
  { id: 'claude-code/fable', engine: 'claude-code', label: 'Fable 5.2', efforts: CLAUDE_EFFORTS },
  { id: 'claude-code/opus', engine: 'claude-code', label: 'Opus 5.5', efforts: CLAUDE_EFFORTS },
  { id: 'claude-code/sonnet', engine: 'claude-code', label: 'Sonnet 5.5', efforts: CLAUDE_EFFORTS },
  { id: 'codex/gpt-6.2-sol', engine: 'codex', label: 'GPT-6.2 Sol', efforts: CODEX_EFFORTS },
  { id: 'codex/gpt-6.2-astra', engine: 'codex', label: 'GPT-6.2 Astra', efforts: CODEX_EFFORTS },
  { id: 'antigravity/gemini-4-neon-high', engine: 'antigravity', label: 'Gemini 4 Neon · high', efforts: [] },
  { id: 'grok/grok-4.6', engine: 'grok', label: 'Grok 4.6', efforts: [] },
];

export const EFFORT_LABELS: Record<Effort, string> = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' };

/** The effort a model starts on: `wanted` when it takes it, else high, else none. */
export function effortFor(model: LeadModel | undefined, wanted?: string): Effort | undefined {
  if (!model?.efforts.length) return undefined;
  if (wanted && model.efforts.includes(wanted as Effort)) return wanted as Effort;
  return model.efforts.includes('high') ? 'high' : model.efforts[model.efforts.length - 1];
}

const CONNECTION: Record<Engine, ConnectionStatus['id']> = { 'claude-code': 'claude', codex: 'codex', grok: 'grok', antigravity: 'antigravity' };

/**
 * The conductor is signed in to this engine. Before the first check, every engine counts, and so
 * does a check that failed ('unknown'), as the conductor lets those through too.
 */
export function engineReady(connections: ConnectionStatus[], engine: Engine): boolean {
  if (!connections.length) return true;
  return connections.some((c) => c.id === CONNECTION[engine] && (c.status === 'connected' || c.status === 'unknown'));
}

/** Models on engines the conductor is signed in to. */
export function signedInModels(connections: ConnectionStatus[]): LeadModel[] {
  return LEAD_MODELS.filter((m) => engineReady(connections, m.engine));
}

/** `<engine>/<model>@<effort>` → its model part and effort. */
export function splitRef(ref: string): { id: string; effort?: string } {
  const at = ref.lastIndexOf('@');
  return at < 0 ? { id: ref } : { id: ref.slice(0, at), effort: ref.slice(at + 1) };
}

export function joinRef(id: string, effort?: string): string {
  return effort ? `${id}@${effort}` : id;
}

export function findModel(id: string): LeadModel | undefined {
  return LEAD_MODELS.find((m) => m.id === id);
}

/** The engine of a `<engine>/<model>[@effort]` ref. */
export function refEngine(ref: string): Engine {
  return ref.slice(0, ref.indexOf('/')) as Engine;
}

/** "Opus 5.5 · high" for a known model, else "opus · high". `reasoning`: '' or null leaves effort out. */
export function modelLabel(engine: Engine, model: string, reasoning?: string | null): string {
  return [findModel(`${engine}/${model}`)?.label ?? model, reasoning].filter(Boolean).join(' · ');
}
