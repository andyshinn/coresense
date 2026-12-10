import { describe, expect, it } from 'vitest';
import { stateHolder } from '../../../src/main/state/holder';
import { type AppSettings, DEFAULT_APP_SETTINGS } from '../../../src/shared/types';
import { json, testRoutes } from '../../support/api';

// The silent-radio threshold (Settings › App › Behavior): how long a connected
// BLE radio may leave a write unanswered before the link is reset.

const put = (settings: unknown) => testRoutes().request('/api/settings/app', json('PUT', settings));

const withThreshold = (silentRadioResetMin: unknown): AppSettings =>
  ({ ...DEFAULT_APP_SETTINGS, connection: { silentRadioResetMin } }) as AppSettings;

describe('PUT /api/settings/app — silent-radio threshold', () => {
  it('saves a value in range', async () => {
    const res = await put(withThreshold(10));

    expect(res.status).toBe(200);
    expect(stateHolder().getAppSettings().connection).toEqual({ silentRadioResetMin: 10 });
  });

  it.each([2, 60])('accepts the bound %p', async (value) => {
    const res = await put(withThreshold(value));

    expect(res.status).toBe(200);
    expect(stateHolder().getAppSettings().connection.silentRadioResetMin).toBe(value);
  });

  it.each([1, 0, -3, 61, 2.5, '5', null])('refuses %p, and does not persist it', async (value) => {
    stateHolder().setAppSettings(withThreshold(7));

    const res = await put(withThreshold(value));

    expect(res.status).toBe(400);
    expect((await res.json()) as { code: string }).toMatchObject({ code: 'invalid_body' });
    expect(stateHolder().getAppSettings().connection.silentRadioResetMin).toBe(7);
  });

  it('refuses a body with no connection block', async () => {
    stateHolder().setAppSettings(withThreshold(7));
    const { connection: _connection, ...rest } = DEFAULT_APP_SETTINGS;

    const res = await put(rest);

    expect(res.status).toBe(400);
    expect(stateHolder().getAppSettings().connection.silentRadioResetMin).toBe(7);
  });
});
