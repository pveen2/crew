// The lead's model and effort, in one chip. It opens a popover (UI SDK Popover): models to search
// on the left (Command), the chosen model's effort on the right (Listbox).

import { useMemo, useState } from 'react';
import { Icon, cx } from '@crew/ui';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ui-sdk/react/popover';
import { Command, CommandEmpty, CommandGroup, CommandGroupLabel, CommandInput, CommandItem, CommandList } from '@ui-sdk/react/command';
import { Listbox, ListboxItem, ListboxItemIndicator } from '@ui-sdk/react/listbox';
import { useApp } from '../store';
import { engineName } from './common';
import { ProviderLogo } from './ProviderLogo';
import type { Engine } from '@crew/protocol';
import { EFFORT_LABELS, effortFor, engineReady, findModel, joinRef, modelLabel, refEngine, signedInModels, splitRef, type Effort } from '../models';

/** The model picker's value for "the model in the team's agent.ts". */
export const TEAM_MODEL = 'team';

/**
 * The lead's choices for `value` (a ref or `TEAM_MODEL`): models grouped by engine (the team's
 * own first, then each model on a signed-in engine), and the efforts the picked model takes. A value that is not among them stays, so a choice is never swapped for another;
 * `signedOut` says when its engine is not signed in.
 */
export function useLeadModelChoice(value: string): {
  models: Array<{ value: string; label: string; group?: string; engine?: Engine }>;
  modelId: string;
  efforts: Array<{ value: string; label: string }>;
  effort: string | undefined;
  signedOut: string | null;
} {
  const roles = useApp((s) => s.roles);
  const connections = useApp((s) => s.connections);
  const lead = roles.find((r) => r.isLead);
  return useMemo(() => {
    const { id, effort } = value === TEAM_MODEL ? { id: TEAM_MODEL, effort: undefined } : splitRef(value);
    const models: Array<{ value: string; label: string; group?: string; engine?: Engine }> = [
      { value: TEAM_MODEL, label: lead ? `Team default (${modelLabel(lead.engine, lead.model)})` : 'Team default', engine: lead?.engine },
      ...signedInModels(connections).map((m) => ({ value: m.id, label: m.label, group: engineName(m.engine), engine: m.engine })),
    ];
    const engine = id === TEAM_MODEL ? null : refEngine(id);
    const signedOut = engine && !engineReady(connections, engine) ? engineName(engine) : null;
    const known = findModel(id);
    if (!models.some((o) => o.value === id)) {
      const label = known?.label ?? id;
      models.push({ value: id, label: signedOut ? `${label} (not signed in)` : label, group: engine ? engineName(engine) : undefined, engine: engine ?? undefined });
    }
    const efforts: Array<{ value: string; label: string }> = (known?.efforts ?? []).map((e) => ({ value: e, label: EFFORT_LABELS[e] }));
    if (effort && !efforts.some((e) => e.value === effort)) efforts.push({ value: effort, label: effort });
    return { models, modelId: id, efforts, effort, signedOut };
  }, [lead, connections, value]);
}


export function ModelPicker({
  value,
  onChange,
  disabled,
  label,
  side = 'bottom',
}: {
  /** A ref like `claude-code/opus@high`, or `TEAM_MODEL`. */
  value: string;
  onChange: (ref: string) => void;
  disabled?: boolean;
  label: string;
  side?: 'top' | 'bottom';
}) {
  const { models, modelId, efforts, effort } = useLeadModelChoice(value);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const current = models.find((m) => m.value === modelId);
  const modelName = modelId === TEAM_MODEL ? 'Team default' : (current?.label ?? modelId);
  const effortName = effort ? (EFFORT_LABELS[effort as Effort] ?? effort) : '';

  // A new model keeps the effort when it takes it; the popover stays open when effort levels are available,
  // and closes immediately for Team default or models that set their own effort.
  const pickModel = (id: string) => {
    const nextKnown = id === TEAM_MODEL ? undefined : findModel(id);
    const hasEfforts = Boolean(nextKnown?.efforts.length);
    if (id !== modelId) {
      onChange(id === TEAM_MODEL ? TEAM_MODEL : joinRef(id, effortFor(nextKnown, effort)));
    }
    if (!hasEfforts) {
      setOpen(false);
      setQuery('');
    }
  };
  const pickEffort = (e: string | null) => {
    if (!e) return;
    onChange(joinRef(modelId, e));
    setOpen(false);
    setQuery('');
  };

  const groups = [...new Set(models.map((m) => m.group))];
  const teamNote = models.find((m) => m.value === TEAM_MODEL)?.label.match(/^Team default \((.*)\)$/)?.[1];

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery('');
      }}
    >
      <PopoverTrigger disabled={disabled} aria-label={`${label}: ${effortName ? `${modelName}, ${effortName}` : modelName}`} className={cx('cr-chip-select', disabled && 'cr-chip-select--disabled')} data-open={open ? '' : undefined}>
        {current?.engine ? <ProviderLogo engine={current.engine} /> : null}
        <span>{effortName ? `${modelName} · ${effortName}` : modelName}</span>
        <Icon name="chevronDown" size={12} />
      </PopoverTrigger>
      <PopoverContent side={side} align="start" sideOffset={4} className="model-picker">
        <PopoverTitle className="cr-visually-hidden">{label}</PopoverTitle>
        <Command query={query} onQueryChange={setQuery} onAction={pickModel} defaultValue={modelId} loop className="model-picker__models">
          <div className="model-picker__field">
            <Icon name="search" size={14} />
            <CommandInput aria-label="Search models" placeholder="Search models…" />
          </div>
          <CommandEmpty className="model-picker__empty">No model found.</CommandEmpty>
          <CommandList className="model-picker__list">
            {groups.map((group) => (
              <CommandGroup key={group ?? ''}>
                {group ? <CommandGroupLabel className="model-picker__group">{group}</CommandGroupLabel> : null}
                {models
                  .filter((m) => m.group === group)
                  .map((m) => (
                    <CommandItem key={m.value} value={m.value} label={m.value === TEAM_MODEL ? 'Team default' : m.label} keywords={group ? [group] : undefined} className="model-picker__item">
                      <span className="model-picker__logo">{m.engine ? <ProviderLogo engine={m.engine} /> : null}</span>
                      <span className="model-picker__name">{m.value === TEAM_MODEL ? 'Team default' : m.label}</span>
                      {m.value === TEAM_MODEL && teamNote ? <span className="model-picker__meta">{teamNote}</span> : null}
                      {m.value === modelId ? (
                        <>
                          <span className="cr-visually-hidden">(current)</span>
                          <Icon name="check" size={13} />
                        </>
                      ) : null}
                    </CommandItem>
                  ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
        <div className="model-picker__efforts">
          <div className="model-picker__heading">
            <span>Effort</span>
            <span className="model-picker__meta">{modelName}</span>
          </div>
          {efforts.length ? (
            // Manual: arrow keys only move; Enter, Space or a click picks (and closes).
            <Listbox activation="manual" value={effort ?? null} onValueChange={(v) => pickEffort(v as string | null)} aria-label="Effort" className="model-picker__list">
              {efforts.map((e) => (
                <ListboxItem key={e.value} value={e.value} label={e.label} className="model-picker__item">
                  <span className="model-picker__name">{e.label}</span>
                  <ListboxItemIndicator className="model-picker__check">
                    <Icon name="check" size={13} />
                  </ListboxItemIndicator>
                </ListboxItem>
              ))}
            </Listbox>
          ) : (
            <p className="model-picker__note">{modelId === TEAM_MODEL ? 'Configured by the team.' : 'This model manages its own effort.'}</p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
