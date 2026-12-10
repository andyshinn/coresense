import { describe, expect, it } from 'vitest';
import {
  formatHostPort,
  formatTcpDeviceId,
  isTcpDeviceId,
  MESHCORE_TCP_DEFAULT_PORT,
  parseHostPort,
  parseTcpDeviceId,
} from '../../../src/shared/tcpTarget';

describe('parseHostPort', () => {
  it.each([
    ['192.168.1.50:5000', { host: '192.168.1.50', port: 5000 }],
    ['meshcore-a1b2.local:4403', { host: 'meshcore-a1b2.local', port: 4403 }],
    ['  radio.lan  ', { host: 'radio.lan', port: MESHCORE_TCP_DEFAULT_PORT }],
    ['10.0.0.7', { host: '10.0.0.7', port: MESHCORE_TCP_DEFAULT_PORT }],
    ['[fe80::1]:5001', { host: 'fe80::1', port: 5001 }],
    ['[::1]', { host: '::1', port: MESHCORE_TCP_DEFAULT_PORT }],
    ['fe80::1', { host: 'fe80::1', port: MESHCORE_TCP_DEFAULT_PORT }],
  ])('reads %j', (input, expected) => {
    expect(parseHostPort(input)).toEqual(expected);
  });

  it.each([
    '',
    '   ',
    'host:',
    'host:0',
    'host:65536',
    'host:50a',
    'http://radio:5000',
    'bad host:5000',
    '-leading.dash',
    '[fe80::1',
    '[fe80::1]5000',
    '[not-v6]:5000',
  ])('rejects %j', (input) => {
    expect(parseHostPort(input)).toBeNull();
  });

  it('requires a port when there is no default', () => {
    expect(parseHostPort('radio.lan', null)).toBeNull();
    expect(parseHostPort('radio.lan:5000', null)).toEqual({ host: 'radio.lan', port: 5000 });
  });
});

describe('tcp device ids', () => {
  it('round-trips a host and port through a device id', () => {
    for (const target of [
      { host: '192.168.1.50', port: 5000 },
      { host: 'radio.local', port: 1 },
      { host: 'fe80::1', port: 65_535 },
    ]) {
      const id = formatTcpDeviceId(target);
      expect(isTcpDeviceId(id)).toBe(true);
      expect(parseTcpDeviceId(id)).toEqual(target);
    }
  });

  it('brackets an IPv6 literal so its colons are not read as the port', () => {
    expect(formatTcpDeviceId({ host: 'fe80::1', port: 5000 })).toBe('tcp:[fe80::1]:5000');
    expect(formatHostPort({ host: '10.0.0.7', port: 5000 })).toBe('10.0.0.7:5000');
  });

  it('does not take a BLE peripheral id, or a tcp id with no port, for a WiFi radio', () => {
    expect(isTcpDeviceId('a4c138f0e1d2')).toBe(false);
    expect(parseTcpDeviceId('a4c138f0e1d2')).toBeNull();
    expect(parseTcpDeviceId('tcp:radio.lan')).toBeNull();
  });
});
