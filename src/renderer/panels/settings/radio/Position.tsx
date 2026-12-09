import { MapPin } from 'lucide-react';
import { GPS_UNAVAILABLE_REASON, type GpsConfig } from '../../../../shared/types';
import { NumberInput, Row, Toggle } from '../../../components/settings/Field';
import { SettingsSection } from '../../../components/settings/SettingsSection';
import { useOnScreen, useRadioSettingsWatch } from '../../../hooks/useRadioSettingsWatch';
import { api } from '../../../lib/api';
import { useApiClient } from '../../../lib/apiClientContext';
import { notify } from '../../../lib/notify';
import { useStore } from '../../../lib/store';
import { useSettingsSection } from '../useSectionDraft';

const eqGps = (a: GpsConfig, b: GpsConfig) => a.enabled === b.enabled && a.intervalSec === b.intervalSec;

export function PositionSection() {
  const client = useApiClient();
  const saved = useStore((s) => s.gpsConfig);
  const connected = useStore((s) => s.transportState === 'connected');
  // Only `false` locks the controls: `undefined` (not asked yet, older
  // firmware) still lets the user try.
  const unavailable = useStore((s) => s.deviceCapabilities.gps === false);
  // While these rows are on screen, follow a toggle made with the radio's button.
  const [rowsRef, rowsOnScreen] = useOnScreen<HTMLDivElement>();
  useRadioSettingsWatch(connected && rowsOnScreen);
  const { draft, setDraft, sectionProps } = useSettingsSection({
    id: 'radio-position',
    saved,
    eq: eqGps,
    onSave: async (d) => {
      if (!client) throw new Error('No server connection');
      await api.putGpsConfig(client, d);
      notify.success('Position settings saved');
    },
  });

  return (
    <SettingsSection
      {...sectionProps}
      icon={MapPin}
      title="Position"
      description="On-device GPS module configuration."
      canSave={!!client && connected && !unavailable}
    >
      <div ref={rowsRef}>
        <Row
          label="GPS enabled"
          description={
            unavailable ? GPS_UNAVAILABLE_REASON : 'Power on the GPS receiver. Only relevant if your board has one.'
          }
          changed={draft.enabled !== saved.enabled}
          control={
            <Toggle
              checked={draft.enabled}
              disabled={!connected || unavailable}
              onChange={(enabled) => setDraft((s) => ({ ...s, enabled }))}
            />
          }
        />
        <Row
          label="Update interval"
          description="Seconds between fixes. Allowed range 60..86399."
          changed={draft.intervalSec !== saved.intervalSec}
          control={
            <NumberInput
              value={draft.intervalSec}
              min={60}
              max={86399}
              step={60}
              suffix="s"
              disabled={!connected || unavailable}
              onChange={(intervalSec) => setDraft((s) => ({ ...s, intervalSec }))}
            />
          }
        />
      </div>
    </SettingsSection>
  );
}
