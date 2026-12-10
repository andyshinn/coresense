import { Plus, ShieldOff, ToggleLeft, ToggleRight, Trash } from 'lucide-react';
import { useState } from 'react';
import type { BlockRule } from '../../../../shared/types';
import { BlockSenderDialog } from '../../../components/BlockSenderDialog';
import { SettingsSection } from '../../../components/settings/SettingsSection';
import { Button } from '../../../components/ui/button';
import { Input } from '../../../components/ui/input';
import { api } from '../../../lib/api';
import { useApiClient } from '../../../lib/apiClientContext';
import { groupBlockRules } from '../../../lib/blockRuleGroups';
import { notify } from '../../../lib/notify';
import { useStore } from '../../../lib/store';
import { fmtDateTime } from '../../../lib/time';

function ruleTypeLabel(t: BlockRule['type']): string {
  switch (t) {
    case 'pubkey':
      return 'pubkey';
    case 'pubkeyPrefix':
      return 'prefix';
    case 'name':
      return 'name';
    case 'nameRegex':
      return 'regex';
  }
}

function shortPattern(r: BlockRule): string {
  if (r.type === 'pubkey' && r.pattern.length > 12) {
    return `${r.pattern.slice(0, 8)}…${r.pattern.slice(-4)}`;
  }
  return r.pattern;
}

export function BlockedSection() {
  const client = useApiClient();
  const rules = useStore((s) => s.blockRules);
  const timeFormat = useStore((s) => s.appSettings.timeFormat);
  const [filter, setFilter] = useState('');
  const [showAdd, setShowAdd] = useState(false);

  // A group (a contact blocked from the Contact Manager: its key + its name)
  // is one sender, so it is one row — listed, disabled and unblocked together.
  const needle = filter.trim().toLowerCase();
  const matchesFilter = (r: BlockRule) =>
    r.pattern.toLowerCase().includes(needle) || (r.note ?? '').toLowerCase().includes(needle);
  const groups = groupBlockRules(rules);
  const filtered = needle.length === 0 ? groups : groups.filter((g) => g.some(matchesFilter));

  const newest = (g: BlockRule[]) => Math.max(...g.map((r) => r.createdAt));
  const sorted = filtered.slice().sort((a, b) => newest(b) - newest(a));

  async function toggleEnabled(group: BlockRule[]) {
    if (!client) return;
    // Mixed (only reachable through the API): treat as on, so one click
    // turns the whole sender off.
    const enabled = !group.some((r) => r.enabled);
    const { groupId } = group[0];
    try {
      if (groupId != null) await api.updateBlockRuleGroup(client, groupId, { enabled });
      else await api.updateBlockRule(client, group[0].id, { enabled });
    } catch (err) {
      notify.failure('Toggle', err);
    }
  }
  async function remove(group: BlockRule[]) {
    if (!client) return;
    try {
      const { groupId } = group[0];
      if (groupId != null) await api.removeBlockRuleGroup(client, groupId);
      else await api.removeBlockRule(client, group[0].id);
      notify.success('Unblocked');
    } catch (err) {
      notify.failure('Remove', err);
    }
  }

  return (
    <SettingsSection
      id="blocked-rules"
      icon={ShieldOff}
      title="Blocked Senders"
      description="Hide messages matching these rules everywhere."
      dirty={false}
    >
      <div className="space-y-3">
        <div className="flex items-center gap-2">
          <Input
            placeholder="Filter by pattern or note…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            className="max-w-sm"
          />
          <Button onClick={() => setShowAdd(true)} size="sm" className="ml-auto">
            <Plus className="mr-1 h-4 w-4" /> Add rule
          </Button>
        </div>

        {rules.length === 0 ? (
          <p className="text-sm text-cs-text-dim">
            No block rules yet. Right-click any message and choose <em>Block sender…</em>, or click <em>Add rule</em>.
          </p>
        ) : sorted.length === 0 ? (
          <p className="text-sm text-cs-text-dim">No rules match your filter.</p>
        ) : (
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b text-left text-xs uppercase text-cs-text-dim">
                <th className="py-1 pr-2">Type</th>
                <th className="py-1 pr-2">Pattern</th>
                <th className="py-1 pr-2">Since</th>
                <th className="py-1 pr-2">Matches</th>
                <th className="py-1 pr-2">Note</th>
                <th className="w-32 py-1 pr-2">Actions</th>
              </tr>
            </thead>
            <tbody>
              {sorted.map((group) => {
                const enabled = group.some((r) => r.enabled);
                const tsFrom = Math.min(...group.map((r) => r.tsFrom));
                return (
                  <tr key={group[0].groupId ?? group[0].id} className={enabled ? '' : 'opacity-50'}>
                    <td className="py-1 pr-2 align-top">
                      {group.map((r) => (
                        <div key={r.id}>{ruleTypeLabel(r.type)}</div>
                      ))}
                    </td>
                    <td className="py-1 pr-2 align-top font-mono">
                      {group.map((r) => (
                        <div key={r.id}>{shortPattern(r)}</div>
                      ))}
                    </td>
                    <td className="py-1 pr-2 align-top">{tsFrom === 0 ? 'all' : fmtDateTime(tsFrom, timeFormat)}</td>
                    <td className="py-1 pr-2 align-top tabular-nums">{group.reduce((n, r) => n + r.matchCount, 0)}</td>
                    <td className="py-1 pr-2 align-top">{group.find((r) => r.note)?.note ?? ''}</td>
                    <td className="py-1 pr-2 align-top">
                      <div className="flex gap-1">
                        <Button
                          size="icon"
                          variant="ghost"
                          onClick={() => toggleEnabled(group)}
                          title={enabled ? 'Disable' : 'Enable'}
                        >
                          {enabled ? <ToggleRight className="h-4 w-4" /> : <ToggleLeft className="h-4 w-4" />}
                        </Button>
                        <Button size="icon" variant="ghost" onClick={() => remove(group)} title="Unblock">
                          <Trash className="h-4 w-4" />
                        </Button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}

        {showAdd && <BlockSenderDialog open prefill={{}} onClose={() => setShowAdd(false)} />}
      </div>
    </SettingsSection>
  );
}
