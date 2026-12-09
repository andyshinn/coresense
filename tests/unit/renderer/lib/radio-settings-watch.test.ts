import { afterEach, describe, expect, it } from 'vitest';
import {
  attachRadioSettingsWatchSender,
  claimRadioSettingsWatch,
  detachRadioSettingsWatchSender,
  resetRadioSettingsWatchForTests,
} from '../../../../src/renderer/lib/radioSettingsWatch';
import type { WsClientMessage } from '../../../../src/shared/types';

function sender() {
  const sent: boolean[] = [];
  return { sent, send: (msg: WsClientMessage) => void sent.push(msg.payload.watching) };
}

afterEach(resetRadioSettingsWatchForTests);

describe('renderer radio-settings claim', () => {
  it('tells main on the first claim and the last release only', () => {
    const s = sender();
    attachRadioSettingsWatchSender(s.send);

    const a = claimRadioSettingsWatch();
    const b = claimRadioSettingsWatch();
    a();
    a(); // idempotent
    const afterOne = [...s.sent];
    b();

    expect(afterOne).toEqual([true]);
    expect(s.sent).toEqual([true, false]);
  });

  it('holds claims made while disconnected and sends them on the next socket', () => {
    const release = claimRadioSettingsWatch();
    const s = sender();

    attachRadioSettingsWatchSender(s.send);
    release();

    expect(s.sent).toEqual([true, false]);
  });

  it('re-claims on a new socket and says nothing on a closed one', () => {
    const first = sender();
    attachRadioSettingsWatchSender(first.send);
    const release = claimRadioSettingsWatch();
    detachRadioSettingsWatchSender();
    release();
    claimRadioSettingsWatch();
    const second = sender();

    attachRadioSettingsWatchSender(second.send);

    expect(first.sent).toEqual([true]);
    expect(second.sent).toEqual([true]);
  });

  it('a new socket with no claims hears nothing', () => {
    const s = sender();
    attachRadioSettingsWatchSender(s.send);
    expect(s.sent).toEqual([]);
  });
});
