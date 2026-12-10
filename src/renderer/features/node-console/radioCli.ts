// The radio's own CLI in My Node's console (companion firmware 1.18+).
//
// The catalog (shared/companion-cli) becomes console commands that send the
// line as typed. An app-side command of the same name wins (`ver`, `get name`,
// `set name`, `get radio`, `set tx`): those go through the library, so the app
// learns what changed, and they work on every firmware. A line no command
// matches still goes to the radio, which knows board-specific keys the catalog
// can only guess at.
//
// On a radio that reported ver code < 14 the CLI commands stay listed (as
// unavailable) and refuse before sending.

import { cliCallerTag, LOCAL_CLI_TIMEOUT_MS, LOCAL_CLI_UNKNOWN_COMMAND, localCliSupported } from '../../../shared/companion';
import { availabilityNote, COMPANION_CLI_COMMANDS, type CompanionCliCommand } from '../../../shared/companion-cli/catalog';
import { ApiError } from '../../lib/api';
import { resolveCommand } from '../../panels/repeater-admin/cli/lib/parse';
import { type ConsoleOutput, type ConsolePort, type ConsoleState, ConsoleUsageError, type NodeCommand } from './types';

/** Shown by every refused CLI line on firmware before 1.18. */
export function needsCliMessage(state: ConsoleState): string {
  const fw = state.deviceInfo.firmwareVersion;
  return `The radio's own CLI needs companion firmware 1.18 or later${fw ? ` (this radio runs ${fw})` : ''}`;
}

export function cliSupported(state: ConsoleState): boolean {
  return localCliSupported(state.deviceInfo.firmwareVerCode);
}

/** The radio answered with an error: the line ran, the radio refused it. */
export class RadioCliRefusal extends Error {
  /** `Unknown command`: the radio ran nothing, so the console marks it refused. */
  readonly unknownCommand: boolean;
  constructor(message: string, unknownCommand = false) {
    super(message);
    this.name = 'RadioCliRefusal';
    this.unknownCommand = unknownCommand;
  }
}

const isErrorReply = (reply: string) => /^error\b/i.test(reply);

/** A line's own `XX|` reply tag (by UTF-8 bytes, as the library finds it). */
export const callerTag = cliCallerTag;

// `set pin <pin>`, `set wifi.pwd <password>`: kept out of history and the transcript.
const CREDENTIAL_LINE = /^(set\s+(?:pin|wifi\.pwd))\s+(\S.*)$/i;
export const MASK = '••••••';

/** A credential line: its masked text, and how to mask its reply. `set pin`
 *  echoes the PIN as the firmware stored it (zero-padded, numeric prefix
 *  only), so every digit run is masked; a Wi-Fi password is masked as typed.
 *  Null when the line carries none. */
export function redactCredential(line: string): { masked: string; hide: (reply: string) => string } | null {
  const trimmed = line.trim();
  const tag = callerTag(trimmed) ?? '';
  const m = CREDENTIAL_LINE.exec(trimmed.slice(tag.length));
  if (!m) return null;
  const secret = m[2];
  const isPin = /pin$/i.test(m[1]);
  return {
    masked: `${tag}${m[1]} ${MASK}`,
    // Digit runs first, so a padded echo (`001234`) masks whole.
    hide: (reply) => (isPin ? reply.replace(/\d+/g, MASK) : reply).split(secret).join(MASK),
  };
}

/** A reply as transcript lines, or a refusal for an error reply. A caller's
 *  tag is taken off before the reply is classified (a refusal keeps it). */
export function replyOutput(reply: string, cmd: CompanionCliCommand | null, tag: string | null = null): ConsoleOutput {
  if (tag && reply.startsWith(tag)) {
    try {
      return replyOutput(reply.slice(tag.length), cmd);
    } catch (err) {
      if (err instanceof RadioCliRefusal) throw new RadioCliRefusal(`${tag}${err.message}`, err.unknownCommand);
      throw err;
    }
  }
  if (reply === LOCAL_CLI_UNKNOWN_COMMAND) {
    const why = cmd ? availabilityNote(cmd) : null;
    throw new RadioCliRefusal(why ? `${LOCAL_CLI_UNKNOWN_COMMAND} — ${why}` : LOCAL_CLI_UNKNOWN_COMMAND, true);
  }
  if (isErrorReply(reply)) throw new RadioCliRefusal(reply);
  if (reply === '') return { lines: ['Done · the radio sent no reply text'] };
  return { lines: reply.split(/\r?\n/) };
}

/** A failed request as the line the transcript shows. */
function failureMessage(err: unknown, state: ConsoleState): string {
  if (err instanceof ApiError) {
    if (err.code === 'cli_unsupported') return needsCliMessage(state);
    if (err.code === 'cli_timeout') return `No reply from the radio in ${LOCAL_CLI_TIMEOUT_MS / 1000} s`;
  }
  return err instanceof Error ? err.message : String(err);
}

async function sendLine(port: ConsolePort, line: string, cmd: CompanionCliCommand | null): Promise<ConsoleOutput> {
  const state = port.getState();
  if (!cliSupported(state)) throw new ConsoleUsageError(needsCliMessage(state));
  // The prompt asks before a destructive command by name; `XX|poweroff` would
  // reach the radio without that, so a tagged one is refused.
  const tag = callerTag(line);
  const tagged = tag ? resolveCommand(line.trim().slice(tag.length), COMPANION_CLI_COMMANDS) : null;
  if (tagged?.danger) {
    throw new ConsoleUsageError(`${tagged.name} asks before it is sent: type it without the ${tag} tag`);
  }
  let reply: string;
  try {
    reply = await port.runCli(line.trim());
  } catch (err) {
    if (err instanceof ApiError && err.status === 400) throw new ConsoleUsageError(err.message);
    if (cmd?.noReply && err instanceof ApiError) {
      // poweroff/shutdown never answer: the radio goes dark mid-wait, so the
      // wait times out or the link drops. Neither proves the frame went out.
      // A timeout can't tell a radio that went dark from a write still queued.
      if (err.code === 'cli_timeout') {
        return {
          lines: ['No reply · expected once the radio powers off, but delivery is not confirmed'],
          unconfirmed: true,
        };
      }
      if (err.status === 503)
        throw new Error(`Not confirmed · the link dropped (${err.message}); the radio may have powered off`);
    }
    throw new Error(failureMessage(err, state));
  }
  return replyOutput(reply, cmd, callerTag(line));
}

function toNodeCommand(cli: CompanionCliCommand, supported: boolean): NodeCommand {
  // `reboot` is CMD_REBOOT, which every firmware has.
  const viaCli = cli.name !== 'reboot';
  const unavailable = cli.serialOnly || (viaCli && !supported);
  return {
    name: cli.name,
    group: cli.group,
    desc: cli.fw === '1.19' ? `${cli.desc} · 1.19` : cli.desc,
    spec: cli.spec,
    args: cli.args,
    presets: cli.presets,
    key: cli.key,
    replyValue: cli.replyValue,
    danger: cli.danger,
    noReply: cli.noReply,
    note: [cli.note, availabilityNote(cli), supported || !viaCli ? null : 'Needs companion firmware 1.18 or later.']
      .filter(Boolean)
      .join(' '),
    // Sunk into the palette's "Unavailable" group.
    ...(unavailable ? { serialOnly: true as const } : {}),
    action: 'Radio CLI',
    needsRadio: true,
    radioCli: true,
    run: async () => {
      throw new Error('radio CLI commands run by line');
    },
    async runLine(port, line) {
      if (cli.serialOnly) throw new ConsoleUsageError(cli.note ?? 'Not available over the app');
      if (cli.name === 'reboot') {
        await port.reboot();
        return { lines: ['Rebooting · the connection drops and comes back when the radio does'] };
      }
      return sendLine(port, line, cli);
    },
  };
}

/** Any line no command matched, sent to the radio as typed. */
export const RAW_RADIO_CLI: NodeCommand = {
  name: '',
  group: 'System',
  desc: 'A line for the radio’s own CLI',
  action: 'Radio CLI',
  needsRadio: true,
  radioCli: true,
  run: async () => {
    throw new Error('radio CLI commands run by line');
  },
  runLine: (port, line) => sendLine(port, line, null),
};

/** The catalog's commands for a radio that does (or doesn't) have the CLI,
 *  minus those an app-side command of the same name already covers. */
export function radioCliCommands(appSide: readonly NodeCommand[], supported: boolean): NodeCommand[] {
  const taken = new Set(appSide.map((c) => c.name));
  return COMPANION_CLI_COMMANDS.filter((c) => !taken.has(c.name)).map((c) => toNodeCommand(c, supported));
}
