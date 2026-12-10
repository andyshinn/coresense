import { ScrollText } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { PACKET_LOG_BOUNDS, type UiState } from '../../../shared/types';
import { NumberInput, Row, Toggle } from '../../components/settings/Field';
import { SettingsSection } from '../../components/settings/SettingsSection';
import { api } from '../../lib/api';
import { useApiClient } from '../../lib/apiClientContext';
import { useStore } from '../../lib/store';
import { useSettingsSection } from './useSectionDraft';

type PacketLogSettings = UiState['packetLog'];

const eqPacketLog = (a: PacketLogSettings, b: PacketLogSettings) =>
  a.liveBufferSize === b.liveBufferSize &&
  a.storedHistorySize === b.storedHistorySize &&
  a.hideSensitive === b.hideSensitive;

// Draft + Save, like every other section — NOT live-update. A live input commits
// each keystroke, so typing 50000 first commits 5: the live buffer would be
// trimmed to it at once, and main would prune the stored packets table down to
// it. Clamping happens only on save, so neither side ever sees a half-typed value.
//
// Saved through PUT /api/settings/packet-log, not the whole-UiState write every
// other `ui` field rides on: main owns these settings and the store adopts only
// the value main answers with. An edit main never confirmed (a failed save, or
// one the user discards) never reaches the store, so no later ui-state write can
// carry it to main, and Hide sensitive packets can't be switched off behind the
// user's back.
export function PacketLogSection() {
  const client = useApiClient();
  const saved = useStore((s) => s.ui.packetLog);
  const setPacketLogSettings = useStore((s) => s.setPacketLogSettings);
  // What the user has edited since the draft was last clean, field by field.
  // Only these are sent, and only these come from the draft: every other field
  // follows `saved`, so another window's change (say, turning Hide sensitive
  // packets on) is neither shown stale here nor reverted by saving an unrelated
  // retention edit.
  const edits = useRef<Partial<PacketLogSettings>>({});
  const { draft, setDraft, dirty, sectionProps } = useSettingsSection({
    id: 'extra-packetlog',
    saved,
    eq: eqPacketLog,
    onSave: async () => {
      if (!client) throw new Error('not connected to the app');
      // Main normalises (floors, then clamps into PACKET_LOG_BOUNDS) and
      // answers with what it applied. A failure throws before anything changes:
      // the edit stays pending in the draft, and the caller toasts the error.
      const sent = edits.current;
      const { packetLog } = await api.putPacketLogSettings(client, sent);
      // Drop what this request carried, but not an edit made while it was in
      // flight (a different field, or the same one changed again).
      const later: Partial<PacketLogSettings> = {};
      for (const [k, v] of Object.entries(edits.current) as [keyof PacketLogSettings, unknown][]) {
        if (!(k in sent) || sent[k] !== v) Object.assign(later, { [k]: v });
      }
      edits.current = later;
      setPacketLogSettings(packetLog);
      // Show what was actually applied. useSectionDraft only adopts a new saved
      // value while the draft is clean, and a clamped save leaves the draft
      // holding the out-of-range number — stuck "Unsaved" against a value it
      // never had.
      setDraft({ ...packetLog, ...later });
    },
  });

  // useSectionDraft keeps a dirty draft whole and resets a clean one; either
  // way, the draft is the saved value with the user's pending edits on top.
  useEffect(() => {
    setDraft((d) => {
      const rebased = { ...saved, ...edits.current };
      return eqPacketLog(rebased, d) ? d : rebased;
    });
  }, [saved, setDraft]);
  // Clean again (saved, discarded, or edited back): nothing is pending.
  useEffect(() => {
    if (!dirty) edits.current = {};
  }, [dirty]);

  const edit = <K extends keyof PacketLogSettings>(key: K, value: PacketLogSettings[K]) => {
    edits.current = { ...edits.current, [key]: value };
    setDraft((s) => ({ ...s, [key]: value }));
  };

  return (
    <SettingsSection
      {...sectionProps}
      canSave={!!client}
      icon={ScrollText}
      title="Packet Log"
      description="How many packets the Packet Log keeps in memory and on disk, and which it leaves out."
    >
      <Row
        label="Live buffer"
        description="Packets kept in memory and shown in the list."
        changed={draft.liveBufferSize !== saved.liveBufferSize}
        control={
          <NumberInput
            value={draft.liveBufferSize}
            min={PACKET_LOG_BOUNDS.liveBufferSize.min}
            max={PACKET_LOG_BOUNDS.liveBufferSize.max}
            step={100}
            onChange={(v) => edit('liveBufferSize', v)}
          />
        }
      />
      <Row
        label="Stored history"
        description="Packets saved to disk so the log survives a reload. 0 turns off saving."
        changed={draft.storedHistorySize !== saved.storedHistorySize}
        control={
          <NumberInput
            value={draft.storedHistorySize}
            min={PACKET_LOG_BOUNDS.storedHistorySize.min}
            max={PACKET_LOG_BOUNDS.storedHistorySize.max}
            step={1000}
            onChange={(v) => edit('storedHistorySize', v)}
          />
        }
      />
      <Row
        label="Hide sensitive packets"
        description="Leave the radio's private key, direct messages and private-channel traffic out of the log, on screen and on disk. Applies to packets received from now on; clear the log to remove earlier ones."
        changed={draft.hideSensitive !== saved.hideSensitive}
        control={<Toggle checked={draft.hideSensitive} onChange={(v) => edit('hideSensitive', v)} />}
      />
    </SettingsSection>
  );
}
