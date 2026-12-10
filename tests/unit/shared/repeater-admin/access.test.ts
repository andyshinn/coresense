// Which admin features each node kind answers, and to which login role
// (request handlers at v1.19.0; roles from ClientACL.h).
import { describe, expect, it } from 'vitest';
import {
  type AdminFeature,
  type AdminNodeKind,
  adminNodeKind,
  BLANK_LOGIN,
  describeAccess,
  featureAccess,
  roleAtLeast,
  telemetryScope,
} from '../../../../src/shared/repeater-admin/access';
import type { RepeaterAclRole } from '../../../../src/shared/types';

const ROLES: RepeaterAclRole[] = ['guest', 'readOnly', 'readWrite', 'admin'];
const FEATURES: AdminFeature[] = ['status', 'telemetry', 'acl', 'neighbours', 'owner', 'cli'];

describe('adminNodeKind', () => {
  it('maps the three remote-admin kinds and rejects the rest', () => {
    expect(adminNodeKind('repeater')).toBe('repeater');
    expect(adminNodeKind('room')).toBe('room');
    expect(adminNodeKind('sensor')).toBe('sensor');
    expect(adminNodeKind('chat')).toBeNull();
  });
});

describe('roleAtLeast', () => {
  it('orders guest < readOnly < readWrite < admin', () => {
    for (const [i, a] of ROLES.entries()) {
      for (const [j, b] of ROLES.entries()) expect(roleAtLeast(a, b)).toBe(i >= j);
    }
  });
});

describe('featureAccess', () => {
  const ANSWERED: Record<AdminNodeKind, AdminFeature[]> = {
    repeater: FEATURES,
    room: ['status', 'telemetry', 'acl', 'cli'],
    sensor: ['telemetry', 'acl', 'cli'],
  };

  it.each(Object.entries(ANSWERED) as Array<[AdminNodeKind, AdminFeature[]]>)('%s answers exactly %j', (kind, answered) => {
    for (const f of FEATURES) {
      const a = featureAccess(kind, 'admin', f);
      expect(a.answered, f).toBe(answered.includes(f));
      if (!a.answered) {
        expect(a.allowed).toBe(false);
        expect(a.reason).toMatch(/^(Repeaters|Room servers|Sensors) /);
      }
    }
  });

  it.each(['acl', 'cli'] as const)('%s needs an admin login on every kind', (feature) => {
    for (const kind of ['repeater', 'room', 'sensor'] as const) {
      expect(featureAccess(kind, 'admin', feature)).toEqual({ answered: true, allowed: true, reason: null });
      for (const role of ['guest', 'readOnly', 'readWrite'] as const) {
        const a = featureAccess(kind, role, feature);
        expect(a.allowed).toBe(false);
        expect(a.reason).toContain('Needs an admin login');
      }
      expect(featureAccess(kind, null, feature).reason).toBe('Needs an admin login.');
    }
  });

  it('names the role a refused login has', () => {
    expect(featureAccess('repeater', 'readOnly', 'acl').reason).toBe('Needs an admin login — this one is Read-only.');
  });

  it('serves guest-level features to every role', () => {
    for (const role of ROLES) {
      expect(featureAccess('repeater', role, 'status').allowed).toBe(true);
      expect(featureAccess('sensor', role, 'telemetry').allowed).toBe(true);
      expect(featureAccess('repeater', role, 'neighbours').allowed).toBe(true);
    }
  });
});

describe('telemetryScope', () => {
  it('gives a guest base telemetry on every kind', () => {
    for (const kind of ['repeater', 'room', 'sensor'] as const) expect(telemetryScope(kind, 'guest')).toBe('base');
  });

  it('flags that a sensor may withhold location from a read-only or read-write login', () => {
    expect(telemetryScope('sensor', 'readOnly')).toBe('fullMaybeNoLocation');
    expect(telemetryScope('sensor', 'readWrite')).toBe('fullMaybeNoLocation');
    expect(telemetryScope('sensor', 'admin')).toBe('full');
    expect(telemetryScope('repeater', 'readOnly')).toBe('full');
  });
});

describe('describeAccess', () => {
  it('tells a sensor read-only login about the location caveat and history', () => {
    const lines = describeAccess('sensor', 'readOnly');
    expect(lines).toContain('Telemetry: full, but no location if you logged in with the shared read-only password');
    expect(lines).toContain('History (min/avg/max): yes');
    expect(lines).toContain('CLI and ACL: admin only');
  });

  it('tells a room guest it can read but not post', () => {
    const lines = describeAccess('room', 'guest');
    expect(lines).toContain('Posting: no — guests can only read posts');
    expect(lines.some((l) => l.startsWith('Telemetry subscriptions'))).toBe(false);
  });

  it('gives an admin everything', () => {
    expect(describeAccess('repeater', 'admin')).toEqual([
      'Telemetry: full',
      'Telemetry subscriptions: yes (repeaters need firmware 1.19, sensors 1.18)',
      'CLI and ACL: yes',
    ]);
  });
});

describe('BLANK_LOGIN', () => {
  it('never promises a guest login: a saved ACL entry wins on every kind', () => {
    for (const kind of ['repeater', 'room', 'sensor'] as const) {
      expect(BLANK_LOGIN[kind].button).not.toMatch(/guest/i);
    }
    expect(BLANK_LOGIN.repeater.explain).toContain('saved');
    expect(BLANK_LOGIN.room.explain).toContain('saved');
    expect(BLANK_LOGIN.sensor.explain).toContain('ACL');
    expect(BLANK_LOGIN.repeater.explain).toContain('guest');
    expect(BLANK_LOGIN.sensor.explain).toContain('times out');
    expect(BLANK_LOGIN.room.explain).toContain('times out');
  });
});
