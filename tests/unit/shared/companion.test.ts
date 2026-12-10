import { describe, expect, it } from 'vitest';
import { companionSettingPatchSchema, localCliBodySchema } from '../../../src/shared/api/companionSchemas';
import {
  localCliSupported,
  validateAdcMultiplier,
  validateBleName,
  validateCliCommand,
  validateTzOffset,
} from '../../../src/shared/companion';
import { availabilityNote, COMPANION_CLI_COMMANDS, GET_VALUE } from '../../../src/shared/companion-cli/catalog';

describe('companion validators', () => {
  it('gates the CLI on ver code 14, treating unknown (0) as allowed', () => {
    expect(localCliSupported(13)).toBe(false);
    expect(localCliSupported(14)).toBe(true);
    expect(localCliSupported(0)).toBe(true);
  });

  it('checks a CLI line the way the library does', () => {
    expect(validateCliCommand('  ver')).toEqual({ ok: true, value: 'ver' });
    expect(validateCliCommand('v').ok).toBe(false);
    expect(validateCliCommand('a\u0000b').ok).toBe(false);
    expect(validateCliCommand('x'.repeat(172)).ok).toBe(true);
    expect(validateCliCommand('x'.repeat(173)).ok).toBe(false);
    // Its own XX| prefix is overwritten by the session's tag, so 175 fits.
    expect(validateCliCommand(`ab|${'x'.repeat(172)}`).ok).toBe(true);
    expect(validateCliCommand(`ab|${'x'.repeat(173)}`).ok).toBe(false);
    // The library counts bytes: one 2-byte character and `|` is a tag too.
    expect(validateCliCommand(`é|${'x'.repeat(171)}`).ok).toBe(true);
    expect(validateCliCommand(`é|${'x'.repeat(173)}`).ok).toBe(false);
  });

  it('BLE name: 31 bytes, none of [ ] \\ : , ? *, no control characters; empty resets', () => {
    expect(validateBleName('  Field Unit ')).toEqual({ ok: true, value: 'Field Unit' });
    expect(validateBleName('')).toEqual({ ok: true, value: '' });
    expect(validateBleName('x'.repeat(31)).ok).toBe(true);
    expect(validateBleName('x'.repeat(32)).ok).toBe(false);
    expect(validateBleName('ü'.repeat(16)).ok).toBe(false); // 32 bytes
    for (const bad of ['a[b', 'a]b', 'a\\b', 'a:b', 'a,b', 'a?b', 'a*b', 'a\tb']) {
      expect(validateBleName(bad).ok, bad).toBe(false);
    }
  });

  it('tz offset: -12 to +14, whole hours on 1.18', () => {
    expect(validateTzOffset(14, true).ok).toBe(true);
    expect(validateTzOffset(-12.5, false).ok).toBe(false);
    expect(validateTzOffset(5.75, false).ok).toBe(true);
    expect(validateTzOffset(5.75, true)).toMatchObject({ ok: false, error: expect.stringMatching(/1\.19/) });
    expect(validateTzOffset(Number.NaN, false).ok).toBe(false);
  });

  it('ADC multiplier: 0 to 10', () => {
    expect(validateAdcMultiplier(0).ok).toBe(true);
    expect(validateAdcMultiplier(10).ok).toBe(true);
    expect(validateAdcMultiplier(10.01).ok).toBe(false);
  });
});

describe('companion request schemas', () => {
  it('takes exactly one setting per write', () => {
    expect(companionSettingPatchSchema.parse({ tzOffset: 5.5 })).toEqual({ tzOffset: 5.5 });
    expect(companionSettingPatchSchema.parse({ bleName: null })).toEqual({ bleName: null });
    expect(companionSettingPatchSchema.parse({ bleName: ' Unit ' })).toEqual({ bleName: 'Unit' });
    expect(companionSettingPatchSchema.safeParse({}).success).toBe(false);
    expect(companionSettingPatchSchema.safeParse({ tzOffset: 1, buzzer: true }).success).toBe(false);
    expect(companionSettingPatchSchema.safeParse({ bleName: 'a:b' }).success).toBe(false);
    expect(companionSettingPatchSchema.safeParse({ adcMultiplier: 11 }).success).toBe(false);
    expect(companionSettingPatchSchema.safeParse({ other: 1 }).success).toBe(false);
  });

  it('refuses a CLI line the radio could not take', () => {
    expect(localCliBodySchema.safeParse({ command: 'ver' }).success).toBe(true);
    expect(localCliBodySchema.safeParse({ command: 'x' }).success).toBe(false);
  });
});

describe('companion CLI catalog', () => {
  const byName = new Map(COMPANION_CLI_COMMANDS.map((c) => [c.name, c]));
  const get = (name: string) => {
    const c = byName.get(name);
    if (!c) throw new Error(`no ${name}`);
    return c;
  };

  it('names each command once', () => {
    expect(byName.size).toBe(COMPANION_CLI_COMMANDS.length);
  });

  it('flags the destructive commands for confirmation', () => {
    for (const name of ['reboot', 'poweroff', 'shutdown', 'erase', 'rebuild', 'rm', 'set pin', 'set wifi.clear']) {
      expect(byName.get(name)?.danger, name).toBe(true);
    }
    expect(byName.get('get name')?.danger).toBeUndefined();
  });

  it('marks the rescue-console commands as unreachable over the app', () => {
    for (const name of ['erase', 'rebuild', 'ls', 'cat', 'rm']) expect(byName.get(name)?.serialOnly, name).toBe(true);
    expect(COMPANION_CLI_COMMANDS.filter((c) => c.serialOnly).map((c) => c.group)).toEqual(Array(5).fill('Rescue'));
  });

  it('marks the 1.19 keys and build-only keys', () => {
    for (const name of ['get ble.name', 'set ble.name', 'get adc.multiplier', 'get buzzer', 'gps', 'get ui.show_clock']) {
      expect(byName.get(name)?.fw, name).toBe('1.19');
    }
    for (const name of ['get tz.offset', 'set tz.offset', 'get radio', 'set pin', 'board', 'get cad']) {
      expect(byName.get(name)?.fw, name).toBe('1.18');
    }
    expect(availabilityNote(get('get buzzer'))).toBe('needs companion firmware 1.19; only on builds with PIN_BUZZER');
    expect(availabilityNote(get('get tz.offset'))).toBeNull();
    // docs/companion_cli.md lists `set freq`; the companion has no handler for it.
    expect(byName.has('set freq')).toBe(false);
  });

  it('pairs every get with a reply extractor', () => {
    for (const c of COMPANION_CLI_COMMANDS.filter((c) => c.name.startsWith('get '))) {
      expect(c.replyValue, c.name).toBe(GET_VALUE);
    }
    expect(GET_VALUE.exec('> 5.75')?.[1]).toBe('5.75');
  });
});
