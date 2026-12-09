// The firmware 1.17–1.19 catalog additions: per-kind availability, the
// firmware floor on each new command, aliases and reply extraction.
import { describe, expect, it } from 'vitest';
import { extractNodeValue } from '../../../../src/renderer/panels/repeater-admin/cli/lib/suggest';
import {
  CLI_BY_NAME,
  CLI_COMMANDS,
  type CliNodeKind,
  commandsForKind,
  GET_VALUE,
  unknownCommandReply,
} from '../../../../src/shared/repeater-cli/catalog';

const names = (kind: CliNodeKind) => commandsForKind(kind).map((c) => c.name);

describe('commandsForKind', () => {
  it('offers room.post only on room servers', () => {
    expect(names('room')).toContain('room.post');
    expect(names('repeater')).not.toContain('room.post');
    expect(names('sensor')).not.toContain('room.post');
  });

  it('offers the neighbour commands only on repeaters, the one firmware that keeps a neighbour table', () => {
    for (const n of ['neighbors', 'neighbor.remove', 'discover.neighbors']) {
      expect(names('repeater')).toContain(n);
      expect(names('room')).not.toContain(n);
      expect(names('sensor')).not.toContain(n);
    }
  });

  it('offers io only on sensors and discover.neighbors only on repeaters', () => {
    expect(names('sensor')).toContain('io');
    expect(names('repeater')).not.toContain('io');
    expect(names('repeater')).toContain('discover.neighbors');
    expect(names('room')).not.toContain('discover.neighbors');
    expect(names('sensor')).not.toContain('discover.neighbors');
  });

  it('offers the read-only password where a login can use it: repeaters and sensors, not rooms', () => {
    for (const n of ['get ro.password', 'set ro.password']) {
      expect(names('repeater')).toContain(n);
      expect(names('sensor')).toContain(n);
      expect(names('room')).not.toContain(n);
    }
  });

  it('offers allow.read.only only on room servers, the only firmware that reads it', () => {
    expect(names('room')).toContain('set allow.read.only');
    expect(names('repeater')).not.toContain('set allow.read.only');
  });

  it('keeps every unrestricted command on every kind, in catalog order', () => {
    const shared = CLI_COMMANDS.filter((c) => !c.kinds).map((c) => c.name);
    for (const kind of ['repeater', 'room', 'sensor'] as const) {
      expect(names(kind).filter((n) => shared.includes(n))).toEqual(shared);
    }
  });

  it('returns a stable array per kind', () => {
    expect(commandsForKind('room')).toBe(commandsForKind('room'));
  });
});

describe('firmware floors', () => {
  // [command, first firmware that has it] — each checked against the tags.
  const FLOORS: Array<[string, string]> = [
    ['get cad', '1.17'],
    ['set cad', '1.17'],
    ['get radio.fem.rxgain', '1.17'],
    ['set radio.fem.rxgain', '1.17'],
    ['get radio.fem.txgain', '1.17.1'],
    ['set radio.fem.txgain', '1.17.1'],
    ['get extra.sf', '1.17'],
    ['set extra.sf', '1.17'],
    ['get pwrmgt.bootreason', '1.17'],
    ['room.post', '1.17'],
    ['power', '1.18'],
    ['gps diag', '1.18'],
    ['get ro.password', '1.19'],
    ['set ro.password', '1.19'],
    ['get advert.loc', '1.19'],
    ['set advert.loc', '1.19'],
    ['gps fix', '1.19'],
    ['gps once', '1.19'],
    ['gps period', '1.19'],
    ['gps firstfix', '1.19'],
    ['gps fix_stats', '1.19'],
    ['gps guard', '1.19'],
  ];

  it.each(FLOORS)('%s needs %s', (name, fw) => {
    expect(CLI_BY_NAME[name]?.fw).toBe(fw);
  });

  it('keeps radio.rxgain at the version it first existed', () => {
    expect(CLI_BY_NAME['set radio.rxgain'].fw).toBe('1.14.1');
  });
});

describe('hardware-dependent commands', () => {
  it('names the hardware a build needs, since a 1.19 node without it also answers unknown', () => {
    expect(CLI_BY_NAME['set extra.sf'].hardware).toBe('an LR2021 radio');
    for (const n of ['get radio.fem.rxgain', 'set radio.fem.rxgain', 'get radio.fem.txgain', 'set radio.fem.txgain']) {
      expect(CLI_BY_NAME[n].hardware, n).toBeTruthy();
    }
    // The getter answers on every board.
    expect(CLI_BY_NAME['get extra.sf'].hardware).toBeUndefined();
  });
});

describe('gps once on older firmware', () => {
  const older = CLI_BY_NAME['gps once'].olderFirmwareReply;

  it('recognises the lower-case ok of the 1.16–1.18 `gps on` handler it reaches', () => {
    expect(older?.match.test('ok')).toBe(true);
    expect(older?.note).toContain('gps off');
  });

  it('doesn’t flag 1.19’s own replies', () => {
    for (const r of ['OK - turning on and acquiring', 'OK - gps already on', 'OK', 'Error, gps hw switch off']) {
      expect(older?.match.test(r), r).toBe(false);
    }
  });
});

describe('aliases', () => {
  it('makes shutdown the same destructive, no-reply command as poweroff', () => {
    const cmd = CLI_BY_NAME.poweroff;
    expect(cmd.aliases).toEqual(['shutdown']);
    expect(cmd.danger).toBe(true);
    expect(cmd.noReply).toBe(true);
  });

  it('never uses an alias that is also a command name', () => {
    for (const c of CLI_COMMANDS) for (const a of c.aliases ?? []) expect(CLI_BY_NAME[a]).toBeUndefined();
  });
});

describe('reply extraction for the new getters', () => {
  it('reads get extra.sf’s bare CSV and never prefills its sentence', () => {
    const cmd = CLI_BY_NAME['get extra.sf'];
    expect(extractNodeValue(cmd, '11,12')).toBe('11,12');
    expect(extractNodeValue(cmd, '9')).toBe('9');
    expect(extractNodeValue(cmd, 'No extra SF configured')).toBeNull();
  });

  it('reads get pwrmgt.bootreason through its colons', () => {
    const cmd = CLI_BY_NAME['get pwrmgt.bootreason'];
    expect(cmd.replyValue).toBe(GET_VALUE);
    expect(extractNodeValue(cmd, '> Reset: Brownout; Shutdown: Not available')).toBe(
      'Reset: Brownout; Shutdown: Not available',
    );
  });

  it('prefills get bridge.source in the setter’s words, so re-submitting keeps the source', () => {
    const cmd = CLI_BY_NAME['get bridge.source'];
    expect(extractNodeValue(cmd, '> logRx')).toBe('rx');
    expect(extractNodeValue(cmd, '> logTx')).toBe('tx');
    expect(extractNodeValue(cmd, '> something')).toBeNull();
  });

  it('reads get cad and get ro.password', () => {
    expect(extractNodeValue(CLI_BY_NAME['get cad'], '> off')).toBe('off');
    expect(extractNodeValue(CLI_BY_NAME['get ro.password'], '> sekrit')).toBe('sekrit');
  });
});

describe('unknownCommandReply', () => {
  it.each([
    ['Unknown command', true],
    ['??: ro.password', true],
    ['unknown config: ro.password hunter2', true],
    ['  Unknown command  ', true],
    ['Error: unsupported', false],
    ['> off', false],
    ['OK', false],
  ])('%j → %s', (reply, want) => {
    expect(unknownCommandReply(reply)).toBe(want);
  });
});
