import { beforeEach, describe, expect, it } from 'vitest';
import { useStore } from '../../../../src/renderer/lib/store';
import { DEFAULT_UI_STATE, type UiStateUpdate } from '../../../../src/shared/types';

describe('recordEmojiUse', () => {
  beforeEach(() => {
    useStore.setState({ ui: { ...DEFAULT_UI_STATE } });
  });

  it('increments usage count for the emoji', () => {
    useStore.getState().recordEmojiUse('📡');
    useStore.getState().recordEmojiUse('📡');
    expect(useStore.getState().ui.emojiUsage['📡'].count).toBe(2);
  });

  it('records the canonical form and folds in a pre-emojibase-18 FE0F entry', () => {
    useStore.setState({
      ui: { ...DEFAULT_UI_STATE, emojiUsage: { '\u{1F44D}\uFE0F': { count: 4, lastUsedMs: 1 } } },
    });
    useStore.getState().recordEmojiUse('\u{1F44D}\uFE0F');
    const usage = useStore.getState().ui.emojiUsage;
    expect(Object.keys(usage)).toEqual(['\u{1F44D}']);
    expect(usage['\u{1F44D}'].count).toBe(5);
  });
});

describe('applyUiState merges emojiUsage (account-global)', () => {
  beforeEach(() => {
    useStore.setState({ ui: { ...DEFAULT_UI_STATE } });
  });

  it('adopts a remote emojiUsage broadcast', () => {
    useStore.getState().applyUiState({
      ...DEFAULT_UI_STATE,
      emojiUsage: { '🔥': { count: 4, lastUsedMs: 123 } },
    });
    expect(useStore.getState().ui.emojiUsage['🔥'].count).toBe(4);
  });

  it('applyUiState with an equal-value emojiUsage echo preserves ui identity (no re-PUT loop)', () => {
    useStore.setState({ ui: { ...DEFAULT_UI_STATE, emojiUsage: { '🔥': { count: 3, lastUsedMs: 42 } } } });
    const before = useStore.getState().ui;
    // Simulate a broadcast echo: same values, but fresh object references, as a
    // JSON round-trip over the wire would produce.
    const incoming = { ...DEFAULT_UI_STATE, emojiUsage: { '🔥': { count: 3, lastUsedMs: 42 } } };
    useStore.getState().applyUiState(incoming);
    expect(useStore.getState().ui).toBe(before); // identity preserved -> App effect won't re-fire
  });

  it('tolerates a payload that omits emojiUsage (legacy/partial producer) without throwing', () => {
    useStore.setState({ ui: { ...DEFAULT_UI_STATE, emojiUsage: { '🔥': { count: 1, lastUsedMs: 1 } } } });
    const legacy: UiStateUpdate = { ...DEFAULT_UI_STATE };
    delete legacy.emojiUsage;
    expect(() => useStore.getState().applyUiState(legacy)).not.toThrow();
    // A missing field coalesces to an empty object, never undefined.
    expect(useStore.getState().ui.emojiUsage).toEqual({});
  });
});
