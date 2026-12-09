import { describe, expect, it } from 'vitest';
import {
  describeFixDetail,
  describeFixPosition,
  describeFixStats,
  describeStatus,
  GPS_CLI_UNSUPPORTED_TEXT,
  preGateGpsReceiver,
  viewForError,
} from '../../../../src/renderer/features/gps/receiver';
import { ApiError } from '../../../../src/renderer/lib/api';

describe('GPS receiver view', () => {
  it('pre-gates only a known ver code below 14', () => {
    expect(preGateGpsReceiver(0)).toBeNull();
    expect(preGateGpsReceiver(14)).toBeNull();
    expect(preGateGpsReceiver(13)).toEqual({ kind: 'unsupported', message: GPS_CLI_UNSUPPORTED_TEXT });
  });

  it('classifies a failed read by its API code', () => {
    expect(viewForError(new ApiError('x', 501, 'gps_cli_unsupported')).kind).toBe('unsupported');
    expect(viewForError(new ApiError('no gps here', 501, 'gps_no_provider'))).toEqual({
      kind: 'noProvider',
      message: 'no gps here',
    });
    expect(viewForError(new ApiError('timed out', 503, null))).toEqual({ kind: 'error', message: 'timed out' });
    expect(viewForError('weird')).toEqual({ kind: 'error', message: 'weird' });
  });

  it('describes the state line in each mode', () => {
    expect(describeStatus({ enabled: false, periodSec: 0 })).toBe('Off · continuous');
    expect(describeStatus({ enabled: true, activity: 'off(hw)', periodSec: 3600 })).toBe('On · off(hw) · every 1 h');
  });

  it('describes a current fix, a last fix, and no fix', () => {
    expect(describeFixPosition({ current: false })).toBe('No fix yet');
    expect(describeFixPosition({ current: true, latitude: 1.5, longitude: -2 })).toBe('1.500000, -2.000000');
    expect(describeFixDetail({ current: true, latitude: 1, longitude: 2, satellites: 9 })).toBe('Current · 9 sats');
    expect(
      describeFixDetail({ current: false, latitude: 1, longitude: 2, satellites: 5, ageSec: 720, acquiringSec: 30 }),
    ).toBe('12 m old · 5 sats · acquiring 30 s');
    expect(describeFixDetail({ current: false, acquiringSec: 45 })).toBe('Acquiring 45 s');
    expect(describeFixDetail({ current: false })).toBe('—');
  });

  it('describes time-to-first-fix stats before and after a fix', () => {
    expect(describeFixStats({ consecutiveFixes: 0, consecutiveMisses: 2 })).toBe('no fix yet · 0 ok · 2 missed');
    expect(describeFixStats({ lastTtffSec: 45, maxTtffSec: 7200, consecutiveFixes: 3, consecutiveMisses: 0 })).toBe(
      'last 45 s, max 2 h · 3 ok · 0 missed',
    );
  });
});
