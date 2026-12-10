import WebSocket from 'ws';
import { getApiKey } from '../../src/main/api/middleware/auth';
import type { RawPacket } from '../../src/shared/types';
import { deferTeardown } from './teardown';

/** A Packet Log window: a WebSocket client on the server, collecting every
 *  `packet` message it is sent, in arrival order. */
export async function openPacketLogWindow(port: number): Promise<RawPacket[]> {
  const received: RawPacket[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?key=${getApiKey()}`);
  deferTeardown(() => ws.terminate());
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString()) as { type: string; payload: unknown };
    if (msg.type === 'packet') received.push(msg.payload as RawPacket);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return received;
}
