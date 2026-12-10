import { VirtuosoMessageList, VirtuosoMessageListLicense, type VirtuosoMessageListProps } from '@virtuoso.dev/message-list';
import { useMemo } from 'react';
import type { LogEntry } from '../../../shared/types';
import { useCoalescedSnapshots } from '../../hooks/useCoalescedSnapshots';
import { useStore } from '../../lib/store';
import { VIRTUOSO_LICENSE_KEY } from '../../lib/virtuosoLicense';
import { filterLogs } from './filter';
import { LogRow } from './LogRow';

export function LogsPanel() {
  const logs = useStore((s) => s.logs);
  const rendererLogs = useStore((s) => s.rendererLogs);
  const filter = useStore((s) => s.ui.logsFilter);
  // Session-only, so it is not part of `filter` — see LogsSearch.
  const search = useStore((s) => s.logsSearch);
  // Main logs arrive over WS; renderer logs are appended in-process. Merge the
  // two feeds and order by timestamp (same-machine clocks, so ts is reliable).
  // Array.sort is stable, so equal-ts entries keep insertion order.
  const merged = useMemo(() => [...logs, ...rendererLogs].sort((a, b) => a.ts - b.ts), [logs, rendererLogs]);
  // Bursts publish at most one snapshot per window; a Clear publishes at once.
  // Filter and search changes apply immediately, to the latest published rows.
  const shown = useCoalescedSnapshots(merged);
  const visible = useMemo(() => filterLogs(shown, { ...filter, ...search }), [shown, filter, search]);

  const data = useMemo<VirtuosoMessageListProps<LogEntry, null>['data']>(
    () => ({
      data: visible,
      scrollModifier: filter.paused
        ? undefined
        : {
            // Follow instantly. Since message-list 1.19 each controlled snapshot waits
            // for the previous scroll to finish, so a smooth follow per log line
            // queued live updates behind each other and delayed a clear or a
            // filter change by seconds under steady traffic. useCoalescedSnapshots
            // keeps the remaining per-snapshot follow delay from queuing too.
            type: 'auto-scroll-to-bottom',
            autoScroll: () => ({ index: 'LAST', align: 'end', behavior: 'auto' }),
          },
    }),
    [visible, filter.paused],
  );

  return (
    <div className="flex h-full flex-col">
      <div className="border-b border-cs-border px-3 py-2 font-mono text-[10px] font-semibold uppercase tracking-wide text-cs-text-dim">
        Logs ({visible.length} of {shown.length})
      </div>
      <div className="min-h-0 flex-1">
        <VirtuosoMessageListLicense licenseKey={VIRTUOSO_LICENSE_KEY}>
          <VirtuosoMessageList<LogEntry, null>
            data={data}
            computeItemKey={({ data: entry }) => entry.id}
            ItemContent={LogRow}
            style={{ height: '100%' }}
          />
        </VirtuosoMessageListLicense>
      </div>
    </div>
  );
}
