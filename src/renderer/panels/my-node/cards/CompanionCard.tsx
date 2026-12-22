import { RefreshCw, SlidersHorizontal } from 'lucide-react';
import { type ReactNode, useId, useState } from 'react';
import {
  type CompanionSetting,
  type CompanionSettingPatch,
  MAX_COMPANION_BLE_NAME_BYTES,
  validateAdcMultiplier,
  validateBleName,
  validateTzOffset,
} from '../../../../shared/companion';
import { errorMessage } from '../../../../shared/errors';
import { Button } from '../../../components/ui/button';
import { Switch } from '../../../components/ui/switch';
import { useCompanionSettings } from '../../../features/my-node/useCompanionSettings';
import { useValueDraft } from '../../../hooks/useValueDraft';
import { useApiClient } from '../../../lib/apiClientContext';
import { notify } from '../../../lib/notify';
import { useStore } from '../../../lib/store';
import { cn } from '../../../lib/utils';
import { NodeCard } from '../NodeCard';

const INPUT =
  'h-7 w-full min-w-0 rounded-md border bg-cs-bg px-2 font-mono text-[12px] tabular-nums text-cs-text focus-visible:outline-1 focus-visible:outline-cs-accent disabled:cursor-not-allowed disabled:opacity-60';

/** UTC+5.5, UTC−3, UTC±0 */
export function fmtTz(hours: number): string {
  if (hours === 0) return 'UTC±0';
  return `UTC${hours > 0 ? '+' : '−'}${Math.abs(hours)}`;
}

/** One setting: its label, then the control, or why there is none. */
function Row({
  label,
  setting,
  hint,
  error,
  children,
}: {
  label: string;
  setting: CompanionSetting<unknown>;
  hint?: ReactNode;
  error: string | null;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1" data-setting={label}>
      <span className="label-caps text-cs-text-muted">{label}</span>
      {setting.state === 'unsupported' ? (
        <span className="text-[12px] text-cs-text-muted">{setting.reason}</span>
      ) : setting.state === 'error' ? (
        <span role="status" className="text-[12px] text-cs-warn">
          Couldn't read: {setting.message}
        </span>
      ) : (
        children
      )}
      {setting.state === 'ok' && hint ? <span className="text-[11px] text-cs-text-muted">{hint}</span> : null}
      {error ? (
        <span role="alert" className="text-[11px] text-cs-danger">
          {error}
        </span>
      ) : null}
    </div>
  );
}

/** A text field with Save; the draft resets whenever the radio's value changes. */
function DraftField({
  label,
  value,
  inputMode,
  disabled,
  validate,
  onSave,
  extra,
}: {
  label: string;
  value: string;
  inputMode?: 'decimal' | 'text';
  disabled: boolean;
  validate: (draft: string) => string | null;
  onSave: (draft: string) => void;
  extra?: ReactNode;
}) {
  const id = useId();
  const [draft, setDraft] = useValueDraft(value);
  const dirty = draft !== value;
  const invalid = dirty ? validate(draft) : null;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <input
          id={id}
          aria-label={label}
          inputMode={inputMode}
          autoComplete="off"
          spellCheck={false}
          value={draft}
          disabled={disabled}
          aria-invalid={invalid ? true : undefined}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && dirty && !invalid) onSave(draft);
          }}
          className={cn(INPUT, invalid ? 'border-cs-danger' : 'border-cs-border')}
        />
        {extra}
        <Button size="xs" disabled={disabled || !dirty || !!invalid} onClick={() => onSave(draft)}>
          Save
        </Button>
      </div>
      {invalid ? <span className="text-[11px] text-cs-danger">{invalid}</span> : null}
    </div>
  );
}

const parseNumber = (s: string) => (s.trim() === '' ? Number.NaN : Number(s));

/**
 * Settings only the radio's own CLI reaches (companion firmware 1.18+ for the
 * timezone, 1.19 for the rest). Each row is read from the radio when the card
 * mounts; one this firmware or board lacks says so instead of showing a
 * control. Writes go one at a time and show the radio's re-read value.
 */
export function CompanionCard({ className }: { className?: string }) {
  const client = useApiClient();
  const owner = useStore((s) => s.owner?.publicKeyHex ?? null);
  const connected = useStore((s) => s.transportState === 'connected');
  const view = useCompanionSettings(connected ? client : null, owner);
  const s = view.settings;
  const [saving, setSaving] = useState<keyof CompanionSettingsErrors | null>(null);
  const [errors, setErrors] = useState<CompanionSettingsErrors>({});
  const [rebootNote, setRebootNote] = useState(false);

  const save = async (field: keyof CompanionSettingsErrors, patch: CompanionSettingPatch, done: string) => {
    setSaving(field);
    setErrors((e) => ({ ...e, [field]: null }));
    try {
      const { rebootRequired } = await view.save(patch);
      if (rebootRequired) setRebootNote(true);
      notify.success(done);
    } catch (err) {
      setErrors((e) => ({ ...e, [field]: errorMessage(err) }));
    } finally {
      setSaving(null);
    }
  };

  const disabled = !connected || !client || saving !== null;
  const wholeHours = s?.tzWholeHoursOnly ?? true;

  return (
    <NodeCard
      icon={SlidersHorizontal}
      title="Companion"
      className={className}
      extras={
        <button
          type="button"
          aria-label="Read again from the radio"
          title="Read again from the radio"
          // A read racing a write could land after it and show the old value.
          disabled={!connected || view.loading || saving !== null}
          onClick={view.refresh}
          className="rounded p-1 text-cs-text-muted hover:bg-cs-bg-3 hover:text-cs-text disabled:opacity-50"
        >
          <RefreshCw aria-hidden="true" className={cn('size-3.5', view.loading && 'animate-spin')} />
        </button>
      }
    >
      {!s ? (
        view.loadError ? (
          <p role="status" className="text-[12px] text-cs-warn">
            Couldn't read the radio's settings: {view.loadError}
          </p>
        ) : (
          <p className="text-[12px] text-cs-text-muted">Reading from the radio…</p>
        )
      ) : (
        <>
          <Row
            label="Timezone"
            setting={s.tzOffset}
            error={errors.tzOffset ?? null}
            hint={
              wholeHours
                ? 'Whole hours on this firmware (fractions need 1.19). Shown on the radio’s screen.'
                : 'Shown on the radio’s screen.'
            }
          >
            {s.tzOffset.state === 'ok' ? (
              <DraftField
                label="Timezone offset, hours"
                value={String(s.tzOffset.value)}
                inputMode="decimal"
                disabled={disabled}
                validate={(d) => {
                  const c = validateTzOffset(parseNumber(d), wholeHours);
                  return c.ok ? null : c.error;
                }}
                onSave={(d) =>
                  void save('tzOffset', { tzOffset: parseNumber(d) }, `Timezone set to ${fmtTz(parseNumber(d))}`)
                }
                extra={<span className="shrink-0 font-mono text-[11px] text-cs-text-muted">{fmtTz(s.tzOffset.value)}</span>}
              />
            ) : null}
          </Row>

          <Row
            label="Bluetooth name"
            setting={s.bleName}
            error={errors.bleName ?? null}
            hint={
              rebootNote
                ? 'Saved. The radio advertises the new name after it reboots.'
                : `Up to ${MAX_COMPANION_BLE_NAME_BYTES} bytes; applies after a reboot. Empty resets to MeshCore-<node name>.`
            }
          >
            {s.bleName.state === 'ok' ? (
              <DraftField
                label="Bluetooth name"
                value={s.bleName.value}
                inputMode="text"
                disabled={disabled}
                validate={(d) => {
                  const c = validateBleName(d);
                  return c.ok ? null : c.error;
                }}
                onSave={(d) => void save('bleName', { bleName: d.trim() === '' ? null : d.trim() }, 'Bluetooth name saved')}
              />
            ) : null}
          </Row>

          <Row
            label="Battery calibration"
            setting={s.adcMultiplier}
            error={errors.adcMultiplier ?? null}
            hint="ADC multiplier, 0 to 10. Save 0 to return to the board default."
          >
            {s.adcMultiplier.state === 'ok' ? (
              <DraftField
                label="Battery ADC multiplier"
                value={String(s.adcMultiplier.value)}
                inputMode="decimal"
                disabled={disabled}
                validate={(d) => {
                  const c = validateAdcMultiplier(parseNumber(d));
                  return c.ok ? null : c.error;
                }}
                onSave={(d) => void save('adcMultiplier', { adcMultiplier: parseNumber(d) }, 'Battery calibration saved')}
              />
            ) : null}
          </Row>

          <Row label="Buzzer" setting={s.buzzer} error={errors.buzzer ?? null}>
            {s.buzzer.state === 'ok' ? (
              <span className="flex items-center gap-2">
                <Switch
                  size="sm"
                  aria-label="Buzzer"
                  checked={s.buzzer.value}
                  disabled={disabled}
                  onCheckedChange={(on) => void save('buzzer', { buzzer: on }, `Buzzer ${on ? 'on' : 'off'}`)}
                />
                <span className="text-[12px] text-cs-text">{s.buzzer.value ? 'On' : 'Off'}</span>
              </span>
            ) : null}
          </Row>
        </>
      )}
    </NodeCard>
  );
}

type CompanionSettingsErrors = Partial<Record<'tzOffset' | 'bleName' | 'adcMultiplier' | 'buzzer', string | null>>;
