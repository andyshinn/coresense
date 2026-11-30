import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { NODE_COMMANDS } from '@/features/node-console/registry';
import type { NodeCommand } from '@/features/node-console/types';
import { CliRow } from '@/panels/repeater-admin/cli/CliRow';
import { ConsolePrompt } from '@/panels/repeater-admin/cli/ConsolePrompt';
import { ConsoleRow } from '@/panels/repeater-admin/cli/ConsoleRow';
import { ConsoleTranscript } from '@/panels/repeater-admin/cli/ConsoleTranscript';
import type { CliEntry } from '@/panels/repeater-admin/cli/lib/queue';

// The console pieces the repeater CLI now shares with My Node's console, driven
// with My Node's catalog and its own wording.

const ctx = { recent: [], nodeValues: {} };

function prompt(over: Partial<Parameters<typeof ConsolePrompt<NodeCommand>>[0]> = {}) {
  const onSubmit = vi.fn();
  render(
    <ConsolePrompt
      history={[]}
      ctx={ctx}
      commands={NODE_COMMANDS}
      placeholder="node command"
      ariaLabel="Node console command"
      groupLabels={{ recent: 'Recent', serialOnly: 'Unavailable' }}
      emptyText="Unknown command. Type help for the list."
      onSubmit={onSubmit}
      onClearTranscript={() => {}}
      {...over}
    />,
  );
  return { onSubmit, input: screen.getByRole('combobox', { name: 'Node console command' }) as HTMLInputElement };
}

function entry(over: Partial<CliEntry<NodeCommand>> = {}): CliEntry<NodeCommand> {
  return {
    id: 'e1',
    text: 'get radio',
    cmd: null,
    state: 'ok',
    queuedAt: 0,
    startedAt: 0,
    endedAt: 12,
    reply: '910.525 MHz · BW 62.5 kHz',
    error: null,
    ...over,
  };
}

describe('ConsolePrompt over another catalog', () => {
  it('takes the console’s own placeholder and label, and suggests from its catalog', () => {
    const { input } = prompt();
    expect(input.placeholder).toBe('node command');
    fireEvent.change(input, { target: { value: 'stats p', selectionStart: 7 } });
    expect(screen.getByRole('option', { name: /stats packets/ })).toBeTruthy();
    expect(screen.queryByRole('option', { name: /neighbors/ })).toBeNull();
  });

  it('runs a line on Enter', () => {
    const { input, onSubmit } = prompt();
    fireEvent.change(input, { target: { value: 'ver', selectionStart: 3 } });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).toHaveBeenCalledWith('ver');
  });

  it('holds submits while disabled, and shows the console’s banner', () => {
    const { input, onSubmit } = prompt({ submitEnabled: false, banner: <div>Connect a radio to use the console.</div> });
    expect(screen.getByText('Connect a radio to use the console.')).toBeTruthy();
    fireEvent.change(input, { target: { value: 'ver', selectionStart: 3 } });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: 'Run' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('uses its own empty text and group headings', () => {
    const { input } = prompt();
    fireEvent.change(input, { target: { value: 'zzzz', selectionStart: 4 } });
    expect(screen.getByText('Unknown command. Type help for the list.')).toBeTruthy();
  });

  it('shows no round trip unless the console gives one', () => {
    const { input } = prompt();
    fireEvent.change(input, { target: { value: 'ver', selectionStart: 3 } });
    expect(screen.queryByText(/~\d/)).toBeNull();
  });
});

describe('ConsolePrompt ids and catalog', () => {
  function Two() {
    return (
      <>
        {['A', 'B'].map((n) => (
          <ConsolePrompt
            key={n}
            history={[]}
            ctx={ctx}
            commands={NODE_COMMANDS}
            placeholder="node command"
            ariaLabel={`Console ${n}`}
            groupLabels={{ recent: 'Recent', serialOnly: 'Unavailable' }}
            emptyText="none"
            onSubmit={() => {}}
            onClearTranscript={() => {}}
          />
        ))}
      </>
    );
  }

  it('gives each mounted prompt its own listbox id', () => {
    render(<Two />);
    const a = screen.getByRole('combobox', { name: 'Console A' }).getAttribute('aria-controls');
    const b = screen.getByRole('combobox', { name: 'Console B' }).getAttribute('aria-controls');
    expect(a).toBeTruthy();
    expect(a).not.toBe(b);
  });

  it('follows a new commands list', () => {
    const props = {
      history: [],
      ctx,
      placeholder: 'node command',
      ariaLabel: 'Node console command',
      groupLabels: { recent: 'Recent', serialOnly: 'Unavailable' },
      emptyText: 'none',
      onSubmit: () => {},
      onClearTranscript: () => {},
    };
    const { rerender } = render(<ConsolePrompt {...props} commands={NODE_COMMANDS} />);
    const input = screen.getByRole('combobox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'set t', selectionStart: 5 } });
    expect(screen.getByRole('option', { name: /set tx/ })).toBeTruthy();
    rerender(<ConsolePrompt {...props} commands={NODE_COMMANDS.filter((c) => c.name !== 'set tx')} />);
    expect(screen.queryByRole('option', { name: /set tx/ })).toBeNull();
  });
});

describe('ConsoleRow', () => {
  it('echoes a command with ›, and marks its reply only when asked', () => {
    const { container, rerender } = render(<ConsoleRow entry={entry()} onCancel={() => {}} />);
    expect(container.textContent).toContain('›get radio');
    expect(container.textContent).not.toContain('✓');
    rerender(<ConsoleRow entry={entry()} onCancel={() => {}} statusGlyphs />);
    expect(container.textContent).toContain('✓910.525 MHz');
    rerender(
      <ConsoleRow
        entry={entry({ state: 'error', reply: 'Set tx failed: too high', error: { kind: 'transport', message: 'x' } })}
        onCancel={() => {}}
        statusGlyphs
      />,
    );
    expect(container.textContent).toContain('✕Set tx failed');
  });

  it('prints an info line with · and no echo or timing', () => {
    const { container } = render(
      <ConsoleRow entry={entry({ kind: 'info', text: 'Connected to egrme.sh Hand', reply: null })} onCancel={() => {}} />,
    );
    expect(container.textContent).toBe('·Connected to egrme.sh Hand');
    expect(container.querySelector('[data-testid="cli-echo"]')).toBeNull();
  });

  it('renders what the console decorates a row with', () => {
    render(<ConsoleRow entry={entry()} onCancel={() => {}} decorate={(e) => <span>extra for {e.id}</span>} />);
    expect(screen.getByText('extra for e1')).toBeTruthy();
  });

  it('the repeater row echoes with › too (it was $)', () => {
    const { container } = render(
      <CliRow
        entry={{ ...entry(), cmd: null }}
        timeoutMs={30_000}
        followUps={[]}
        onRetry={() => {}}
        onEdit={() => {}}
        onCancel={() => {}}
      />,
    );
    expect(container.textContent?.startsWith('›get radio')).toBe(true);
    expect(container.textContent).not.toContain('$');
  });
});

describe('ConsoleTranscript', () => {
  it('shows the console’s empty state, then its rows', () => {
    const { rerender } = render(<ConsoleTranscript entries={[]} empty={<p>Type help.</p>} onCancel={() => {}} />);
    expect(screen.getByText('Type help.')).toBeTruthy();
    rerender(<ConsoleTranscript entries={[entry()]} empty={<p>Type help.</p>} onCancel={() => {}} />);
    expect(screen.queryByText('Type help.')).toBeNull();
    expect(screen.getByText('get radio')).toBeTruthy();
  });
});
