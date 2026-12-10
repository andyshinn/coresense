import { Buffer } from 'node:buffer';
import { type Ports, Protocol, Transports } from '@andyshinn/meshcore-ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  APP_OWNER,
  APP_TURN_WAIT_MS,
  LinkBusyError,
  REPLY_TTL_MS,
  ReplyRouter,
} from '../../../../src/main/transport/replyRouter';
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
const TIME_REQ = Uint8Array.from([CMD.GET_DEVICE_TIME]);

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

  it('lets a command that was never answered give up its place once its write completed and the reply TTL passed', () => {
    vi.useFakeTimers();
    const router = new ReplyRouter();
    const lost = note(router, 'phone', [CMD.GET_DEVICE_TIME]);
    // Still being written: a slow write is not a lost reply.
    vi.advanceTimersByTime(REPLY_TTL_MS * 2);
    expect(router.othersWaiting(APP_OWNER)).toBe(true);
    router.written(lost);
    vi.advanceTimersByTime(REPLY_TTL_MS - 1);
    expect(router.othersWaiting(APP_OWNER)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(router.othersWaiting(APP_OWNER)).toBe(false);
    note(router, APP_OWNER, [CMD.GET_DEVICE_TIME]);
    expect(router.route(packet([RESP.CURR_TIME, 1, 2, 3, 4]))).toBe(APP_OWNER);
  });

  it('keeps an owner’s queued commands in place while its replies keep coming', () => {
    vi.useFakeTimers();
    const router = new ReplyRouter();
    const queued = [1, 2, 3].map(() => note(router, APP_OWNER, [CMD.GET_CHANNEL, 0]));
    for (const q of queued) router.written(q);
    for (let i = 0; i < 2; i += 1) {
      vi.advanceTimersByTime(REPLY_TTL_MS - 1);
      expect(router.route(packet([RESP.CHANNEL_INFO, i]))).toBe(APP_OWNER);
    }
    vi.advanceTimersByTime(REPLY_TTL_MS - 1);
    expect(router.route(packet([RESP.CHANNEL_INFO, 2]))).toBe(APP_OWNER);
  });

  it('runs a command’s reply hook with the reply it got', () => {
    const router = new ReplyRouter();
    const replies: number[][] = [];
    note(router, 'phone', [CMD.SEND_LOGIN, ...OTHER_KEY], (f) => replies.push([...f]));
    router.route(packet([RESP.SENT, 0, 1, 2, 3, 4, 0, 0, 0, 0]));
    expect(replies).toEqual([[RESP.SENT, 0, 1, 2, 3, 4, 0, 0, 0, 0]]);
  });

  describe('takeTurn', () => {
    it('writes at once with nothing else outstanding, or only its own commands', async () => {
      const router = new ReplyRouter();
      note(router, 'phone', [CMD.GET_DEVICE_TIME]);
      await expect(router.takeTurn('phone', TIME_REQ, Date.now() + 1000, () => 'written')).resolves.toBe('written');
    });

    it('waits until the others’ replies are in', async () => {
      vi.useFakeTimers();
      const router = new ReplyRouter();
      note(router, APP_OWNER, [CMD.GET_DEVICE_TIME]);
      const write = vi.fn();
      const waiting = router.takeTurn('phone', TIME_REQ, Date.now() + 5_000, write);
      await vi.advanceTimersByTimeAsync(100);
      expect(write).not.toHaveBeenCalled();
      router.route(packet([RESP.CURR_TIME, 1, 2, 3, 4]));
      await waiting;
      expect(write).toHaveBeenCalledOnce();
    });

    it('lets only one of two waiting owners write first, and the other waits for its reply', async () => {
      vi.useFakeTimers();
      const router = new ReplyRouter();
      note(router, 'tablet', [CMD.GET_DEVICE_TIME]);
      const order: string[] = [];
      const phone = router.takeTurn('phone', TIME_REQ, Date.now() + 5_000, () => {
        order.push('phone');
        note(router, 'phone', [CMD.GET_DEVICE_TIME]);
      });
      const app = router.takeTurn(APP_OWNER, TIME_REQ, Date.now() + 5_000, () => {
        order.push(APP_OWNER);
        note(router, APP_OWNER, [CMD.GET_DEVICE_TIME]);
      });
      router.route(packet([RESP.CURR_TIME, 1, 2, 3, 4]));
      await phone;
      await vi.advanceTimersByTimeAsync(10);
      expect(order).toEqual(['phone']);
      router.route(packet([RESP.CURR_TIME, 1, 2, 3, 4]));
      await app;
      expect(order).toEqual(['phone', APP_OWNER]);
    });

    it('refuses the write, unwritten, if the others are still owed a reply by its deadline', async () => {
      vi.useFakeTimers();
      const router = new ReplyRouter();
      // A write still in progress: its reply clock hasn't started.
      note(router, APP_OWNER, [CMD.GET_DEVICE_TIME]);
      const write = vi.fn();
      const turn = router.takeTurn('phone', TIME_REQ, Date.now() + 2_000, write);
      const outcome = turn.then(
        () => 'written',
        (err: unknown) => (err instanceof LinkBusyError ? 'refused' : 'other'),
      );
      await vi.advanceTimersByTimeAsync(1_999);
      expect(write).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toBe('refused');
      expect(write).not.toHaveBeenCalled();
    });
  });

  it('keeps a lookup in place when a streamed record for the same contact arrives first', () => {
    const router = new ReplyRouter();
    note(router, 'phone', [CMD.GET_CONTACTS]);
    expect(router.route(packet([RESP.CONTACTS_START, 1, 0, 0, 0]))).toBe('phone');
    note(router, 'phone', [CMD.GET_CONTACT_BY_KEY, ...OTHER_KEY]);
    // The streamed record for that contact, then the end of the stream.
    expect(router.route(packet([RESP.CONTACT, ...OTHER_KEY]))).toBe('phone');
    expect(router.route(packet([RESP.END_OF_CONTACTS, 0, 0, 0, 0]))).toBe('phone');
    // The lookup's own reply is still due, so the phone keeps the turn…
    expect(router.othersWaiting(APP_OWNER)).toBe(true);
    // …and gets it.
    expect(router.route(packet([RESP.CONTACT, ...OTHER_KEY]))).toBe('phone');
    expect(router.othersWaiting(APP_OWNER)).toBe(false);
  });

  it('drops a lookup whose reply the stream took, so a later binary request gets its own RESP_SENT and tag', () => {
    const router = new ReplyRouter();
    note(router, APP_OWNER, [CMD.GET_CONTACTS]);
    expect(router.route(packet([RESP.CONTACTS_START, 1, 0, 0, 0]))).toBe(APP_OWNER);
    // coresense's own lookup mid-stream: its RESP_CONTACT reads as a record.
    note(router, APP_OWNER, [CMD.GET_CONTACT_BY_KEY, ...OTHER_KEY]);
    expect(router.route(packet([RESP.CONTACT, ...OTHER_KEY]))).toBe(APP_OWNER);
    expect(router.route(packet([RESP.END_OF_CONTACTS, 0, 0, 0, 0]))).toBe(APP_OWNER);

    note(router, APP_OWNER, [CMD.SEND_BINARY_REQ, ...OTHER_KEY, 3]);
    expect(router.route(packet([RESP.SENT, 0, 7, 7, 7, 7, 0, 0, 0, 0]))).toBe(APP_OWNER);
    // The tag was recorded against the binary request, not lost to the lookup.
    const reply = packet([PUSH.BINARY_RESPONSE, 0, 7, 7, 7, 7, 0xaa]);
    expect(router.route(reply)).toBe(APP_OWNER);
    expect(router.takeWithheld(Uint8Array.from(reply.bytes))).toBe(false);
    expect(router.othersWaiting('phone')).toBe(false);
  });

  it('takes a self-telemetry push as its reply behind another owner’s running stream, and the next reply goes to the next command', () => {
    const router = new ReplyRouter();
    note(router, APP_OWNER, [CMD.APP_START, 0, 0, 0, 0, 0, 0, 0]);
    expect(router.route(packet(selfInfo))).toBe(APP_OWNER);
    note(router, APP_OWNER, [CMD.GET_CONTACTS]);
    expect(router.route(packet([RESP.CONTACTS_START, 1, 0, 0, 0]))).toBe(APP_OWNER);
    note(router, 'phone', [CMD.SEND_TELEMETRY_REQ, 0, 0, 0]);
    const sent: number[][] = [];
    note(router, 'phone', [CMD.SEND_TXT_MSG, 0, 0, 1, 2, 3, 4, ...OTHER_KEY.slice(0, 6), 0x68, 0x69], (r) =>
      sent.push([...r]),
    );

    expect(router.route(packet([PUSH.TELEMETRY_RESPONSE, 0, ...SELF_KEY.slice(0, 6), 1, 2]))).toBe('phone');
    expect(router.route(packet([RESP.SENT, 0, 9, 9, 9, 9, 0, 0, 0, 0]))).toBe('phone');
    expect(sent).toEqual([[RESP.SENT, 0, 9, 9, 9, 9, 0, 0, 0, 0]]);
    expect(router.route(packet([RESP.END_OF_CONTACTS, 0, 0, 0, 0]))).toBe(APP_OWNER);
    expect(router.othersWaiting(APP_OWNER)).toBe(false);
  });

  it('drops a command passed over for a later one’s reply, since firmware answers in order', () => {
    const router = new ReplyRouter();
    // The phone's lookup reply and self-telemetry push were dropped by the radio.
    note(router, 'phone', [CMD.GET_CONTACT_BY_KEY, ...OTHER_KEY]);
    note(router, 'phone', [CMD.SEND_TELEMETRY_REQ, 0, 0, 0]);
    note(router, APP_OWNER, [CMD.SEND_BINARY_REQ, ...OTHER_KEY, 3]);
    expect(router.route(packet([RESP.SENT, 0, 7, 7, 7, 7, 0, 0, 0, 0]))).toBe(APP_OWNER);
    expect(router.othersWaiting(APP_OWNER)).toBe(false);
    expect(router.route(packet([PUSH.BINARY_RESPONSE, 0, 7, 7, 7, 7, 0xaa]))).toBe(APP_OWNER);
  });

  it('gives a binary response to whoever’s RESP_SENT carried its tag, and an unknown tag to everyone', () => {
    const router = new ReplyRouter();
    note(router, APP_OWNER, [CMD.SEND_BINARY_REQ, ...OTHER_KEY, 3]);
    expect(router.route(packet([RESP.SENT, 0, 7, 7, 7, 7, 0, 0, 0, 0]))).toBe(APP_OWNER);
    note(router, 'phone', [CMD.SEND_BINARY_REQ, ...OTHER_KEY, 3]);
    expect(router.route(packet([RESP.SENT, 0, 8, 8, 8, 8, 0, 0, 0, 0]))).toBe('phone');

    expect(router.route(packet([PUSH.BINARY_RESPONSE, 0, 7, 7, 7, 7, 0xaa]))).toBe(APP_OWNER);
    const theirs = packet([PUSH.BINARY_RESPONSE, 0, 8, 8, 8, 8, 0xaa]);
    expect(router.route(theirs)).toBe('phone');
    expect(router.takeWithheld(Uint8Array.from(theirs.bytes))).toBe(true);
    // A subscription push, or a second push with a spent tag.
    expect(router.route(packet([PUSH.BINARY_RESPONSE, 0, 1, 2, 3, 4, 0xaa]))).toBeNull();
    expect(router.route(packet([PUSH.BINARY_RESPONSE, 0, 7, 7, 7, 7, 0xaa]))).toBeNull();
  });

  it('does not let a non-binary request’s RESP_SENT claim a binary reply with the same tag', () => {
    const router = new ReplyRouter();
    note(router, APP_OWNER, [CMD.SEND_BINARY_REQ, ...OTHER_KEY, 3]);
    router.route(packet([RESP.SENT, 0, 7, 7, 7, 7, 0, 0, 0, 0]));
    note(router, 'phone', [CMD.SEND_TRACE_PATH, 7, 7, 7, 7, 0, 0, 0, 0, 0, 1]);
    expect(router.route(packet([RESP.SENT, 0, 7, 7, 7, 7, 0, 0, 0, 0]))).toBe('phone');
    expect(router.route(packet([PUSH.BINARY_RESPONSE, 0, 7, 7, 7, 7, 0xaa]))).toBe(APP_OWNER);
  });

  describe('whose commands a write waits for', () => {
    async function writesNow(router: ReplyRouter, owner: string, frame: number[]): Promise<boolean> {
      let written = false;
      const turn = router.takeTurn(owner, Uint8Array.from(frame), Date.now(), () => {
        written = true;
      });
      await turn.catch(() => {});
      return written;
    }

    it('lets another owner’s command through while a contacts stream runs, but not a contacts request', async () => {
      const router = new ReplyRouter();
      note(router, 'phone', [CMD.GET_CONTACTS]);
      // Not started yet: its CONTACTS_START is a reply like any other.
      expect(await writesNow(router, APP_OWNER, [CMD.GET_DEVICE_TIME])).toBe(false);
      router.route(packet([RESP.CONTACTS_START, 9, 0, 0, 0]));
      expect(await writesNow(router, APP_OWNER, [CMD.GET_DEVICE_TIME])).toBe(true);
      expect(await writesNow(router, APP_OWNER, [CMD.GET_CONTACTS])).toBe(false);
      expect(await writesNow(router, APP_OWNER, [CMD.GET_CONTACT_BY_KEY, ...OTHER_KEY])).toBe(false);
      expect(await writesNow(router, APP_OWNER, [CMD.APP_START, 0, 0, 0, 0, 0, 0, 0])).toBe(false);
    });

    it('holds a bridge client’s contact lookup while any contacts stream runs, its own included', async () => {
      const router = new ReplyRouter();
      note(router, 'phone', [CMD.GET_CONTACTS]);
      router.route(packet([RESP.CONTACTS_START, 9, 0, 0, 0]));
      expect(await writesNow(router, 'phone', [CMD.GET_CONTACT_BY_KEY, ...OTHER_KEY])).toBe(false);
      expect(await writesNow(router, 'phone', [CMD.SEND_TXT_MSG, 0, 0])).toBe(true);
      router.route(packet([RESP.END_OF_CONTACTS, 0, 0, 0, 0]));
      expect(await writesNow(router, 'phone', [CMD.GET_CONTACT_BY_KEY, ...OTHER_KEY])).toBe(true);
    });

    it('does not hold coresense’s own lookup behind its own stream', async () => {
      const router = new ReplyRouter();
      note(router, APP_OWNER, [CMD.GET_CONTACTS]);
      router.route(packet([RESP.CONTACTS_START, 9, 0, 0, 0]));
      expect(await writesNow(router, APP_OWNER, [CMD.GET_CONTACT_BY_KEY, ...OTHER_KEY])).toBe(true);
    });
  });

  it('gives a claimed push to its owner and withholds it from coresense', () => {
    const router = new ReplyRouter();
    const push = packet([PUSH.LOGIN_SUCCESS, 1, 1, 2, 3, 4, 5, 6]);
    expect(router.route(push)).toBeNull();
    router.claim(push, 'phone');
    expect(router.route(push)).toBe('phone');
    expect(router.takeWithheld(Uint8Array.from(push.bytes))).toBe(true);
    const ours = packet([PUSH.LOGIN_SUCCESS, 1, 1, 2, 3, 4, 5, 6]);
    router.route(ours);
    router.claim(ours, APP_OWNER);
    expect(router.takeWithheld(Uint8Array.from(ours.bytes))).toBe(false);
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

    it('holds coresense’s write while a bridge client is owed a reply, keeping the session’s order', async () => {
      vi.useFakeTimers();
      const { router, inner, outer } = link();
      note(router, 'phone', [CMD.GET_DEVICE_TIME]);
      const first = outer.send(Uint8Array.from([CMD.GET_BATT_AND_STORAGE]));
      const second = outer.send(Uint8Array.from([CMD.DEVICE_QUERY, 3]));
      await vi.advanceTimersByTimeAsync(100);
      expect(inner.sent).toEqual([]);
      router.route(packet([RESP.CURR_TIME, 1, 2, 3, 4]));
      await Promise.all([first, second]);
      expect(inner.sent.map((f) => [...f])).toEqual([[CMD.GET_BATT_AND_STORAGE], [CMD.DEVICE_QUERY, 3]]);
      expect(router.route(packet([RESP.BATT_AND_STORAGE, 1]))).toBe(APP_OWNER);
    });

    it('hands held writes over one after another without waiting for each to complete', async () => {
      vi.useFakeTimers();
      const router = new ReplyRouter();
      const handed: number[] = [];
      const outer = router.appLink({
        send: (bytes) => {
          handed.push(bytes[0]);
          return new Promise<void>(() => {});
        },
        onData: () => {},
        onStateChange: () => {},
        getState: () => 'connected',
      });
      note(router, 'phone', [CMD.GET_DEVICE_TIME]);
      void outer.send(Uint8Array.from([CMD.GET_BATT_AND_STORAGE]));
      void outer.send(Uint8Array.from([CMD.GET_DEVICE_TIME]));
      router.route(packet([RESP.CURR_TIME, 1, 2, 3, 4]));
      await vi.advanceTimersByTimeAsync(0);
      expect(handed).toEqual([CMD.GET_BATT_AND_STORAGE, CMD.GET_DEVICE_TIME]);
    });

    it('writes in the caller’s turn when nobody else is owed a reply', () => {
      const { inner, outer } = link();
      void outer.send(Uint8Array.from([CMD.GET_DEVICE_TIME]));
      expect(inner.sent).toHaveLength(1);
    });

    it('refuses coresense’s write rather than send it once the library has stopped waiting for its reply', async () => {
      vi.useFakeTimers();
      const { router, inner, outer } = link();
      // A bridge client's write still in progress (a slow BLE write).
      note(router, 'phone', [CMD.GET_CONTACTS]);
      const outcome = outer.send(Uint8Array.from([CMD.GET_DEVICE_TIME])).then(
        () => 'sent',
        (err: unknown) => (err instanceof LinkBusyError ? 'refused' : 'other'),
      );
      await vi.advanceTimersByTimeAsync(APP_TURN_WAIT_MS);
      expect(await outcome).toBe('refused');
      expect(inner.sent).toEqual([]);
      expect(router.othersWaiting('phone')).toBe(false);
      // The next write isn't stuck behind the refused one.
      router.reset();
      await outer.send(Uint8Array.from([CMD.GET_DEVICE_TIME]));
      expect(inner.sent).toHaveLength(1);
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
