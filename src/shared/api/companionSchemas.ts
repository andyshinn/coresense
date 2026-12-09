// Request bodies for the radio's own CLI and its companion settings
// (shared/companion.ts). Kept apart from schemas.ts so the routes' validation
// travels with the feature.

import { z } from 'zod';
import {
  ADC_MULTIPLIER_RANGE,
  type CompanionSettingPatch,
  TZ_OFFSET_RANGE,
  validateBleName,
  validateCliCommand,
} from '../companion';

/** POST /api/device/cli */
export const localCliBodySchema = z.object({
  command: z.string().superRefine((value, ctx) => {
    const checked = validateCliCommand(value);
    if (!checked.ok) ctx.addIssue({ code: 'custom', message: checked.error });
  }),
});

const bleNameSchema = z
  .string()
  .nullable()
  .superRefine((value, ctx) => {
    if (value === null) return;
    const checked = validateBleName(value);
    if (!checked.ok) ctx.addIssue({ code: 'custom', message: checked.error });
  })
  .transform((value) => (value === null ? null : value.trim()));

/** PUT /api/device/companion-settings: exactly one field per call, so a value
 *  the radio refuses fails alone. Whole-hours-only on 1.18 is the library's
 *  read-back check (it rejects after the write), not this schema's. */
export const companionSettingPatchSchema = z
  .object({
    tzOffset: z.number().min(TZ_OFFSET_RANGE.min).max(TZ_OFFSET_RANGE.max).optional(),
    bleName: bleNameSchema.optional(),
    adcMultiplier: z.number().min(ADC_MULTIPLIER_RANGE.min).max(ADC_MULTIPLIER_RANGE.max).optional(),
    buzzer: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.values(v).filter((x) => x !== undefined).length === 1, {
    message: 'Set exactly one of tzOffset, bleName, adcMultiplier, buzzer',
  })
  .transform((v) => {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined);
    return Object.fromEntries(entries) as CompanionSettingPatch;
  });
