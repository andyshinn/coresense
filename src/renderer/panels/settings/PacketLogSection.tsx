import { ScrollText } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { normalizePacketLog } from '../../../shared/packetLog';
import { PACKET_LOG_BOUNDS, type UiState } from '../../../shared/types';
import { flushUiState } from '../../app/useUiStatePersistence';
import { NumberInput, Row, Toggle } from '../../components/settings/Field';
import { SettingsSection } from '../../components/settings/SettingsSection';
import { useStore } from '../../lib/store';
import { useSettingsSection } from './useSectionDraft';

type PacketLogSettings = UiState['packetLog'];

const eqPacketLog = (a: PacketLogSettings, b: PacketLogSettings) =>
  a.liveBufferSize === b.liveBufferSize &&
  a.storedHistorySize === b.storedHistorySize &&
  a.hideSensitive === b.hideSensitive;

// Draft + Save, like every other section — NOT live-update. A live input commits
// each keystroke, so typing 50000 first commits 5: the live buffer is trimmed in
// memory at once, and because ui-state writes are leading-edge coalesced
// (app/useUiStatePersistence.ts) main receives the 5 immediately and prunes the
// stored packets table down to it on the very next packet. Clamping happens only
// on save, so neither side ever sees a half-typed value.
export function PacketLogSection() {
  const saved = useStore((s) => s.ui.packetLog);
  const setPacketLogSettings = useStore((s) => s.setPacketLogSettings);
  // What the user has edited since the draft was last clean, field by field.
  // Only these come from the draft: every other field follows `saved`, so
  // another window's change (say, turning Hide sensitive packets on) is neither
  // shown stale here nor reverted by saving an unrelated retention edit.
  const edits = useRef<Partial<PacketLogSettings>>({});
  const { draft, setDraft, dirty, sectionProps } = useSettingsSection({
    id: 'extra-packetlog',
    saved,
    eq: eqPacketLog,
    onSave: async () => {
      const before = useStore.getState().ui.packetLog;
      const pending = edits.current;
      // The same normalisation main applies where UiState enters (floor, then
      // clamp into PACKET_LOG_BOUNDS), so what the draft shows is what main keeps.
      const next = normalizePacketLog({ ...before, ...pending });
      edits.current = {};
      setPacketLogSettings(next);
      // Show what was actually applied. useSectionDraft only adopts a new saved
      // value while the draft is clean, and a clamped save leaves the draft
      // holding the out-of-range number — stuck "Unsaved" against a value it
      // never had. Runs on click, long after setDraft is initialised.
      setDraft(next);
      // Save finishes once main has the setting, not on the next coalesced
      // write: until then main still logs what the user just chose to hide.
      try {
        await flushUiState({ strict: true });
      } catch (err) {
        // Main never got it. Don't show a setting main isn't applying: put back
        // the fields this save changed, and keep the edit pending (the effect
        // below rebases the draft onto it) so Save can retry. The caller toasts
        // the error. Only those fields, and only where they still hold this
        // save's value: anything another window changed meanwhile came from
        // main and stays, so the rollback's own write can't revert it.
        const now = useStore.getState().ui.packetLog;
        const rollback: Partial<PacketLogSettings> = {};
        for (const k of Object.keys(pending) as (keyof PacketLogSettings)[]) {
          if (now[k] === next[k]) Object.assign(rollback, { [k]: before[k] });
        }
        edits.current = { ...pending, ...edits.current };
        if (Object.keys(rollback).length > 0) setPacketLogSettings(rollback);
        throw err;
      }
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
