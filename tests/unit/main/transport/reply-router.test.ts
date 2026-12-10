import { Buffer } from 'node:buffer';
import { type Ports, Protocol, Transports } from '@andyshinn/meshcore-ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_OWNER, REPLY_TTL_MS, ReplyRouter } from '../../../../src/main/transport/replyRouter';
import type { RawPacket } from '../../../../src/shared/types';

const { CMD, RESP, PUSH } = Protocol;

afterEach(() => {
  vi.useRealTimers();
});

/** A frame as the packet bus carries it (only `bytes` matters here). */
function packet(bytes: number[]): RawPacket {
  return { bytes } as unknown as RawPacket;
}

/** Note a command written for `owner`. */
function note(router: ReplyRouter, owner: string, frame: number[], onReply?: (reply: Buffer) => void) {
  return router.noteCommand(owner, Uint8Array.from(frame), onReply);
}

function routeAll(router: ReplyRouter, frames: number[][]): (string | null)[] {
  return frames.map((f) => router.route(packet(f)));
}

const SELF_KEY = Array.from({ length: 32 }, (_, i) => 0xa0 + (i % 16));
const OTHER_KEY = Array.from({ length: 32 }, (_, i) => 0x10 + i);
const selfInfo = [RESP.SELF_INFO, 1, 22, 22, ...SELF_KEY];

describe('ReplyRouter', () => {
  it('hands each reply to whoever wrote the command it answers, in write order', () => {
    const router = new ReplyRouter();
    note(router, APP_OWNER, [CMD.SEND_TXT_MSG, 0, 0]);
    note(router, 'phone', [CMD.SEND_TXT_MSG, 0, 0]);
    note(router, 'tablet', [CMD.GET_DEVICE_TIME]);
    note(router, APP_OWNER, [CMD.GET_BATT_AND_STORAGE]);

    expect(
      routeAll(router, [
        [RESP.SENT, 0, 1, 2, 3, 4],
        [RESP.SENT, 0, 5, 6, 7, 8],
        [RESP.CURR_TIME, 1, 2, 3, 4],
        [RESP.ERR, 1],
      ]),
    ).toEqual([APP_OWNER, 'phone', 'tablet', APP_OWNER]);
  });

  it('gives pushes, and replies no command waits for, to everyone', () => {
    const router = new ReplyRouter();
    expect(router.route(packet([RESP.OK]))).toBeNull();
    note(router, 'phone', [CMD.SET_DEVICE_TIME, 0, 0, 0, 0]);
    expect(router.route(packet([PUSH.SEND_CONFIRMED, 1, 2, 3, 4]))).toBeNull();
    expect(router.route(packet([PUSH.MSG_WAITING]))).toBeNull();
    expect(router.route(packet([RESP.OK]))).toBe('phone');
    expect(router.route(packet([RESP.OK]))).toBeNull();
  });

  it('routes one bus packet once, however many listeners ask', () => {
    const router = new ReplyRouter();
    note(router, 'phone', [CMD.GET_DEVICE_TIME]);
    note(router, APP_OWNER, [CMD.GET_DEVICE_TIME]);
    const first = packet([RESP.CURR_TIME, 1, 2, 3, 4]);
    expect(router.route(first)).toBe('phone');
    expect(router.route(first)).toBe('phone');
    expect(router.route(packet([RESP.CURR_TIME, 1, 2, 3, 4]))).toBe(APP_OWNER);
  });

  it('matches a contacts stream by code while other replies come between its frames', () => {
    const router = new ReplyRouter();
    note(router, 'phone', [CMD.GET_CONTACTS]);
    note(router, APP_OWNER, [CMD.GET_DEVICE_TIME]);
    note(router, APP_OWNER, [CMD.GET_CONTACT_BY_KEY, ...OTHER_KEY]);

    expect(
      routeAll(router, [
        [RESP.CONTACTS_START, 2, 0, 0, 0],
        [RESP.CONTACT, 1],
        // Firmware answers the next command between two streamed contacts.
        [RESP.CURR_TIME, 1, 2, 3, 4],
        [RESP.CONTACT, 2],
        [RESP.END_OF_CONTACTS, 0, 0, 0, 0],
        // Not streaming any more: a RESP_CONTACT is a single reply again.
        [RESP.CONTACT, 3],
      ]),
    ).toEqual(['phone', 'phone', APP_OWNER, 'phone', 'phone', APP_OWNER]);
  });

  it('takes a RESP_ERR for a contacts request the radio refused as its one reply', () => {
    const router = new ReplyRouter();
    note(router, 'phone', [CMD.GET_CONTACTS]);
    note(router, APP_OWNER, [CMD.GET_CONTACTS]);
    expect(
      routeAll(router, [
        [RESP.CONTACTS_START, 0, 0, 0, 0],
        // The radio is mid-stream, so it refuses coresense's request at once.
        [RESP.ERR, 4],
        [RESP.END_OF_CONTACTS, 0, 0, 0, 0],
      ]),
    ).toEqual(['phone', APP_OWNER, 'phone']);
    expect(router.othersWaiting('nobody')).toBe(false);
  });

  it('ends a running contacts stream when APP_START is answered, as firmware stops it', () => {
    const router = new ReplyRouter();
    note(router, APP_OWNER, [CMD.GET_CONTACTS]);
    note(router, 'phone', [CMD.APP_START, 0, 0, 0, 0, 0, 0, 0]);
    expect(routeAll(router, [[RESP.CONTACTS_START, 3, 0, 0, 0], [RESP.CONTACT, 1], selfInfo])).toEqual([
      APP_OWNER,
      APP_OWNER,
      'phone',
    ]);
    expect(router.othersWaiting('nobody')).toBe(false);
  });

  it('expects no reply to a reboot or a factory reset', () => {
    const router = new ReplyRouter();
    expect(note(router, 'phone', [CMD.REBOOT, ...Buffer.from('reboot')])).toBeNull();
    expect(note(router, 'phone', [CMD.FACTORY_RESET, ...Buffer.from('reset')])).toBeNull();
    note(router, APP_OWNER, [CMD.GET_DEVICE_TIME]);
    expect(router.route(packet([RESP.CURR_TIME, 1, 2, 3, 4]))).toBe(APP_OWNER);
  });

  it('takes the radio’s own telemetry push as the reply to a self-telemetry request, not a remote node’s', () => {
    const router = new ReplyRouter();
    note(router, APP_OWNER, [CMD.APP_START, 0, 0, 0, 0, 0, 0, 0]);
    expect(router.route(packet(selfInfo))).toBe(APP_OWNER);
    note(router, 'phone', [CMD.SEND_TELEMETRY_REQ, 0, 0, 0]);

    expect(router.route(packet([PUSH.TELEMETRY_RESPONSE, 0, ...OTHER_KEY.slice(0, 6), 1, 2]))).toBeNull();
    expect(router.route(packet([PUSH.TELEMETRY_RESPONSE, 0, ...SELF_KEY.slice(0, 6), 1, 2]))).toBe('phone');
    expect(router.othersWaiting(APP_OWNER)).toBe(false);
  });

  it('withholds a reply to a bridge client from coresense only while it is the frame in hand', () => {
    const router = new ReplyRouter();
    note(router, 'phone', [CMD.GET_DEVICE_TIME]);
    router.route(packet([RESP.CURR_TIME, 1, 2, 3, 4]));
    // A different frame arrived first: the verdict is spent, not kept for later.
    expect(router.takeWithheld(Uint8Array.from([PUSH.MSG_WAITING]))).toBe(false);
    expect(router.takeWithheld(Uint8Array.from([RESP.CURR_TIME, 1, 2, 3, 4]))).toBe(false);
  });

  it('withholds a reply to a bridge client from coresense once, but never a popped message', () => {
    const router = new ReplyRouter();
    note(router, 'phone', [CMD.SEND_TXT_MSG, 0, 0]);
    note(router, 'phone', [CMD.GET_NEXT_MSG]);
    note(router, APP_OWNER, [CMD.GET_DEVICE_TIME]);

    const sent = [RESP.SENT, 0, 1, 2, 3, 4];
    expect(router.route(packet(sent))).toBe('phone');
    expect(router.takeWithheld(Uint8Array.from(sent))).toBe(true);
    expect(router.takeWithheld(Uint8Array.from(sent))).toBe(false);

    const dm = [RESP.CONTACT_MSG_RECV_V3, 0, 0, 0, 1, 2, 3];
    expect(router.route(packet(dm))).toBe('phone');
    expect(router.takeWithheld(Uint8Array.from(dm))).toBe(false);

    const time = [RESP.CURR_TIME, 1, 2, 3, 4];
    expect(router.route(packet(time))).toBe(APP_OWNER);
    expect(router.takeWithheld(Uint8Array.from(time))).toBe(false);
  });

  it('lets a command that was never answered give up its place after the reply TTL', () => {
    vi.useFakeTimers();
    const router = new ReplyRouter();
    note(router, 'phone', [CMD.GET_DEVICE_TIME]);
    vi.advanceTimersByTime(REPLY_TTL_MS);
    note(router, APP_OWNER, [CMD.GET_DEVICE_TIME]);
    expect(router.route(packet([RESP.CURR_TIME, 1, 2, 3, 4]))).toBe(APP_OWNER);
  });

  it('runs a command’s reply hook with the reply it got', () => {
    const router = new ReplyRouter();
    const replies: number[][] = [];
    note(router, 'phone', [CMD.SEND_LOGIN, ...OTHER_KEY], (f) => replies.push([...f]));
    router.route(packet([RESP.SENT, 0, 1, 2, 3, 4, 0, 0, 0, 0]));
    expect(replies).toEqual([[RESP.SENT, 0, 1, 2, 3, 4, 0, 0, 0, 0]]);
  });

  describe('whenOthersDone', () => {
    it('resolves at once with nothing else outstanding, or only its own commands', async () => {
      const router = new ReplyRouter();
      note(router, 'phone', [CMD.GET_DEVICE_TIME]);
      await expect(router.whenOthersDone('phone', 1000)).resolves.toBeUndefined();
    });

    it('waits until the others’ replies are in', async () => {
      vi.useFakeTimers();
      const router = new ReplyRouter();
      note(router, APP_OWNER, [CMD.GET_DEVICE_TIME]);
      let done = false;
      const waiting = router.whenOthersDone('phone', 5_000).then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(done).toBe(false);
      router.route(packet([RESP.CURR_TIME, 1, 2, 3, 4]));
      await waiting;
      expect(done).toBe(true);
    });

    it('stops waiting after its bound', async () => {
      vi.useFakeTimers();
      const router = new ReplyRouter();
      note(router, APP_OWNER, [CMD.GET_DEVICE_TIME]);
      let done = false;
      void router.whenOthersDone('phone', 2_000).then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toBe(true);
    });
  });

  describe('appLink', () => {
    function link() {
      const router = new ReplyRouter();
      const inner = new Transports.Loopback();
      const outer: Ports.Transport = router.appLink(inner);
      const received: number[][] = [];
      outer.onData((chunk) => received.push([...chunk]));
      // The session registers for state changes too.
      outer.onStateChange(() => {});
      return { router, inner, outer, received };
    }

    it('notes coresense’s writes as the app’s', async () => {
      const { router, outer } = link();
      await outer.send(Uint8Array.from([CMD.GET_DEVICE_TIME]));
      expect(router.route(packet([RESP.CURR_TIME, 1, 2, 3, 4]))).toBe(APP_OWNER);
    });

    it('forgets a write that failed', async () => {
      const router = new ReplyRouter();
      const outer = router.appLink({
        send: async () => {
          throw new Error('link down');
        },
        onData: () => {},
        onStateChange: () => {},
        getState: () => 'connected',
      });
      await expect(outer.send(Uint8Array.from([CMD.GET_DEVICE_TIME]))).rejects.toThrow('link down');
      expect(router.othersWaiting('phone')).toBe(false);
    });

    it('drops a frame routed to a bridge client and passes everything else', () => {
      const { router, inner, received } = link();
      note(router, 'phone', [CMD.GET_DEVICE_TIME]);
      const theirs = [RESP.CURR_TIME, 1, 2, 3, 4];
      router.route(packet(theirs));
      inner.receive(Uint8Array.from(theirs));
      inner.receive(Uint8Array.from([PUSH.MSG_WAITING]));
      expect(received).toEqual([[PUSH.MSG_WAITING]]);
    });

    it('forgets every noted command when the link changes state', () => {
      const { router, inner } = link();
      note(router, 'phone', [CMD.GET_DEVICE_TIME]);
      inner.setState('idle');
      expect(router.othersWaiting(APP_OWNER)).toBe(false);
    });

    it('passes whenWritten through when the transport has it', async () => {
      const router = new ReplyRouter();
      const whenWritten = vi.fn(async () => {});
      const base = new Transports.Loopback();
      const outer = router.appLink(Object.assign(base, { whenWritten }));
      await outer.whenWritten?.();
      expect(whenWritten).toHaveBeenCalledOnce();
      expect(router.appLink(new Transports.Loopback()).whenWritten).toBeUndefined();
    });
  });
});
