import type { ReactNode } from 'react';
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible';
import { cx } from './cx';
import { Icon, type IconName } from './Icon';

export function Banner({ tone = 'caution', icon, children }: { tone?: 'caution' | 'critical' | 'info'; icon?: IconName; children: ReactNode }) {
  return (
    <div className={cx('cr-banner', tone !== 'caution' && `cr-banner--${tone}`)} role={tone === 'info' ? 'status' : 'alert'}>
      {icon ? <Icon name={icon} size={14} /> : null}
      <span>{children}</span>
    </div>
  );
}

/** "Worked 6s ›": a quiet trigger that reveals details, sliding open (UI SDK). */
export function Disclosure({ summary, children, defaultOpen = false }: { summary: ReactNode; children: ReactNode; defaultOpen?: boolean }) {
  return (
    <Collapsible defaultOpen={defaultOpen} className="cr-disclosure">
      <CollapsibleTrigger className="cr-disclosure__trigger">
        {summary}
        <span className="cr-disclosure__chevron">
          <Icon name="chevronRight" size={12} />
        </span>
      </CollapsibleTrigger>
      <CollapsiblePanel className="cr-disclosure__panel">
        <div className="cr-disclosure__content">{children}</div>
      </CollapsiblePanel>
    </Collapsible>
  );
}
