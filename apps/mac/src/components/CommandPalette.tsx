import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Command, CommandEmpty, CommandGroup, CommandGroupLabel, CommandInput, CommandItem, CommandList } from '@ui-sdk/react/command';
import { Dialog, DialogBackdrop, DialogContent, DialogTitle } from '@ui-sdk/react/dialog';
import { Icon, type IconName } from '@crew/ui';
import { dmName, loadDocs, navigate, openDoc, useApp } from '../store';
import { RoleFace, age } from './common';

/** With nothing typed: the most recent few of each kind, so the list stays short. */
const RECENT = { threads: 6, docs: 4, done: 0 };

interface Entry {
  value: string;
  label: string;
  /** More words the search matches (the thread a doc came from, an agent's description). */
  keywords?: string[];
  icon: ReactNode;
  meta?: string;
  run: () => void;
}

/**
 * Search (⌘K): every thread, open or done, every doc, the agents and the people. This is where the
 * Docs, Done and Agents screens went: a doc opens in the thread it came from.
 */
export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const threads = useApp((s) => s.threads);
  const done = useApp((s) => s.done);
  const docs = useApp((s) => s.docs);
  const roles = useApp((s) => s.roles);
  const dms = useApp((s) => s.dms);
  const me = useApp((s) => s.me);
  const people = useApp((s) => s.people);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    // Docs made since the app connected.
    void loadDocs().catch(() => undefined);
  }, [open]);

  const groups = useMemo(() => {
    const now = Date.now();
    const icon = (name: IconName) => <Icon name={name} size={14} />;
    const typed = query.trim().length > 0;
    const cut = <T,>(list: T[], n: number) => (typed ? list : list.slice(0, n));
    const byRecent = <T extends { updatedAt: number }>(list: T[]) => [...list].sort((a, b) => b.updatedAt - a.updatedAt);

    const threadEntries: Entry[] = cut(byRecent(Object.values(threads)), RECENT.threads).map((t) => ({
      value: `thread:${t.id}`,
      label: t.title,
      icon: icon('threads'),
      meta: age(t.updatedAt, now),
      run: () => navigate({ name: 'thread', threadId: t.id }),
    }));
    const docEntries: Entry[] = cut(
      // Archived ones too (from the old Docs screen): they still open in their thread.
      Object.values(docs ?? {}).sort((a, b) => b.shownAt - a.shownAt),
      RECENT.docs,
    ).map((d) => ({
      value: `doc:${d.id}`,
      label: d.title,
      keywords: [d.threadTitle],
      icon: icon('document'),
      meta: age(d.shownAt, now),
      run: () => void openDoc(d),
    }));
    const doneEntries: Entry[] = cut(byRecent(Object.values(done)), RECENT.done).map((t) => ({
      value: `done:${t.id}`,
      label: t.title,
      icon: icon('checkCircle'),
      meta: `Done · ${age(t.updatedAt, now)}`,
      run: () => navigate({ name: 'thread', threadId: t.id }),
    }));
    const agentEntries: Entry[] = roles.map((r) => ({
      value: `agent:${r.name}`,
      label: `Ask the ${r.label}`,
      keywords: [r.description, 'agent'],
      icon: <RoleFace role={r.name} size="xs" decorative />,
      run: () => navigate({ name: 'new', role: r.name }),
    }));
    // Everyone you can message: an existing chat opens, anyone else starts a new message to them.
    const chats = byRecent(Object.values(dms));
    const solo = new Map(chats.filter((d) => d.people.filter((p) => p !== me).length === 1).map((d) => [d.people.find((p) => p !== me)!, d]));
    const peopleEntries: Entry[] = me
      ? [
          ...chats.map((d) => ({
            value: `dm:${d.id}`,
            label: dmName(d, me, people),
            keywords: ['message'],
            icon: icon('chats'),
            run: () => navigate({ name: 'dm', dmId: d.id }),
          })),
          ...people
            .filter((p) => p.email !== me && !solo.has(p.email))
            .map((p) => ({
              value: `person:${p.email}`,
              label: p.name,
              keywords: [p.email, 'message'],
              icon: icon('chats'),
              meta: 'New message',
              run: () => navigate({ name: 'message', to: p.email }),
            })),
        ]
      : [];
    const goEntries: Entry[] = [
      { value: 'go:new', label: 'New thread', icon: icon('plus'), meta: '⌘N', run: () => navigate({ name: 'new' }) },
      ...(Object.keys(done).length ? [{ value: 'go:done', label: 'Done threads', keywords: ['closed', 'archive'], icon: icon('checkCircle'), run: () => navigate({ name: 'done' }) }] : []),
      { value: 'go:team', label: 'Team', keywords: ['agents', 'approved docs'], icon: icon('agents'), run: () => navigate({ name: 'team' }) },
      { value: 'go:settings', label: 'Settings', keywords: ['spend', 'update', 'connections'], icon: icon('settings'), run: () => navigate({ name: 'settings' }) },
    ];
    return [
      { label: 'Threads', entries: threadEntries },
      { label: 'Docs', entries: docEntries },
      { label: 'Done', entries: doneEntries },
      { label: 'Agents', entries: agentEntries },
      { label: 'People', entries: peopleEntries },
      { label: 'Go to', entries: goEntries },
    ].filter((g) => g.entries.length);
  }, [query, threads, done, docs, roles, dms, me, people]);

  const run = (value: string) => {
    onClose();
    for (const g of groups) g.entries.find((e) => e.value === value)?.run();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogBackdrop className="palette-backdrop" />
      <DialogContent className="palette">
        <DialogTitle className="cr-visually-hidden">Search</DialogTitle>
        <Command query={query} onQueryChange={setQuery} onAction={run} loop>
          <div className="palette__field">
            <Icon name="search" size={15} />
            <CommandInput aria-label="Search threads, docs, agents and people" placeholder="Search threads, docs, agents…" />
          </div>
          <CommandEmpty className="palette__empty">Nothing found.</CommandEmpty>
          <CommandList className="palette__list">
            {groups.map((g) => (
              <CommandGroup key={g.label} className="palette__group">
                <CommandGroupLabel className="palette__label">{g.label}</CommandGroupLabel>
                {g.entries.map((e) => (
                  <CommandItem key={e.value} value={e.value} label={e.label} keywords={e.keywords} className="palette__item">
                    <span className="palette__icon" aria-hidden="true">
                      {e.icon}
                    </span>
                    <span className="palette__text">{e.label}</span>
                    {e.meta ? <span className="palette__meta">{e.meta}</span> : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            ))}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
