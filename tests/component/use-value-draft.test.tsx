import { act, fireEvent, render, renderHook } from '@testing-library/react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { useValueDraft } from '../../src/renderer/hooks/useValueDraft';

function Field({ value }: { value: string }) {
  const [draft, setDraft] = useValueDraft(value);
  return <input value={draft} onChange={(e) => setDraft(e.target.value)} />;
}

it('keeps an edit across a re-render and drops it when the value changes', () => {
  const { container, rerender } = render(<Field value="300" />);
  const input = container.querySelector('input') as HTMLInputElement;

  fireEvent.change(input, { target: { value: '600' } });
  rerender(<Field value="300" />);
  expect(input.value).toBe('600');

  rerender(<Field value="120" />);
  expect(input.value).toBe('120');
});

it('does not loop on NaN', () => {
  const { result } = renderHook(() => useValueDraft(Number.NaN));
  expect(result.current[0]).toBeNaN();
});

// Outside act(), as in the app, passive effects run some time after the commit.
// Resetting the draft in one overwrote an edit made in between.
it('keeps an edit made as soon as the field appears', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  try {
    const appeared = new Promise<HTMLInputElement>((resolve) => {
      const observer = new MutationObserver(() => {
        const input = container.querySelector('input');
        if (!input) return;
        observer.disconnect();
        resolve(input);
      });
      observer.observe(container, { childList: true, subtree: true });
    });
    root.render(<Field value="300" />);
    const input = await appeared;

    fireEvent.change(input, { target: { value: '600' } });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(input.value).toBe('600');
  } finally {
    vi.unstubAllGlobals();
    act(() => root.unmount());
    container.remove();
  }
});
