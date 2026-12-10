import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { captureBus } from '../../support/bus';
import { frameBuf } from '../../support/frames';
import { makeTestSession } from '../../support/session-harness';

describe('RESP_DEVICE_INFO handled via the feature registry', () => {
  it('folds firmware info into device state and emits deviceInfo + deviceCapabilities', async () => {
    const { receive } = makeTestSession();

    const info = captureBus('deviceInfo');
    const caps = captureBus('deviceCapabilities');

    receive(frameBuf('deviceInfo'));
    await Promise.resolve();

    expect(info.last()?.firmwareVerCode).toBe(0x0b);
    expect(caps.last()?.repeatMode).toBe(true); // ver 11 >= 9
    // meshcore-ts 0.11.0: the key import/export commands exist from ver code 2
    // (companion v1.0.0); the old gate on 25 matched no real firmware.
    expect(caps.last()?.identityKeyIO).toBe(true);
    expect(stateHolder().getDeviceInfo().maxContacts).toBe(0xaf * 2);
  });

  it('parses firmware version + build date from a full DEVICE_INFO frame', async () => {
    const { receive } = makeTestSession();

    const info = captureBus('deviceInfo');

    // RESP_DEVICE_INFO fixed layout (firmware MyMesh.cpp CMD_DEVICE_QUERY):
    //   [0]=code 0x0d, [1]=verCode, [2]=maxContacts/2, [3]=maxChannels,
    //   [4..7]=ble_pin u32LE, [8..19]=build date, [20..59]=model,
    //   [60..79]=firmware version, [80]=client_repeat
    const frame = Buffer.alloc(82);
    frame[0] = 0x0d;
    frame[1] = 0x0b; // ver 11
    frame[2] = 0xaf; // maxContacts / 2
    frame[3] = 0x28; // maxChannels
    frame.writeUInt32LE(0, 4); // ble_pin unset
    frame.write('19 Apr 2026', 8, 'ascii');
    frame.write('Heltec T096', 20, 'ascii');
    frame.write('v1.15.0', 60, 'ascii');
    frame[80] = 1;

    receive(frame);
    await Promise.resolve();

    expect(info.last()?.firmwareVersion).toBe('v1.15.0');
    expect(info.last()?.firmwareBuildDate).toBe('19 Apr 2026');
    expect(stateHolder().getDeviceInfo().deviceModel).toBe('Heltec T096');
  });
});
