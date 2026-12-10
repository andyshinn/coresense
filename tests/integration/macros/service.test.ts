import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderMacro } from '../../../src/main/macros/service';
import { macrosStore, resetMacrosCacheForTests } from '../../../src/main/macros/store';
import { stateHolder } from '../../../src/main/state/holder';
import { settingsStore } from '../../../src/main/storage/settings';
import { buildSampleContext } from '../../../src/shared/macros';
import { DEFAULT_APP_SETTINGS } from '../../../src/shared/types';

const ctx = () => buildSampleContext();

describe('renderMacro', () => {
  beforeEach(() => resetMacrosCacheForTests());
  it('renders a raw template string', () => {
    const r = renderMacro('hi {{ peer_name }}', ctx());
    expect(r).toEqual({ ok: true, text: 'hi Alice' });
  });
  it('renders a stored macro by id', () => {
    const m = macrosStore.add({ name: 'sig', template: 'rssi {{ rssi }}', scope: 'global' });
    expect(renderMacro(m.id, ctx())).toEqual({ ok: true, text: 'rssi -95' });
  });
  it('returns an error result instead of throwing', () => {
    const r = renderMacro('{{ nope }}', ctx());
    expect(r.ok).toBe(false);
  });

  describe('distance unit', () => {
    const DISTANCE = '{{ my_pos | distance: peer_pos | unit }}';
    afterEach(() => stateHolder().setAppSettings(DEFAULT_APP_SETTINGS));

    it('follows the in-memory app settings, not the settings file', () => {
      const metric = renderMacro(DISTANCE, ctx());
      // The holder changes as PUT /api/settings/app changes it; the file on
      // disk (written fire-and-forget) still says metric.
      stateHolder().setAppSettings({ ...DEFAULT_APP_SETTINGS, distanceUnit: 'imperial' });
      const imperial = renderMacro(DISTANCE, ctx());

      expect(settingsStore.loadAppSettings().distanceUnit).toBe('metric');
      expect(metric).toEqual({ ok: true, text: expect.stringMatching(/ km$/) });
      expect(imperial).toEqual({ ok: true, text: expect.stringMatching(/ mi$/) });
    });
  });
});
