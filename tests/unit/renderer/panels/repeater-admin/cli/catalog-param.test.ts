import { describe, expect, it } from 'vitest';
import { NODE_COMMANDS } from '../../../../../../src/renderer/features/node-console/registry';
import { statusGlyph } from '../../../../../../src/renderer/panels/repeater-admin/cli/ConsoleRow';
import { parseCliLine, resolveCommand } from '../../../../../../src/renderer/panels/repeater-admin/cli/lib/parse';
import {
  cliPromptReducer,
  initialPromptState,
  paletteItems,
} from '../../../../../../src/renderer/panels/repeater-admin/cli/lib/promptReducer';
import {
  deriveRecent,
  groupSuggestions,
  suggest,
} from '../../../../../../src/renderer/panels/repeater-admin/cli/lib/suggest';

// The CLI parser, suggestions and prompt reducer take their catalog as a
// parameter (the repeater CLI's by default). These run them over My Node's
// console catalog, which shares no command with the repeater's beyond names
// like `ver`, to show nothing still reads the repeater list behind the caller's
// back.

const ctx = { recent: [], nodeValues: {}, commands: NODE_COMMANDS };

describe('the CLI helpers over another catalog', () => {
  it('parse and resolve the given catalog, longest name first', () => {
    const p = parseCliLine('set tx 2', 8, NODE_COMMANDS);
    expect(p.mode).toBe('arg');
    expect(p.mode === 'arg' && p.cmd.name).toBe('set tx');
    expect(resolveCommand('advert flood', NODE_COMMANDS)?.name).toBe('advert flood');
    // A repeater-only command doesn't resolve against this catalog.
    expect(resolveCommand('neighbors', NODE_COMMANDS)).toBeNull();
    expect(resolveCommand('neighbors')?.name).toBe('neighbors');
  });

  it('suggest only from the given catalog', () => {
    const { items } = suggest('', 0, ctx);
    expect(items.map((i) => i.label).sort()).toEqual(NODE_COMMANDS.map((c) => c.name).sort());
    // The two name matches lead; description hits ("self-advert") follow.
    const adv = suggest('adv', 3, ctx).items.map((i) => i.label);
    expect(adv.slice(0, 2)).toEqual(['advert flood', 'advert zerohop']);
  });

  it('group with the caller’s headings', () => {
    const { parse, items } = suggest('', 0, { ...ctx, recent: ['ver'] });
    const groups = groupSuggestions(parse, items, { recent: 'Recent', serialOnly: 'Unavailable' });
    expect(groups[0]).toMatchObject({ name: 'Recent' });
    expect(groups.map((g) => g.name)).toContain('Position');
    expect(groups.map((g) => g.name)).not.toContain('Recent on this node');
  });

  it('derive recents through the given catalog', () => {
    const history = [
      { text: 'set tx 20', status: 'ok' as const },
      { text: 'neighbors', status: 'ok' as const },
    ];
    expect(deriveRecent(history, 5, NODE_COMMANDS)).toEqual(['set tx']);
    expect(deriveRecent(history)).toContain('neighbors');
  });

  it('drive the prompt reducer: Tab completes from the given catalog', () => {
    let s = initialPromptState({ commands: NODE_COMMANDS });
    expect(s.ctx).toEqual({ recent: [], nodeValues: {} });
    s = cliPromptReducer(s, { kind: 'value/change', value: 'stats p', caret: 7 }).state;
    expect(paletteItems(s).map((i) => i.label)).toEqual(['stats packets']);
    s = cliPromptReducer(s, { kind: 'key/tab' }).state;
    expect(s.value).toBe('stats packets');
    const { effect } = cliPromptReducer(s, { kind: 'key/enter' });
    expect(effect).toEqual({ kind: 'submit', text: 'stats packets' });
  });
});

describe('statusGlyph', () => {
  it('marks outcome: ✓ done, ✕ failed, ⧗ waiting, · console lines, none when cancelled', () => {
    const at = (state: 'queued' | 'sending' | 'ok' | 'sent' | 'error' | 'timeout' | 'cancelled') =>
      statusGlyph({ state, error: null })?.char ?? null;
    expect([at('queued'), at('sending'), at('ok'), at('sent'), at('error'), at('timeout'), at('cancelled')]).toEqual([
      '⧗',
      '⧗',
      '✓',
      '✓',
      '✕',
      '✕',
      null,
    ]);
    expect(statusGlyph({ kind: 'info', state: 'ok', error: null })).toEqual({ char: '·', className: 'text-cs-text-dim' });
  });
});
