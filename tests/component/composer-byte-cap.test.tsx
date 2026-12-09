import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { Composer } from '@/components/Composer';
import { useStore } from '@/lib/store';
import { DEFAULT_RADIO_SETTINGS, type Owner } from '../../src/shared/types';

// Issue #71: the cap is the per-packet UTF-8 byte budget, not 132 UTF-16 units.
// With our node named "Node", a channel post has 160 − len("Node: ") = 154
// bytes; a DM has 158.

const owner = (name: string): Owner => ({ name, publicKeyHex: 'ab'.repeat(32), publicKeyShort: 'abab' });

const baseProps = {
  onSend: async () => {},
  returnToSend: true,
  radioSettings: DEFAULT_RADIO_SETTINGS,
};

const input = () => screen.getByTestId('message-composer-input') as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(input(), { target: { value: text } });
const sendButton = () => screen.getByTestId('message-send-button') as HTMLButtonElement;

beforeEach(() => {
  act(() => {
    useStore.setState({ owner: owner('Node') });
  });
});

afterEach(() => {
  act(() => {
    useStore.setState({ drafts: {}, owner: null });
  });
});

describe('Composer byte cap', () => {
  test('counts UTF-8 bytes against the channel budget', () => {
    render(<Composer {...baseProps} draftKey="ch:one" />);
    type('café 漢');
    expect(screen.getByText('9/154')).toBeTruthy();
    expect(screen.getByText(/bytes/)).toBeTruthy();
  });

  test('a DM gets the DM budget', () => {
    render(<Composer {...baseProps} draftKey="c:abcd" />);
    type('hi');
    expect(screen.getByText('2/158')).toBeTruthy();
  });

  // A firmware ≥ v1.19 recipient drops a DM holding a control character, and
  // meshcore-ts 0.12.0 refuses to send one; the composer says why up front.
  test('a DM with a control character cannot be sent and says why', () => {
    render(<Composer {...baseProps} draftKey="c:abcd" />);
    type('colour \u001b[31mred');
    expect(sendButton().disabled).toBe(true);
    expect(screen.getByText(/control character U\+001B/)).toBeTruthy();
  });

  test('a channel post with a control character is not blocked', () => {
    render(<Composer {...baseProps} draftKey="ch:one" />);
    type('bell \u0007 ok');
    expect(sendButton().disabled).toBe(false);
  });

  test('the channel budget follows our node name', () => {
    render(<Composer {...baseProps} draftKey="ch:one" />);
    type('hi');
    act(() => {
      useStore.setState({ owner: owner('A much longer node name') });
    });
    expect(screen.getByText('2/135')).toBeTruthy();
  });

  test('typing stops at the budget', () => {
    render(<Composer {...baseProps} draftKey="ch:one" />);
    type('x'.repeat(154));
    type(`${'x'.repeat(154)}y`);
    expect(input().value).toBe('x'.repeat(154));
    expect(screen.getByText('154/154')).toBeTruthy();
  });

  test('a multi-byte paste is cut to what fits, on a character boundary', () => {
    // 132 CJK chars passed the old 132-char cap but are 396 bytes.
    render(<Composer {...baseProps} draftKey="ch:one" />);
    type('漢'.repeat(132));
    expect(input().value).toBe('漢'.repeat(51)); // 153 bytes; a 52nd would be 156
    type(`${'漢'.repeat(51)}🙂`);
    expect(input().value).toBe('漢'.repeat(51)); // a 4-byte emoji doesn't fit in 1
  });

  test('IME composition is capped when it commits, not mid-candidate', () => {
    render(<Composer {...baseProps} draftKey="ch:one" />);
    type('x'.repeat(150));
    fireEvent.compositionStart(input());
    type(`${'x'.repeat(150)}かんじ`);
    // Uncommitted candidate text is left alone while composing.
    expect(input().value).toBe(`${'x'.repeat(150)}かんじ`);
    fireEvent.compositionEnd(input());
    expect(input().value).toBe(`${'x'.repeat(150)}か`);
  });

  test('text over the budget by other means cannot be sent', async () => {
    const sent: string[] = [];
    act(() => {
      useStore.setState({ drafts: { 'ch:one': '🙂'.repeat(40) } }); // 160 bytes, e.g. a macro expansion
    });
    render(<Composer {...baseProps} onSend={async (b) => void sent.push(b)} draftKey="ch:one" />);

    expect(screen.getByText('160/154')).toBeTruthy();
    expect(screen.getByText(/too long for one packet/)).toBeTruthy();
    expect(sendButton().disabled).toBe(true);
    await act(async () => {
      fireEvent.keyDown(input(), { key: 'Enter' });
    });
    expect(sent).toEqual([]);

    // Shortening it is allowed and re-enables send.
    type('🙂'.repeat(38));
    expect(sendButton().disabled).toBe(false);
  });
});
