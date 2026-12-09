import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/renderer/lib/notify', () => ({
  notify: { success: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

import { createWsMessageHandler } from '../../../../src/renderer/app/wsHandlers';
import { useStore } from '../../../../src/renderer/lib/store';
import type { Message } from '../../../../src/shared/types';

// meshcore-ts 0.11.0 moves a placeholder sender's DMs to the real contact.
const FROM = 'c:c0ffeec0ffee';
const TO = `c:${'c0ffee'.repeat(10)}c0ff`;
const msg: Message = { id: 'dm-1', key: FROM, ts: 5_000, body: 'hi', state: 'received' };

const handle = createWsMessageHandler({ setSystemDark: () => {}, handleMenuAction: () => {} });

beforeEach(() => {
  const s = useStore.getState();
  useStore.setState({
    messagesByKey: { [FROM]: [msg] },
    drafts: { [FROM]: 'half-typed reply' },
    ui: { ...s.ui, activeKey: FROM, lastReadByKey: { [FROM]: 6_000 } },
  });
});

describe('ws conversationRekeyed', () => {
  it('drops the rows from the placeholder, keeps them read, and follows the open conversation', () => {
    handle({ type: 'conversationRekeyed', payload: { from: FROM, to: TO, ids: ['dm-1'] } });

    const s = useStore.getState();
    expect(s.messagesByKey[FROM]).toEqual([]);
    expect(s.ui.lastReadByKey[TO]).toBe(6_000);
    expect(s.ui.activeKey).toBe(TO);
    expect(s.drafts[TO]).toBe('half-typed reply');
    expect(s.drafts[FROM] ?? '').toBe('');
  });

  it('leaves another open conversation and an existing draft alone', () => {
    const s0 = useStore.getState();
    useStore.setState({ ui: { ...s0.ui, activeKey: 'ch:General' }, drafts: { [FROM]: 'old', [TO]: 'mine' } });

    handle({ type: 'conversationRekeyed', payload: { from: FROM, to: TO, ids: ['dm-1'] } });

    const s = useStore.getState();
    expect(s.ui.activeKey).toBe('ch:General');
    expect(s.drafts[TO]).toBe('mine');
  });
});
