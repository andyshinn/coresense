// The connected companion radio's own CLI (CMD_RUN_CLI_COMMAND) — pure data,
// no React, no renderer imports. Mirrors shared/repeater-cli/catalog.ts.
//
// AUTHORITY: firmware source, not docs/companion_cli.md (which lists a
// `set freq` the companion has no handler for):
//   companion-v1.19.0 examples/companion_radio/MyMesh.cpp:2070 `handleCommand`
//     (dispatch order: CommonRadioPrefs, CommonGpsPrefs, board, then its own);
//   src/helpers/CommonRadioPrefs.cpp:47 (radio keys, identical in 1.18);
//   src/helpers/CommonGpsPrefs.cpp:81 (`gps …`, 1.19 only);
//   variants/*Board.cpp `handleCommand` (radio.fem.*, per board);
//   companion-v1.18.0 examples/companion_radio/MyMesh.cpp:2079 (the 1.18 set).
// `fw` is the first companion release with the command: 1.18 introduced the CLI
// (FIRMWARE_VER_CODE 14), 1.19 added keys but still reports 14, so a 1.19 key on
// 1.18 is answered `Unknown command`. `build` names a compile-time condition:
// on a build without it the command is `Unknown command` too.
//
// Not reachable over CMD_RUN_CLI_COMMAND at all: `erase`, `rebuild`, `ls`,
// `cat`, `rm` live only in the USB-serial rescue console
// (MyMesh.cpp `checkCLIRescueCmd`); they are listed `serialOnly` so the console
// can explain that rather than send them.

import type { CliArg, ConsoleCommand } from '../repeater-cli/catalog';

export type CompanionCliGroup = 'Operational' | 'System' | 'BLE' | 'Radio' | 'WiFi' | 'Display' | 'GPS' | 'Rescue';

export type CompanionFw = '1.18' | '1.19';

export interface CompanionCliCommand extends ConsoleCommand {
  group: CompanionCliGroup;
  /** First companion firmware with the command. */
  fw: CompanionFw;
  /** Compile-time condition; without it the radio answers `Unknown command`. */
  build?: string;
  /** The setting takes effect only after a reboot. */
  reboot?: true;
  /** Running the command restarts or powers off the radio (no reply, link drops). */
  rebootsNode?: true;
}

/** `get` replies are prefixed "> " (MyMesh.cpp / CommonRadioPrefs.cpp). */
export const GET_VALUE = /^>\s*([\s\S]+?)\s*$/;

const onOff: CliArg[] = [{ name: 'state', enum: ['on', 'off'] }];

const OPERATIONAL: CompanionCliCommand[] = [
  {
    name: 'reboot',
    group: 'Operational',
    fw: '1.18',
    desc: 'Restart the radio',
    noReply: true,
    rebootsNode: true,
    danger: true,
    note: 'The radio restarts without replying and the app loses the connection until it comes back. Sent as CMD_REBOOT, the same as the Reboot button.',
  },
  {
    name: 'poweroff',
    group: 'Operational',
    fw: '1.18',
    desc: 'Power the radio down',
    noReply: true,
    rebootsNode: true,
    danger: true,
    note: 'The radio goes dark without replying; it needs its power button or a power cycle to come back. `shutdown` is an alias (MyMesh.cpp:2101).',
  },
  {
    name: 'shutdown',
    group: 'Operational',
    fw: '1.18',
    desc: 'Power the radio down (alias of poweroff)',
    noReply: true,
    rebootsNode: true,
    danger: true,
    note: 'Same as poweroff.',
  },
];

const SYSTEM: CompanionCliCommand[] = [
  { name: 'ver', group: 'System', fw: '1.18', desc: 'Firmware version and build date' },
  { name: 'board', group: 'System', fw: '1.18', desc: 'Board manufacturer name' },
  { name: 'get name', group: 'System', fw: '1.18', desc: 'Node name', key: 'name', replyValue: GET_VALUE },
  {
    name: 'set name',
    group: 'System',
    fw: '1.18',
    desc: 'Rename this node',
    key: 'name',
    spec: '<name>',
    args: [{ name: 'name', hint: 'up to 31 bytes' }],
  },
  {
    name: 'get tz.offset',
    group: 'System',
    fw: '1.18',
    desc: 'Timezone offset shown on the radio, hours',
    key: 'tz.offset',
    replyValue: GET_VALUE,
    note: '1.18 prints whole hours (`> 5`); 1.19 prints one decimal, two for odd quarter hours (`> 5.75`).',
  },
  {
    name: 'set tz.offset',
    group: 'System',
    fw: '1.18',
    desc: 'Set the timezone offset, hours east of UTC',
    key: 'tz.offset',
    spec: '<hours>',
    args: [{ name: 'hours', hint: '-12 to +14', range: [-12, 14] }],
    note: 'Fractions (5.5, 5.75) need 1.19. 1.18 keeps whole hours: it truncates 5.5 to 5 and still answers OK.',
  },
  {
    name: 'get adc.multiplier',
    group: 'System',
    fw: '1.19',
    desc: 'Battery reading calibration in use',
    key: 'adc.multiplier',
    replyValue: GET_VALUE,
    note: '"Error: unsupported" on a board without an adjustable ADC.',
  },
  {
    name: 'set adc.multiplier',
    group: 'System',
    fw: '1.19',
    desc: 'Fine-tune the battery reading',
    key: 'adc.multiplier',
    spec: '<value>',
    args: [{ name: 'value', hint: '0–10, 0 = board default', range: [0, 10] }],
  },
  {
    name: 'get buzzer',
    group: 'System',
    fw: '1.19',
    build: 'PIN_BUZZER',
    desc: 'Buzzer on or off',
    key: 'buzzer',
    replyValue: GET_VALUE,
  },
  {
    name: 'set buzzer',
    group: 'System',
    fw: '1.19',
    build: 'PIN_BUZZER',
    desc: 'Turn the buzzer on or off',
    key: 'buzzer',
    args: onOff,
  },
];

const BLE: CompanionCliCommand[] = [
  {
    name: 'set pin',
    group: 'BLE',
    fw: '1.18',
    desc: 'Change the Bluetooth pairing PIN',
    spec: '<pin>',
    args: [{ name: 'pin', hint: '6 digits' }],
    reboot: true,
    danger: true,
    note: 'Takes effect at the next boot; phones and computers paired with the old PIN must pair again.',
  },
  {
    name: 'get ble.name',
    group: 'BLE',
    fw: '1.19',
    desc: 'Bluetooth name',
    key: 'ble.name',
    replyValue: GET_VALUE,
    note: '`MeshCore-<node name>` when none is set.',
  },
  {
    name: 'set ble.name',
    group: 'BLE',
    fw: '1.19',
    desc: 'Set the Bluetooth name; no argument resets it',
    key: 'ble.name',
    spec: '[<name>]',
    args: [{ name: 'name', hint: 'up to 31 bytes, none of [ ] \\ : , ? *' }],
    reboot: true,
    note: 'Applies after a reboot. An RP2040 board advertises at most 29 bytes of it.',
  },
];

function radioPair(
  key: string,
  desc: string,
  setDesc: string,
  args: CliArg[],
  extra: Partial<CompanionCliCommand> = {},
): CompanionCliCommand[] {
  return [
    { name: `get ${key}`, group: 'Radio', fw: '1.18', desc, key, replyValue: GET_VALUE, ...extra },
    { name: `set ${key}`, group: 'Radio', fw: '1.18', desc: setDesc, key, args, ...extra },
  ];
}

const RADIO: CompanionCliCommand[] = [
  {
    name: 'get radio',
    group: 'Radio',
    fw: '1.18',
    desc: 'Radio parameters — freq, bw, sf, cr',
    key: 'radio',
    replyValue: GET_VALUE,
  },
  {
    name: 'set radio',
    group: 'Radio',
    fw: '1.18',
    desc: 'Change radio parameters',
    key: 'radio',
    reboot: true,
    spec: '<freq>,<bw>,<sf>,<cr>',
    args: [
      { name: 'freq', hint: 'MHz, 150–2500' },
      { name: 'bw', hint: 'kHz, 7–500' },
      { name: 'sf', hint: '5–12', range: [5, 12] },
      { name: 'cr', hint: '5–8', range: [5, 8] },
    ],
    note: 'Saved but applied only after a reboot, and the app keeps showing the old values until then. Radio Settings changes them at once.',
  },
  { name: 'get freq', group: 'Radio', fw: '1.18', desc: 'Operating frequency, MHz', key: 'freq', replyValue: GET_VALUE },
  { name: 'get tx', group: 'Radio', fw: '1.18', desc: 'Transmit power, dBm', key: 'tx', replyValue: GET_VALUE },
  {
    name: 'set tx',
    group: 'Radio',
    fw: '1.18',
    desc: 'Change transmit power',
    key: 'tx',
    spec: '<dbm>',
    args: [{ name: 'dbm', hint: 'whole dBm' }],
  },
  ...radioPair('af', 'Airtime factor', 'Change the airtime factor', [{ name: 'value', hint: '0–9', range: [0, 9] }]),
  ...radioPair('dutycycle', 'Duty cycle limit', 'Change the duty cycle limit', [
    { name: 'value', hint: '1–100 %', range: [1, 100] },
  ]),
  ...radioPair('int.thresh', 'Interference threshold', 'Change the interference threshold', [
    { name: 'value', hint: 'threshold' },
  ]),
  ...radioPair('cad', 'Channel activity detection before TX', 'Turn channel activity detection on or off', onOff),
  ...radioPair('radio.rxgain', 'RX boosted gain', 'Turn RX boosted gain on or off', onOff),
  ...radioPair(
    'rxdelay',
    'Receive processing delay',
    'Change the receive processing delay',
    [{ name: 'value', hint: '0–20', range: [0, 20] }],
    { note: 'Experimental.' },
  ),
  ...radioPair('agc.reset.interval', 'AGC reset interval, seconds', 'Change the AGC reset interval', [
    { name: 'seconds', hint: '0–1020, rounded to a multiple of 4' },
  ]),
  ...radioPair(
    'path.hash.mode',
    'Advert path hash size',
    'Change the advert path hash size',
    [
      {
        name: 'value',
        enum: ['0', '1', '2'],
        enumDesc: { '0': '1 byte per hop', '1': '2 bytes per hop', '2': '3 bytes per hop' },
      },
    ],
    { note: 'Radio Settings sets the same value through the app, which then knows it.' },
  ),
  ...radioPair('multi.acks', 'Multi-acks', 'Turn multi-acks on or off', [
    { name: 'state', enum: ['0', '1'], enumDesc: { '0': 'off', '1': 'on' } },
  ]),
  ...radioPair('txdelay', 'Flood retransmit delay factor', 'Change the flood retransmit delay factor', [
    { name: 'value', hint: '0–2', range: [0, 2] },
  ]),
  ...radioPair('direct.txdelay', 'Direct retransmit delay factor', 'Change the direct retransmit delay factor', [
    { name: 'value', hint: '0–2', range: [0, 2] },
  ]),
  ...radioPair('radio.fem.rxgain', 'LoRa front-end RX gain', 'Turn the LoRa front-end RX gain on or off', onOff, {
    build: 'boards with a LoRa FEM (Heltec V4, T096, …)',
  }),
  ...radioPair('radio.fem.txgain', 'LoRa front-end TX gain', 'Turn the LoRa front-end TX gain on or off', onOff, {
    build: 'boards with a controllable PA (Wio Tracker L1 1W)',
  }),
];

const WIFI_BUILD = 'ENABLE_WIFI_INTERFACE';
const WIFI: CompanionCliCommand[] = [
  {
    name: 'get wifi.status',
    group: 'WiFi',
    fw: '1.18',
    build: WIFI_BUILD,
    desc: 'Connected or disconnected',
    replyValue: GET_VALUE,
  },
  { name: 'get wifi.ip', group: 'WiFi', fw: '1.18', build: WIFI_BUILD, desc: 'IP address', replyValue: GET_VALUE },
  {
    name: 'get wifi.ssid',
    group: 'WiFi',
    fw: '1.18',
    build: WIFI_BUILD,
    desc: 'Network name',
    key: 'wifi.ssid',
    replyValue: GET_VALUE,
  },
  {
    name: 'set wifi.ssid',
    group: 'WiFi',
    fw: '1.18',
    build: WIFI_BUILD,
    desc: 'Set the network name',
    key: 'wifi.ssid',
    spec: '<ssid>',
    reboot: true,
  },
  {
    name: 'get wifi.pwd',
    group: 'WiFi',
    fw: '1.18',
    build: WIFI_BUILD,
    desc: 'Network password, in clear text',
    replyValue: GET_VALUE,
    note: 'Shows the stored password in the transcript and history.',
  },
  {
    name: 'set wifi.pwd',
    group: 'WiFi',
    fw: '1.18',
    build: WIFI_BUILD,
    desc: 'Set the network password',
    spec: '<password>',
    reboot: true,
  },
  {
    name: 'set wifi.clear',
    group: 'WiFi',
    fw: '1.18',
    build: WIFI_BUILD,
    desc: 'Forget the network name and password',
    reboot: true,
    danger: true,
    note: 'After a reboot the radio is off WiFi; a WiFi-only radio is then reachable over USB serial only.',
  },
  {
    name: 'get wifi.enabled',
    group: 'WiFi',
    fw: '1.18',
    build: WIFI_BUILD,
    desc: 'WiFi on (1) or off (0)',
    key: 'wifi.enabled',
    replyValue: GET_VALUE,
  },
  {
    name: 'set wifi.enabled',
    group: 'WiFi',
    fw: '1.18',
    build: WIFI_BUILD,
    desc: 'Turn WiFi on or off',
    key: 'wifi.enabled',
    reboot: true,
    args: [{ name: 'state', enum: ['1', '0'], enumDesc: { '1': 'on', '0': 'off' } }],
  },
];

const DISPLAY_BUILD = 'DISPLAY_CLASS';
function uiPair(key: string, desc: string, arg: CliArg): CompanionCliCommand[] {
  return [
    {
      name: `get ui.${key}`,
      group: 'Display',
      fw: '1.19',
      build: DISPLAY_BUILD,
      desc,
      key: `ui.${key}`,
      replyValue: GET_VALUE,
    },
    {
      name: `set ui.${key}`,
      group: 'Display',
      fw: '1.19',
      build: DISPLAY_BUILD,
      desc: `Change: ${desc.toLowerCase()}`,
      key: `ui.${key}`,
      args: [arg],
    },
  ];
}
const bool01: CliArg = { name: 'value', enum: ['1', '0'], enumDesc: { '1': 'on', '0': 'off' } };

const DISPLAY: CompanionCliCommand[] = [
  ...uiPair('show_clock', 'Clock on the home screen', bool01),
  ...uiPair('auto_off_delay', 'Screen auto-off delay, seconds', { name: 'seconds', hint: 'seconds' }),
  ...uiPair('backlight_delay', 'Backlight delay, seconds', { name: 'seconds', hint: '-1 = always on, < -1 = disabled' }),
  ...uiPair('backlight_on_keys', 'Backlight on key press', bool01),
  ...uiPair('backlight_on_msgs', 'Backlight on new message', bool01),
  ...uiPair('auto_off_blank', 'Blank the screen at auto-off', bool01),
  ...uiPair('auto_off_keep_msgs', 'Keep messages on screen at auto-off', bool01),
  ...uiPair('max_partial', 'E-ink partial refreshes between full ones', { name: 'count', hint: 'applies at next wake' }),
  ...uiPair('nd_name', 'Node-discovery name display', { name: 'value', hint: 'number' }),
  ...uiPair('gps_action', 'What the GPS button does', {
    name: 'action',
    enum: ['toggle', 'once'],
    enumDesc: { toggle: 'turn GPS on or off', once: 'take one fix' },
  }),
];

const GPS_NOTE = 'A build without GPS answers "Error, gps provider not found".';
const GPS: CompanionCliCommand[] = [
  { name: 'gps', group: 'GPS', fw: '1.19', desc: 'GPS state, activity, last fix and mode', note: GPS_NOTE },
  { name: 'gps on', group: 'GPS', fw: '1.19', desc: 'Turn GPS on' },
  { name: 'gps off', group: 'GPS', fw: '1.19', desc: 'Turn GPS off' },
  { name: 'gps fix', group: 'GPS', fw: '1.19', desc: 'Last fix: position, satellites, age', note: GPS_NOTE },
  {
    name: 'gps once',
    group: 'GPS',
    fw: '1.19',
    desc: 'Take one fix now; -s also sets the clock',
    args: [{ name: 'flag', enum: ['-s'], enumDesc: { '-s': 'sync the clock from the fix' } }],
  },
  {
    name: 'gps period',
    group: 'GPS',
    fw: '1.19',
    desc: 'Acquisition period in seconds; 0 = continuous',
    key: 'gps.period',
    args: [{ name: 'seconds', hint: '0 = continuous; setting it turns GPS on' }],
  },
  {
    name: 'gps firstfix',
    group: 'GPS',
    fw: '1.19',
    desc: 'First-fix timeout in seconds; 0 = no limit',
    args: [{ name: 'seconds', hint: '0–86400' }],
  },
  { name: 'gps sync', group: 'GPS', fw: '1.19', desc: 'Set the clock from the next GPS time' },
  { name: 'gps fix_stats', group: 'GPS', fw: '1.19', desc: 'Time-to-first-fix statistics' },
  { name: 'gps diag', group: 'GPS', fw: '1.19', desc: 'Driver diagnostics' },
  {
    name: 'gps guard',
    group: 'GPS',
    fw: '1.19',
    desc: 'GPS time guard state',
    note: '"Error, gps guard not supported" on most builds.',
  },
  { name: 'gps fence', group: 'GPS', fw: '1.19', desc: 'GPS time guard fence', args: [{ name: 'value', hint: 'fence' }] },
  { name: 'gps ref', group: 'GPS', fw: '1.19', desc: 'GPS time guard reference' },
];

const RESCUE_NOTE =
  "USB-serial rescue console only (MyMesh.cpp checkCLIRescueCmd); the radio's CLI over the app doesn't have it.";
const RESCUE: CompanionCliCommand[] = [
  {
    name: 'erase',
    group: 'Rescue',
    fw: '1.18',
    desc: 'Format the radio filesystem — contacts, channels, settings and identity',
    serialOnly: true,
    danger: true,
    note: RESCUE_NOTE,
  },
  {
    name: 'rebuild',
    group: 'Rescue',
    fw: '1.18',
    desc: 'Format the filesystem, keeping identity and settings',
    serialOnly: true,
    danger: true,
    note: RESCUE_NOTE,
  },
  { name: 'ls', group: 'Rescue', fw: '1.18', desc: 'List files', serialOnly: true, note: RESCUE_NOTE },
  { name: 'cat', group: 'Rescue', fw: '1.18', desc: 'Print a file', serialOnly: true, note: RESCUE_NOTE },
  { name: 'rm', group: 'Rescue', fw: '1.18', desc: 'Delete a file', serialOnly: true, danger: true, note: RESCUE_NOTE },
];

/** Every companion CLI command, in help order. */
export const COMPANION_CLI_COMMANDS: readonly CompanionCliCommand[] = [
  ...OPERATIONAL,
  ...SYSTEM,
  ...BLE,
  ...RADIO,
  ...WIFI,
  ...DISPLAY,
  ...GPS,
  ...RESCUE,
];

/** "needs firmware 1.19", "needs a buzzer (PIN_BUZZER)": why the radio may answer
 *  `Unknown command` to a catalogued command. Null for a 1.18 command with no
 *  build condition. */
export function availabilityNote(cmd: CompanionCliCommand): string | null {
  const parts: string[] = [];
  if (cmd.fw === '1.19') parts.push('needs companion firmware 1.19');
  if (cmd.build) parts.push(`only on builds with ${cmd.build}`);
  return parts.length ? parts.join('; ') : null;
}
