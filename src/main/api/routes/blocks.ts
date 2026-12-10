import type { Hono } from 'hono';
import type { AddBlockRulesResponse, BlockRuleGroupResponse, BlockRuleResponse } from '../../../shared/api/contract';
import { addBlockRulesBodySchema, blockRuleGroupPatchSchema, blockRulePatchSchema } from '../../../shared/api/schemas';
import { stateHolder } from '../../state/holder';
import { readJson } from '../body';

export function registerBlockRoutes(api: Hono): void {
  // ----- Block rules -----
  // POST /api/blocks — bulk add (the dialog ticks N identifiers → N rules).
  api.post('/api/blocks', async (c) => {
    const body = await readJson(c, addBlockRulesBodySchema);
    const holder = stateHolder();
    const inserted = holder.addBlockRules(body.rules);
    return c.json({ rules: inserted } satisfies AddBlockRulesResponse);
  });

  // PUT /api/blocks/groups/:groupId — enable / disable every rule of one
  // blocked sender (BlockRule.groupId) at once, so it is never half applied.
  api.put('/api/blocks/groups/:groupId', async (c) => {
    const groupId = c.req.param('groupId');
    const patch = await readJson(c, blockRuleGroupPatchSchema);
    const rules = stateHolder().updateBlockRuleGroup(groupId, patch);
    if (rules.length === 0) return c.json({ error: 'not found' }, 404);
    return c.json({ rules } satisfies BlockRuleGroupResponse);
  });

  // DELETE /api/blocks/groups/:groupId — unblock a sender: every rule in its group.
  api.delete('/api/blocks/groups/:groupId', (c) => {
    const ok = stateHolder().removeBlockRuleGroup(c.req.param('groupId'));
    if (!ok) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });

  // PUT /api/blocks/:id — edit pattern / note / tsFrom / enabled.
  api.put('/api/blocks/:id', async (c) => {
    const id = c.req.param('id');
    const patch = await readJson(c, blockRulePatchSchema);
    const updated = stateHolder().updateBlockRule(id, patch);
    if (!updated) return c.json({ error: 'not found' }, 404);
    return c.json({ rule: updated } satisfies BlockRuleResponse);
  });

  // DELETE /api/blocks/:id — remove the rule entirely.
  api.delete('/api/blocks/:id', (c) => {
    const id = c.req.param('id');
    const ok = stateHolder().removeBlockRule(id);
    if (!ok) return c.json({ error: 'not found' }, 404);
    return c.json({ ok: true });
  });
}
