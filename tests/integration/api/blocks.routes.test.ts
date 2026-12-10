import { describe, expect, it } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { messagesStore } from '../../../src/main/storage/messages';
import type {
  AddBlockRulesResponse,
  ApiErrorBody,
  BlockRuleGroupResponse,
  BlockRuleResponse,
  NewBlockRule,
  OkResponse,
} from '../../../src/shared/api/contract';
import type { Message } from '../../../src/shared/types';
import { json, testRoutes } from '../../support/api';
import { captureBus } from '../../support/bus';

const RULE: NewBlockRule = { type: 'name', pattern: 'Spammer', tsFrom: 0, enabled: true, note: 'noisy' };

async function addRules(rules: NewBlockRule[]): Promise<AddBlockRulesResponse> {
  const res = await testRoutes().request('/api/blocks', json('POST', { rules }));
  expect(res.status).toBe(200);
  return (await res.json()) as AddBlockRulesResponse;
}

const ruleById = (id: string) =>
  stateHolder()
    .getBlockRules()
    .find((r) => r.id === id);

describe('POST /api/blocks', () => {
  it('adds one rule per entry, stamping id/createdAt/matchCount, and broadcasts the list', async () => {
    const broadcast = captureBus('blockRules');

    const { rules } = await addRules([RULE, { type: 'pubkeyPrefix', pattern: 'abcd', tsFrom: 0, enabled: false }]);

    expect(rules).toHaveLength(2);
    expect(rules[0]).toMatchObject({ ...RULE, matchCount: 0 });
    expect(rules[0].id).toEqual(expect.any(String));
    expect(rules[0].createdAt).toEqual(expect.any(Number));
    expect(rules[0].id).not.toBe(rules[1].id);
    for (const r of rules) expect(ruleById(r.id)).toEqual(r);
    expect(broadcast.last()?.map((r) => r.id)).toEqual(expect.arrayContaining(rules.map((r) => r.id)));
  });

  it('backfills match counts against stored messages from tsFrom on', async () => {
    messagesStore.insert({
      id: 'b1',
      key: 'ch:General',
      ts: 1_700_000_000_000,
      body: 'buy now',
      state: 'received',
      fromPublicKeyHex: 'name:Backfilled',
    } as Message);

    const { rules } = await addRules([{ type: 'name', pattern: 'Backfilled', tsFrom: 0, enabled: true }]);

    expect(ruleById(rules[0].id)?.matchCount).toBe(1);
  });
});

describe('PUT /api/blocks/:id', () => {
  it('applies the patch and broadcasts the list', async () => {
    const { rules } = await addRules([RULE]);
    const broadcast = captureBus('blockRules');

    const res = await testRoutes().request(
      `/api/blocks/${rules[0].id}`,
      json('PUT', { pattern: 'Spammer2', enabled: false, note: 'edited' }),
    );

    expect(res.status).toBe(200);
    const { rule } = (await res.json()) as BlockRuleResponse;
    expect(rule).toEqual({ ...rules[0], pattern: 'Spammer2', enabled: false, note: 'edited' });
    expect(ruleById(rules[0].id)).toEqual(rule);
    expect(broadcast.calls).toHaveLength(1);
  });

  it('answers 404 for an unknown id and broadcasts nothing', async () => {
    const broadcast = captureBus('blockRules');

    const res = await testRoutes().request('/api/blocks/no-such-rule', json('PUT', { enabled: false }));

    expect(res.status).toBe(404);
    expect((await res.json()) as ApiErrorBody).toEqual({ error: 'not found' });
    expect(broadcast.calls).toHaveLength(0);
  });
});

describe('DELETE /api/blocks/:id', () => {
  it('removes the rule and broadcasts the list', async () => {
    const { rules } = await addRules([RULE]);
    const broadcast = captureBus('blockRules');

    const res = await testRoutes().request(`/api/blocks/${rules[0].id}`, { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect((await res.json()) as OkResponse).toEqual({ ok: true });
    expect(ruleById(rules[0].id)).toBeUndefined();
    expect(broadcast.last()?.some((r) => r.id === rules[0].id)).toBe(false);
  });

  it('answers 404 for an unknown id and broadcasts nothing', async () => {
    const broadcast = captureBus('blockRules');

    const res = await testRoutes().request('/api/blocks/no-such-rule', { method: 'DELETE' });

    expect(res.status).toBe(404);
    expect((await res.json()) as ApiErrorBody).toEqual({ error: 'not found' });
    expect(broadcast.calls).toHaveLength(0);
  });
});

describe('/api/blocks/groups/:groupId', () => {
  /** A sender blocked by key and by name as one group (as the Contact
   *  Manager's "Block selected" does), plus an unrelated rule. */
  async function addGroup(groupId: string) {
    const { rules } = await addRules([
      { type: 'pubkey', pattern: 'ab'.repeat(32), tsFrom: 0, enabled: true, groupId },
      { type: 'name', pattern: 'Mallory', tsFrom: 0, enabled: true, groupId },
      { type: 'name', pattern: 'Bystander', tsFrom: 0, enabled: true },
    ]);
    return { members: rules.slice(0, 2), other: rules[2] };
  }
  const path = (groupId: string) => `/api/blocks/groups/${encodeURIComponent(groupId)}`;

  it('PUT toggles every rule in the group in one change, and only those', async () => {
    const { members, other } = await addGroup('contact:put');
    const broadcast = captureBus('blockRules');

    const res = await testRoutes().request(path('contact:put'), json('PUT', { enabled: false }));

    expect(res.status).toBe(200);
    const { rules } = (await res.json()) as BlockRuleGroupResponse;
    expect(rules.map((r) => [r.id, r.enabled])).toEqual(members.map((r) => [r.id, false]));
    expect(members.map((r) => ruleById(r.id)?.enabled)).toEqual([false, false]);
    expect(ruleById(other.id)?.enabled).toBe(true);
    expect(broadcast.calls).toHaveLength(1);
  });

  it('DELETE removes every rule in the group in one change, and only those', async () => {
    const { members, other } = await addGroup('contact:del');
    const broadcast = captureBus('blockRules');

    const res = await testRoutes().request(path('contact:del'), { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect((await res.json()) as OkResponse).toEqual({ ok: true });
    expect(members.map((r) => ruleById(r.id))).toEqual([undefined, undefined]);
    expect(ruleById(other.id)).toBeDefined();
    expect(broadcast.calls).toHaveLength(1);
  });

  it('answers 404 for an unknown group and broadcasts nothing', async () => {
    const broadcast = captureBus('blockRules');

    const put = await testRoutes().request(path('contact:nope'), json('PUT', { enabled: false }));
    const del = await testRoutes().request(path('contact:nope'), { method: 'DELETE' });

    expect([put.status, del.status]).toEqual([404, 404]);
    expect(broadcast.calls).toHaveLength(0);
  });
});
