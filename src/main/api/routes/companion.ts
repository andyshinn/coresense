// The connected radio's own CLI and its CLI-only settings (device/companionCli.ts).
//
//   POST /api/device/cli                   run one line, resolve the reply verbatim
//   GET  /api/device/companion-settings    read tz offset, BLE name, ADC multiplier, buzzer
//   PUT  /api/device/companion-settings    write exactly one of them, answer the re-read
//
// Status codes: 501 `cli_unsupported` (no CLI on this firmware, or not this
// key), 400 `invalid_body` (refused before sending), 504 `cli_timeout`, 422
// `cli_refused` (the radio answered an error; the message is its reply), 503
// `transport`. A radio CLI reply of `Unknown command` from POST /cli is a 200:
// the radio did answer.

import type { Context, Hono } from 'hono';
import { companionSettingPatchSchema, localCliBodySchema } from '../../../shared/api/companionSchemas';
import type { ApiErrorBody } from '../../../shared/api/contract';
import type { CompanionSettingsWriteResponse, LocalCliResponse } from '../../../shared/companion';
import {
  type CompanionCliFailure,
  classifyCliError,
  readCompanionSettings,
  runLocalCli,
  writeCompanionSetting,
} from '../../device/companionCli';
import { protocolSession } from '../../protocol';
import { stateHolder } from '../../state/holder';
import { transportManager } from '../../transport/manager';
import { InvalidBodyError, readJson } from '../body';

function failureResponse(c: Context, f: CompanionCliFailure, field = 'command') {
  switch (f.kind) {
    case 'unsupported':
      return c.json({ error: f.message, code: 'cli_unsupported' } satisfies ApiErrorBody, 501);
    case 'invalid':
      throw new InvalidBodyError([{ path: field, message: f.message }]);
    case 'timeout':
      return c.json({ error: f.message, code: 'cli_timeout' } satisfies ApiErrorBody, 504);
    case 'refused':
      return c.json({ error: f.message, code: 'cli_refused' } satisfies ApiErrorBody, 422);
    default:
      return c.json({ error: f.message, code: 'transport' } satisfies ApiErrorBody, 503);
  }
}

const noRadio = (c: Context) => c.json({ error: 'no radio attached', code: 'transport' } satisfies ApiErrorBody, 503);

export function registerCompanionRoutes(api: Hono): void {
  api.post('/api/device/cli', async (c) => {
    const { command } = await readJson(c, localCliBodySchema);
    if (!transportManager.isConnected()) return noRadio(c);
    const { firmwareVerCode } = stateHolder().getDeviceInfo();
    try {
      // The client's abort (console closed, page left) stops the wait; the
      // radio still runs the command, and the library drops its late reply.
      const reply = await runLocalCli(protocolSession().companionCli(), firmwareVerCode, command, {
        signal: c.req.raw.signal,
      });
      return c.json({ reply } satisfies LocalCliResponse);
    } catch (err) {
      return failureResponse(c, classifyCliError(err));
    }
  });

  api.get('/api/device/companion-settings', async (c) => {
    if (!transportManager.isConnected()) return noRadio(c);
    return c.json(await readCompanionSettings(protocolSession().companionCli(), stateHolder().getDeviceInfo()));
  });

  api.put('/api/device/companion-settings', async (c) => {
    const patch = await readJson(c, companionSettingPatchSchema);
    if (!transportManager.isConnected()) return noRadio(c);
    const session = protocolSession().companionCli();
    const deviceInfo = stateHolder().getDeviceInfo();
    let rebootRequired: boolean;
    try {
      ({ rebootRequired } = await writeCompanionSetting(session, deviceInfo.firmwareVerCode, patch));
    } catch (err) {
      return failureResponse(c, classifyCliError(err), Object.keys(patch)[0]);
    }
    const settings = await readCompanionSettings(session, deviceInfo);
    return c.json({
      ok: true,
      settings,
      ...(rebootRequired ? { rebootRequired: true as const } : {}),
    } satisfies CompanionSettingsWriteResponse);
  });
}
