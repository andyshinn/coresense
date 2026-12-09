// MeshCore repeater CLI catalog — pure data + types, no React, no renderer
// imports. Mirrors src/shared/macros/manifest.ts.
//
// Each entry carries the metadata that matters over LoRa: group, description,
// argument shapes, enums with per-value descriptions, presets, get/set pairing
// (`key`), firmware floor (annotation only), and the serial-only / no-reply /
// reboot-required / destructive flags that decide whether a user waits 30
// seconds for silence.
//
// AUTHORITY: docs/firmware/CommonCLI.cpp (shared dispatcher),
// docs/firmware/CommonRadioPrefs.cpp (radio keys, split out in 1.18) and
// docs/firmware/MyMeshRepeater.cpp (three repeater-local handlers), with
// MyMeshRoomServer.cpp and SensorMesh.cpp for the room-/sensor-only commands
// (`kinds`), and CommonGpsPrefs.cpp for the GPS family. All at v1.19.0. The mockup
// at .design-ref/cli-autocomplete/cli-data.js is the port source, distilled
// from docs and wrong in places; every entry is reconciled against firmware.
// Dropped from the mockup: `admin` (firmware gates ALL mesh CLI on admin — a
// tab condition, §0), `rx` (replies are always one packet), `alias` (unused).

export type CliGroup =
  | 'Operational'
  | 'Posts'
  | 'Neighbors'
  | 'Statistics'
  | 'Logging'
  | 'Info'
  | 'Radio'
  | 'System'
  | 'Routing'
  | 'ACL'
  | 'Region'
  | 'GPS'
  | 'Power'
  | 'Sensor'
  | 'Bridge';

/** The remote node firmwares that share this CLI: simple_repeater,
 *  simple_room_server and simple_sensor. Mirrors ContactKind minus 'chat'. */
export type CliNodeKind = 'repeater' | 'room' | 'sensor';

export interface CliArg {
  name: string;
  hint?: string; // '5–12', 'MHz', 'companion public key'
  enum?: string[];
  enumDesc?: Record<string, string>;
  range?: [number, number]; // rendered in the detail pane; NOT validated
}

export interface CliPreset {
  value: string;
  label: string;
  note?: string;
}

/**
 * What the console UI reads from a command, whatever catalog it comes from:
 * this repeater CLI, or My Node's app-side console. The parser, suggestions,
 * prompt reducer, palette and transcript take a list of these, so a catalog
 * only has to supply this much; anything else it needs (round-trip timing,
 * reboot flags) reaches the UI through the caller's own props.
 */
export interface ConsoleCommand {
  name: string; // 'set radio' — longest match wins over 'set'
  group: string;
  desc: string;
  spec?: string; // '<freq>,<bw>,<sf>,<cr>' — ghost + detail hint
  args?: CliArg[];
  presets?: CliPreset[];
  key?: string; // pairs get/set, drives "on node now"
  replyValue?: RegExp; // extracts the bare value from a get reply (§2.3)
  /** Maps an extracted value to what the matching `set` takes, when the getter
   *  reports it differently (`get bridge.source` says `logRx`, the setter wants
   *  `rx`). An extracted value missing from the map is dropped, not prefilled. */
  replyValueMap?: Readonly<Record<string, string>>;
  /** Other spellings the target accepts for this same command (`shutdown` for
   *  `poweroff`). The parser resolves them to this entry, so its flags (danger,
   *  noReply) still apply; the palette keeps one row per command. */
  aliases?: readonly string[];
  serialOnly?: true; // sunk to the bottom of the palette
  noReply?: true;
  danger?: true; // asks for confirmation before it runs
  note?: string;
}

export interface CliCommand extends ConsoleCommand {
  group: CliGroup;
  def?: string;
  reboot?: true; // the setting only takes effect after a reboot
  rebootsNode?: true; // running the command itself restarts the node
  /** First firmware version with this command (or with the behaviour its
   *  note describes). Shown as a `v1.19+` chip, and named in the transcript when
   *  an older node answers `Unknown command` (see unknownCommandReply). It never
   *  hides the command: a remote node's version can't be read from the login. */
  fw?: string;
  deprecated?: string;
  experimental?: true;
  /** Node firmwares that answer this command; every kind when absent. The CLI
   *  tab offers a command only on the kinds listed (commandsForKind). */
  kinds?: readonly CliNodeKind[];
  /** Hardware the command also needs. A build without it answers "unknown
   *  config" even on new firmware, so the transcript names both. */
  hardware?: string;
  /** A reply that means an older firmware ran a different command — its
   *  prefix matching reached another handler — and what that did. */
  olderFirmwareReply?: { match: RegExp; note: string };
}

/** Firmware `get` replies are uniformly prefixed with "> " (CommonCLI.cpp
 *  handleGetCmd). Capture group 1 is the bare value. */
export const GET_VALUE = /^>\s*([\s\S]+?)\s*$/;

/** Shared on/off argument. The mockup put the get/set `key` on the arg; our
 *  CliArg has no key field — the command carries `key`, the arg carries enum. */
export const onOff: CliArg[] = [{ name: 'state', enum: ['on', 'off'] }];

export const CLI_GROUP_ORDER: readonly CliGroup[] = [
  'Operational',
  'Posts',
  'Neighbors',
  'Statistics',
  'Logging',
  'Info',
  'Radio',
  'System',
  'Routing',
  'ACL',
  'Region',
  'GPS',
  'Power',
  'Sensor',
  'Bridge',
];

const OPERATIONAL: CliCommand[] = [
  { name: 'reboot', group: 'Operational', desc: 'Restart the node', noReply: true, rebootsNode: true },
  {
    name: 'poweroff',
    group: 'Operational',
    desc: 'Power the node down',
    noReply: true,
    danger: true,
    aliases: ['shutdown'],
    note: 'The node goes dark and cannot be woken over the air — someone must power-cycle it in person. `shutdown` is a firmware alias (CommonCLI.cpp:194) and gets the same confirmation.',
  },
  {
    name: 'clkreboot',
    group: 'Operational',
    desc: 'Reset the clock and reboot',
    noReply: true,
    rebootsNode: true,
  },
  { name: 'clock', group: 'Operational', desc: 'Display current time in UTC' },
  { name: 'clock sync', group: 'Operational', desc: 'Sync the clock with this device' },
  {
    name: 'time',
    group: 'Operational',
    desc: 'Set the time to a specific timestamp',
    spec: '<epoch_seconds>',
    args: [{ name: 'epoch_seconds', hint: 'Unix epoch time' }],
  },
  { name: 'advert', group: 'Operational', desc: 'Send a flood advert' },
  { name: 'advert.zerohop', group: 'Operational', desc: 'Send a zero-hop advert' },
  { name: 'start ota', group: 'Operational', desc: 'Begin an over-the-air firmware update' },
  {
    name: 'erase',
    group: 'Operational',
    desc: 'Factory reset — wipes all settings and keys',
    serialOnly: true,
    danger: true,
    note: 'Wipes settings, ACL and node identity. Serial console only — guarded by sender_timestamp == 0 (CommonCLI.cpp:288); over the air it returns "Unknown command".',
  },
];

const NEIGHBORS: CliCommand[] = [
  {
    name: 'neighbors',
    group: 'Neighbors',
    desc: 'List nearby neighbors',
    kinds: ['repeater'],
    note: 'Limited to the 8 most recent adverts; each line is {pubkey-prefix}:{timestamp}:{snr*4}. The reply is one ≤160-byte packet and overflows/truncates (§0).',
  },
  {
    name: 'neighbor.remove',
    group: 'Neighbors',
    desc: 'Remove a neighbor from the list',
    kinds: ['repeater'],
    danger: true,
    spec: '<pubkey_prefix>',
    args: [{ name: 'pubkey_prefix', hint: 'short prefix or full key' }],
    note: 'A single space as the prefix removes every neighbor. Repeater only (MyMeshRepeater.cpp:1272): room servers and sensors reply "OK" and remove nothing.',
  },
  {
    name: 'discover.neighbors',
    group: 'Neighbors',
    desc: 'Probe for zero-hop neighbors',
    kinds: ['repeater'],
    note: 'Repeater only — handled in MyMeshRepeater.cpp:1411; room servers and sensors answer "Unknown command".',
  },
];

const STATISTICS: CliCommand[] = [
  {
    name: 'clear stats',
    group: 'Statistics',
    desc: 'Reset all counters',
    note: 'Also clears the status reply’s Error events flags, which otherwise stay set until a reboot.',
  },
  {
    name: 'stats-core',
    group: 'Statistics',
    desc: 'Battery, uptime, queue length, debug flags',
    serialOnly: true,
    note: 'Serial only — guarded by sender_timestamp == 0 (CommonCLI.cpp:442).',
  },
  {
    name: 'stats-radio',
    group: 'Statistics',
    desc: 'Noise floor, last RSSI/SNR, airtime, rx errors',
    serialOnly: true,
    note: 'Serial only — guarded by sender_timestamp == 0 (CommonCLI.cpp:440).',
  },
  {
    name: 'stats-packets',
    group: 'Statistics',
    desc: 'Packet counters — received and sent',
    serialOnly: true,
    note: 'Serial only — guarded by sender_timestamp == 0 (CommonCLI.cpp:438).',
  },
];

const LOGGING: CliCommand[] = [
  { name: 'log start', group: 'Logging', desc: 'Begin capturing the rx log to node storage' },
  { name: 'log stop', group: 'Logging', desc: 'Stop capturing the rx log' },
  {
    name: 'log erase',
    group: 'Logging',
    desc: 'Erase the captured log',
    danger: true,
    note: 'Deletes the captured rx log from node storage. Download it first if you still need it.',
  },
  {
    name: 'log',
    group: 'Logging',
    desc: 'Print the captured log to serial',
    serialOnly: true,
    note: 'Serial only — guarded by sender_timestamp == 0 (CommonCLI.cpp:435).',
  },
];

const INFO: CliCommand[] = [
  { name: 'ver', group: 'Info', desc: 'Firmware version' },
  { name: 'board', group: 'Info', desc: 'Hardware name' },
  { name: 'get role', group: 'Info', desc: 'Configured role', key: 'role', replyValue: GET_VALUE },
  { name: 'get public.key', group: 'Info', desc: "This node's public key", key: 'public.key', replyValue: GET_VALUE },
  {
    name: 'get bootloader.ver',
    group: 'Info',
    desc: 'Bootloader version',
    key: 'bootloader.ver',
    replyValue: GET_VALUE,
    note: 'nRF52 boards only; others reply "Error: unsupported".',
  },
];

const POSTS: CliCommand[] = [
  {
    name: 'room.post',
    group: 'Posts',
    desc: 'Post a message as the room server',
    spec: '<message>',
    args: [{ name: 'message', hint: 'post text' }],
    kinds: ['room'],
    fw: '1.17',
    note: 'Stored and pushed to logged-in members like any post, authored by the room server itself (MyMeshRoomServer.cpp:988), so it arrives from the room’s own key. An empty message replies "ERR empty message"; before 1.17 the room answers "Unknown command".',
  },
];

const RADIO: CliCommand[] = [
  { name: 'get radio', group: 'Radio', desc: 'Radio parameters — freq, bw, sf, cr', key: 'radio', replyValue: GET_VALUE },
  {
    name: 'set radio',
    group: 'Radio',
    desc: 'Change radio parameters',
    reboot: true,
    key: 'radio',
    spec: '<freq>,<bw>,<sf>,<cr>',
    def: '869.525,250,11,5',
    args: [
      { name: 'freq', hint: 'MHz' },
      { name: 'bw', hint: 'kHz' },
      { name: 'sf', hint: '5–12', range: [5, 12] },
      { name: 'cr', hint: '5–8', range: [5, 8] },
    ],
    presets: [
      { value: '869.525,250,11,5', label: 'EU 868 default', note: 'firmware default' },
      { value: '910.525,250,11,5', label: 'US 915', note: 'US/ANZ common' },
      { value: '869.525,250,10,5', label: 'Faster SF10', note: '≈2× throughput, less range' },
    ],
  },
  { name: 'get tx', group: 'Radio', desc: 'Transmit power', key: 'tx', replyValue: GET_VALUE },
  {
    name: 'set tx',
    group: 'Radio',
    desc: 'Change transmit power',
    key: 'tx',
    spec: '<dbm>',
    args: [{ name: 'dbm', hint: '1–22', range: [1, 22] }],
    note: 'Controls the LoRa chip only; boards with a PA output more. Firmware clamps to -9..30 dBm. Too high may be unlawful in your region.',
    presets: [
      { value: '22', label: '22 dBm', note: 'max' },
      { value: '17', label: '17 dBm' },
      { value: '14', label: '14 dBm', note: 'EU limit w/ antenna gain' },
    ],
  },
  {
    name: 'tempradio',
    group: 'Radio',
    desc: 'Change radio parameters temporarily',
    spec: '<freq>,<bw>,<sf>,<cr>,<timeout_mins>',
    note: 'Not saved — clears on reboot. Your escape hatch if a `set radio` locks you out.',
    presets: [{ value: '869.525,250,10,5,10', label: 'SF10 for 10 min' }],
  },
  { name: 'get freq', group: 'Radio', desc: 'Operating frequency', key: 'freq', replyValue: GET_VALUE },
  {
    name: 'set freq',
    group: 'Radio',
    desc: 'Change the operating frequency',
    serialOnly: true,
    reboot: true,
    key: 'freq',
    spec: '<frequency>',
    note: 'Serial only — guarded by sender_timestamp == 0 (CommonCLI.cpp:604).',
  },
  {
    name: 'get radio.rxgain',
    group: 'Radio',
    desc: 'Rx boosted gain mode',
    key: 'radio.rxgain',
    replyValue: GET_VALUE,
    fw: '1.14.1',
  },
  {
    name: 'set radio.rxgain',
    group: 'Radio',
    desc: 'Toggle rx boosted gain',
    key: 'radio.rxgain',
    fw: '1.14.1',
    args: onOff,
    note: 'The radio chip’s own boosted-gain mode — not `radio.fem.rxgain`. Since 1.17 it answers on every board and reports the saved setting, not the hardware: a board without boosted gain says `on` while ignoring it, and a refused set ("Error: unsupported") still saves the value.',
  },
  {
    name: 'get radio.fem.rxgain',
    group: 'Radio',
    desc: 'External FEM receive LNA',
    key: 'radio.fem.rxgain',
    replyValue: GET_VALUE,
    fw: '1.17',
    hardware: 'a board with a front-end LNA',
    note: 'Reads the board, not the saved setting. Only boards with a controllable front-end LNA (Heltec V4/V4.3, T096, Tracker V2 and others) answer; the rest reply "Error: unsupported". On 1.17 the setting is lost on reboot (fixed in 1.18).',
  },
  {
    name: 'set radio.fem.rxgain',
    group: 'Radio',
    desc: 'Toggle the external FEM receive LNA',
    key: 'radio.fem.rxgain',
    fw: '1.17',
    hardware: 'a board with a front-end LNA',
    args: onOff,
    note: 'A different piece of hardware from `radio.rxgain`. Replies "OK - LoRa FEM RX gain on|off". Handled by the board since 1.18, so the command only exists on boards that have the LNA.',
  },
  {
    name: 'get radio.fem.txgain',
    group: 'Radio',
    desc: 'External FEM transmit gain',
    key: 'radio.fem.txgain',
    replyValue: GET_VALUE,
    fw: '1.17.1',
    hardware: 'a board with a front-end PA',
    note: 'Station G3 and Wio Tracker L1 1W. Reports the configured state; the G3 applies it at the next transmit.',
  },
  {
    name: 'set radio.fem.txgain',
    group: 'Radio',
    desc: 'Toggle the external FEM transmit gain',
    key: 'radio.fem.txgain',
    fw: '1.17.1',
    hardware: 'a board with a front-end PA',
    args: onOff,
    note: 'Raises total output above `tx` — mind local RF limits. On Station G3 remove the PA PL1 jumper first. Other boards reply "Unknown command" or "Error: unsupported".',
  },
  {
    name: 'get cad',
    group: 'Radio',
    desc: 'Channel Activity Detection before TX',
    key: 'cad',
    replyValue: GET_VALUE,
    fw: '1.17',
  },
  {
    name: 'set cad',
    group: 'Radio',
    desc: 'Toggle Channel Activity Detection before TX',
    key: 'cad',
    fw: '1.17',
    args: onOff,
    note: 'Hardware CAD scan before each send, deferring while the channel is busy; independent of `int.thresh`. Only a value starting `on` (lower case) enables it — `set cad ON` turns it off. Replies bare `OK`.',
  },
  {
    name: 'get extra.sf',
    group: 'Radio',
    desc: 'Extra spreading factors (LR2021 side detectors)',
    key: 'extra.sf',
    // The one get without a `> ` prefix: a bare CSV, or the sentence
    // "No extra SF configured" (CommonCLI.cpp:837), which must not prefill.
    replyValue: /^\s*(\d{1,2}(?:,\d{1,2}){0,2})\s*$/,
    fw: '1.17',
    note: 'Replies `11,12` or "No extra SF configured". Answers on every board, so the sentence doesn’t prove the hardware has side detectors.',
  },
  {
    name: 'set extra.sf',
    group: 'Radio',
    desc: 'Listen on extra spreading factors',
    key: 'extra.sf',
    spec: '<sf>[,<sf>[,<sf>]]',
    args: [{ name: 'sfs', hint: 'comma-separated, e.g. 11,12' }],
    fw: '1.17',
    hardware: 'an LR2021 radio',
    note: 'LR2021 boards only (Meshnology W12, Seeed MeshTracker X1); elsewhere "unknown config". Up to 3, each above the primary SF and at most primary+4; one only when the primary SF is 10 or more. Comma-separated — `11 12` sets just SF11. Not saved: lost on reboot (through 1.19), and `0` is rejected, so a reboot is the only way to clear it.',
  },
  { name: 'get int.thresh', group: 'Radio', desc: 'Interference threshold', key: 'int.thresh', replyValue: GET_VALUE },
  {
    name: 'set int.thresh',
    group: 'Radio',
    desc: 'Change the interference threshold',
    key: 'int.thresh',
    spec: '<value>',
    args: [{ name: 'value', hint: 'threshold' }],
    note: 'Added in reconciliation — present in CommonRadioPrefs.cpp (set :122 / get :118), absent from the mockup. Independent of `cad`.',
  },
  {
    name: 'get agc.reset.interval',
    group: 'Radio',
    desc: 'AGC reset interval',
    key: 'agc.reset.interval',
    replyValue: GET_VALUE,
  },
  {
    name: 'set agc.reset.interval',
    group: 'Radio',
    desc: 'Change the AGC reset interval',
    key: 'agc.reset.interval',
    spec: '<seconds>',
    args: [{ name: 'seconds', hint: '0–1020, multiple of 4', range: [0, 1020] }],
    note: 'Stored in 4-second steps; the reply echoes the rounded value (CommonRadioPrefs.cpp:183). Since 1.18 values above 1020 are clamped to 1020 instead of wrapping.',
  },
];

const SYSTEM: CliCommand[] = [
  { name: 'get name', group: 'System', desc: 'Node name', key: 'name', replyValue: GET_VALUE },
  {
    name: 'set name',
    group: 'System',
    desc: 'Rename this node',
    key: 'name',
    spec: '<name>',
    note: 'Adverts carry 23 bytes of the name when they include a location, 31 otherwise; since 1.17 a longer name is cut at a whole UTF-8 character. The node still stores up to 31 bytes, so `get name` can show more than peers see. `[ ] \\ : , ? *` are refused ("Error, bad chars").',
  },
  { name: 'get lat', group: 'System', desc: 'Latitude', key: 'lat', replyValue: GET_VALUE },
  { name: 'set lat', group: 'System', desc: 'Set latitude', key: 'lat', spec: '<degrees>' },
  { name: 'get lon', group: 'System', desc: 'Longitude', key: 'lon', replyValue: GET_VALUE },
  { name: 'set lon', group: 'System', desc: 'Set longitude', key: 'lon', spec: '<degrees>' },
  {
    name: 'get prv.key',
    group: 'System',
    desc: 'Private key',
    serialOnly: true,
    danger: true,
    note: 'Serial only — guarded by sender_timestamp == 0 (CommonCLI.cpp:724).',
  },
  {
    name: 'set prv.key',
    group: 'System',
    desc: "Replace this node's identity",
    danger: true,
    reboot: true,
    spec: '<private_key>',
    note: 'Replacing the identity orphans every contact that knows this repeater.',
  },
  {
    name: 'password',
    group: 'System',
    desc: 'Change the admin password',
    danger: true,
    spec: '<new_password>',
    note: 'Up to 15 characters. The reply echoes the new password. Any node using it is added to the admin ACL. Since 1.19 it must differ from the guest and read-only passwords ("Error, must differ…").',
  },
  { name: 'get guest.password', group: 'System', desc: 'Guest password', key: 'guest.password', replyValue: GET_VALUE },
  {
    name: 'set guest.password',
    group: 'System',
    desc: 'Change the guest password',
    key: 'guest.password',
    spec: '<password>',
    note: 'Up to 15 characters. Since 1.19 it must differ from the admin and read-only passwords. On a sensor a blank guest password disables guest logins; a room server uses it as the room password (read-write).',
  },
  {
    name: 'get ro.password',
    group: 'System',
    desc: 'Read-only password',
    key: 'ro.password',
    replyValue: GET_VALUE,
    kinds: ['repeater', 'sensor'],
    fw: '1.19',
  },
  {
    name: 'set ro.password',
    group: 'System',
    desc: 'Set or clear the read-only password',
    key: 'ro.password',
    spec: '[password]',
    kinds: ['repeater', 'sensor'],
    fw: '1.19',
    note: 'A login with it gets the read-only role: full telemetry and telemetry subscriptions, no CLI or ACL. Not saved to the ACL, so changing it revokes access at the next reboot. A sensor withholds location from these logins. No value clears it, which disables read-only logins. Must differ from the admin and guest passwords. Room servers ignore it.',
  },
  { name: 'get owner.info', group: 'System', desc: 'Owner info text', key: 'owner.info', replyValue: GET_VALUE, fw: '1.12' },
  {
    name: 'set owner.info',
    group: 'System',
    desc: 'Set owner info text',
    key: 'owner.info',
    spec: '<text>',
    fw: '1.12',
    note: '`|` characters become newlines.',
  },
  {
    name: 'get adc.multiplier',
    group: 'System',
    desc: 'Battery reading calibration',
    key: 'adc.multiplier',
    replyValue: GET_VALUE,
  },
  {
    name: 'set adc.multiplier',
    group: 'System',
    desc: 'Fine-tune the battery reading',
    key: 'adc.multiplier',
    spec: '<value>',
    args: [{ name: 'value', hint: '0.0–10.0', range: [0, 10] }],
  },
  {
    name: 'powersaving',
    group: 'System',
    desc: 'Power saving flag',
    key: 'powersaving',
    args: onOff,
    note: 'Sleeps between transmissions. Repeater only.',
  },
];

const ROUTING: CliCommand[] = [
  { name: 'get repeat', group: 'Routing', desc: 'Repeat flag', key: 'repeat', replyValue: GET_VALUE },
  {
    name: 'set repeat',
    group: 'Routing',
    desc: 'Enable or disable repeating',
    key: 'repeat',
    args: onOff,
    note: 'Turning this off silently removes the node from the mesh. A 1.18+ room server refuses `set repeat on` ("ERR - repeat now deprecated").',
  },
  {
    name: 'get path.hash.mode',
    group: 'Routing',
    desc: 'Advert path hash size',
    key: 'path.hash.mode',
    replyValue: GET_VALUE,
    fw: '1.14',
  },
  {
    name: 'set path.hash.mode',
    group: 'Routing',
    desc: 'Change advert path hash size',
    key: 'path.hash.mode',
    fw: '1.14',
    args: [
      {
        name: 'value',
        enum: ['0', '1', '2'],
        enumDesc: {
          '0': '1 byte · 256 ids · 64 max flood',
          '1': '2 bytes · 65,536 ids · 32 max flood',
          '2': '3 bytes · 16.7M ids · 21 max flood',
        },
      },
    ],
    note: 'Firmware ≤1.13 drops multibyte path hashes — raising this can limit flood propagation until your mesh has upgraded.',
  },
  {
    name: 'get loop.detect',
    group: 'Routing',
    desc: 'Loop detection mode',
    key: 'loop.detect',
    replyValue: GET_VALUE,
    fw: '1.14',
  },
  {
    name: 'set loop.detect',
    group: 'Routing',
    desc: 'Change loop detection',
    key: 'loop.detect',
    fw: '1.14',
    args: [
      {
        name: 'state',
        enum: ['off', 'minimal', 'moderate', 'strict'],
        enumDesc: {
          off: 'no loop detection',
          minimal: 'drop at 4+ occurrences (1-byte)',
          moderate: 'drop at 2+ occurrences (1-byte)',
          strict: 'drop at 1+ occurrence (1-byte)',
        },
      },
    ],
  },
  { name: 'get txdelay', group: 'Routing', desc: 'Flood retransmit delay factor', key: 'txdelay', replyValue: GET_VALUE },
  {
    name: 'set txdelay',
    group: 'Routing',
    desc: 'Change the flood retransmit delay factor',
    key: 'txdelay',
    args: [{ name: 'value', hint: '0–2', range: [0, 2] }],
    note: 'Scales the random back-off before retransmitting a flood packet. Higher = fewer collisions, more latency. 0 disables it.',
  },
  {
    name: 'get direct.txdelay',
    group: 'Routing',
    desc: 'Direct retransmit delay factor',
    key: 'direct.txdelay',
    replyValue: GET_VALUE,
  },
  {
    name: 'set direct.txdelay',
    group: 'Routing',
    desc: 'Change the direct retransmit delay factor',
    key: 'direct.txdelay',
    args: [{ name: 'value', hint: '0–2', range: [0, 2] }],
  },
  {
    name: 'get rxdelay',
    group: 'Routing',
    desc: 'Receive processing delay',
    key: 'rxdelay',
    replyValue: GET_VALUE,
    experimental: true,
  },
  {
    name: 'set rxdelay',
    group: 'Routing',
    desc: 'Change the receive processing delay',
    key: 'rxdelay',
    experimental: true,
    args: [{ name: 'value', hint: '0–20', range: [0, 20] }],
    note: 'Holds weak-signal copies in a queue so strong-signal paths forward first.',
  },
  { name: 'get dutycycle', group: 'Routing', desc: 'Duty cycle limit', key: 'dutycycle', replyValue: GET_VALUE, fw: '1.15' },
  {
    name: 'set dutycycle',
    group: 'Routing',
    desc: 'Change the duty cycle limit',
    key: 'dutycycle',
    fw: '1.15',
    args: [{ name: 'value', hint: '1–100 %', range: [1, 100] }],
    presets: [
      { value: '100', label: 'Unlimited' },
      { value: '50', label: '50%', note: 'default' },
      { value: '10', label: '10%', note: 'EU 868' },
      { value: '1', label: '1%', note: 'strictest EU' },
    ],
  },
  { name: 'get af', group: 'Routing', desc: 'Airtime factor', key: 'af', replyValue: GET_VALUE, deprecated: '1.15' },
  {
    name: 'set af',
    group: 'Routing',
    desc: 'Change the airtime factor',
    key: 'af',
    deprecated: '1.15',
    args: [{ name: 'value', hint: '0–9', range: [0, 9] }],
    note: 'Superseded by `set dutycycle`. Since 1.18 values outside 0–9 are refused ("ERROR: af must be 0-9").',
  },
  { name: 'get multi.acks', group: 'Routing', desc: 'Multi-acks support', key: 'multi.acks', replyValue: GET_VALUE },
  {
    name: 'set multi.acks',
    group: 'Routing',
    desc: 'Enable or disable multi-acks',
    key: 'multi.acks',
    args: [{ name: 'state', enum: ['0', '1'], enumDesc: { '0': 'disabled', '1': 'enabled' } }],
  },
  {
    name: 'get flood.advert.interval',
    group: 'Routing',
    desc: 'Flood advert interval',
    key: 'flood.advert.interval',
    replyValue: GET_VALUE,
  },
  {
    name: 'set flood.advert.interval',
    group: 'Routing',
    desc: 'Change the flood advert interval',
    key: 'flood.advert.interval',
    args: [{ name: 'hours', hint: '3–168', range: [3, 168] }],
  },
  {
    name: 'get advert.interval',
    group: 'Routing',
    desc: 'Zero-hop advert interval',
    key: 'advert.interval',
    replyValue: GET_VALUE,
  },
  {
    name: 'set advert.interval',
    group: 'Routing',
    desc: 'Change the zero-hop advert interval',
    key: 'advert.interval',
    args: [{ name: 'minutes', hint: '60–240', range: [0, 240] }],
  },
  { name: 'get flood.max', group: 'Routing', desc: 'Max hops for a flood message', key: 'flood.max', replyValue: GET_VALUE },
  {
    name: 'set flood.max',
    group: 'Routing',
    desc: 'Limit hops for a flood message',
    key: 'flood.max',
    args: [{ name: 'value', hint: '0–64', range: [0, 64] }],
  },
  {
    name: 'get flood.max.advert',
    group: 'Routing',
    desc: 'Max hops for an advert flood',
    key: 'flood.max.advert',
    replyValue: GET_VALUE,
  },
  {
    name: 'set flood.max.advert',
    group: 'Routing',
    desc: 'Limit hops for an advert flood',
    key: 'flood.max.advert',
    args: [{ name: 'value', hint: '0–64', range: [0, 64] }],
  },
  {
    name: 'get flood.max.unscoped',
    group: 'Routing',
    desc: 'Max hops for an unscoped flood',
    key: 'flood.max.unscoped',
    replyValue: GET_VALUE,
  },
  {
    name: 'set flood.max.unscoped',
    group: 'Routing',
    desc: 'Limit hops for an unscoped flood',
    key: 'flood.max.unscoped',
    args: [{ name: 'value', hint: '0–64', range: [0, 64] }],
    note: 'Added in reconciliation — present in CommonCLI.cpp (set :547 / get :739), absent from the mockup.',
  },
];

const ACL: CliCommand[] = [
  {
    name: 'get acl',
    group: 'ACL',
    desc: 'View the current ACL',
    serialOnly: true,
    note: 'The ACL dump is serial only — guarded by sender_timestamp == 0 (MyMeshRepeater.cpp:1400). Over the air it falls through to CommonCLI.cpp and returns "??: acl".',
  },
  {
    name: 'setperm',
    group: 'ACL',
    desc: "Add, update or remove a companion's permissions",
    spec: '<pubkey> <permissions>',
    args: [
      { name: 'pubkey', hint: 'companion public key' },
      {
        name: 'permissions',
        enum: ['0', '1', '2', '3'],
        enumDesc: { '0': 'Guest', '1': 'Read-only', '2': 'Read-write', '3': 'Admin' },
      },
    ],
    note: 'Omit permissions to remove the entry entirely.',
  },
  {
    name: 'get allow.read.only',
    group: 'ACL',
    desc: 'Room server read-only flag',
    key: 'allow.read.only',
    replyValue: GET_VALUE,
    kinds: ['room'],
  },
  {
    name: 'set allow.read.only',
    group: 'ACL',
    desc: 'Change the read-only flag',
    key: 'allow.read.only',
    args: onOff,
    kinds: ['room'],
    note: 'When on, a login with a wrong room password still gets in as a guest that can read posts but not write them.',
  },
];

const REGION: CliCommand[] = [
  { name: 'region', group: 'Region', desc: 'Dump all regions and flood permissions', fw: '1.10' },
  { name: 'region save', group: 'Region', desc: 'Persist region changes made since reboot', fw: '1.10' },
  {
    name: 'region load',
    group: 'Region',
    desc: 'Begin a region-load session',
    noReply: true,
    fw: '1.10',
    note: 'Writes no reply (CommonCLI.cpp:924); pairs with an un-vendored bulk push.',
  },
  {
    name: 'region allowf',
    group: 'Region',
    desc: 'Allow flooding for a region',
    fw: '1.10',
    spec: '<name>',
    args: [{ name: 'name', hint: 'region name or *' }],
  },
  {
    name: 'region denyf',
    group: 'Region',
    desc: 'Block flooding for a region',
    fw: '1.10',
    spec: '<name>',
    args: [{ name: 'name', hint: 'region name or *' }],
  },
  { name: 'region put', group: 'Region', desc: 'Create a new region', fw: '1.10', spec: '<name> [parent_name]' },
  {
    name: 'region remove',
    group: 'Region',
    desc: 'Remove a region',
    fw: '1.10',
    danger: true,
    spec: '<name>',
    note: 'All child regions must be removed first.',
  },
  {
    name: 'region get',
    group: 'Region',
    desc: 'Inspect one region',
    fw: '1.10',
    spec: '<name>',
    args: [{ name: 'name', hint: 'region name' }],
    note: 'Added in reconciliation — CommonCLI.cpp:947.',
  },
  {
    name: 'region home',
    group: 'Region',
    desc: 'Show or set the home region',
    fw: '1.10',
    spec: '[name]',
    note: 'Added in reconciliation — bare `region home` shows it, a name sets it (CommonCLI.cpp:959/967).',
  },
  {
    name: 'region default',
    group: 'Region',
    desc: 'Show or set the default scope',
    fw: '1.10',
    spec: '[name|<null>]',
    note: 'Added in reconciliation — CommonCLI.cpp:970/991.',
  },
  {
    name: 'region list',
    group: 'Region',
    desc: 'View all regions',
    fw: '1.12',
    spec: '<filter>',
    args: [{ name: 'filter', enum: ['allowed', 'denied'] }],
    note: 'Reconciled: NOT serial — handleRegionCmd has no sender_timestamp guard, unlike the mockup.',
  },
];

const GPS: CliCommand[] = [
  {
    name: 'gps',
    group: 'GPS',
    desc: 'GPS state',
    key: 'gps',
    args: onOff,
    note: '`gps on`/`gps off` switch it; bare `gps` shows status. Since 1.19 the status is `> on, <activity>, <fix>, <mode>` or `> off, <mode>` (CommonGpsPrefs.cpp); before, `on, active, fix, 7 sats`. Boards without a GPS reply "gps provider not found".',
  },
  { name: 'gps sync', group: 'GPS', desc: 'Sync the clock with GPS time' },
  { name: 'gps setloc', group: 'GPS', desc: 'Set location from GPS coordinates' },
  {
    name: 'gps fix',
    group: 'GPS',
    desc: 'Last GPS fix',
    fw: '1.19',
    note: '`> Fix (n sat): <lat>, <lon>`, `> Fix <age> ago (n sat): …` or `> No fix`.',
  },
  {
    name: 'gps once',
    group: 'GPS',
    desc: 'Acquire a fix now',
    spec: '[-s]',
    args: [{ name: 'flag', enum: ['-s'], enumDesc: { '-s': 'also sync the clock' } }],
    fw: '1.19',
    // Confirmed before sending: a node's version can't be read, and on an
    // older one this persistently turns GPS on.
    danger: true,
    note: 'Switches the GPS on until it has a fix, then off; replies "OK - <state>". Before 1.19 the node runs `gps on` instead (it matches the first six characters): GPS turns on and stays on, `-s` is ignored, and the reply is a bare `ok`. Replies "Error, gps hw switch off" when a hardware switch is off.',
    // 1.19's `gps once` replies "OK - …" (CommonGpsPrefs.cpp:167); 1.16–1.18
    // `gps on` replies lower-case "ok".
    olderFirmwareReply: {
      match: /^\s*ok\s*$/,
      note: 'this node’s firmware is older than 1.19 and ran `gps on` instead — GPS is now on and stays on; run `gps off` to undo',
    },
  },
  {
    name: 'gps period',
    group: 'GPS',
    desc: 'Show or set the acquisition period',
    spec: '[value]',
    args: [{ name: 'value', hint: '0 = continuous; 30s, 15m, 2h, 1d' }],
    fw: '1.19',
  },
  {
    name: 'gps firstfix',
    group: 'GPS',
    desc: 'Show or set the first-fix timeout',
    spec: '[value]',
    args: [{ name: 'value', hint: '0 = no limit; up to 1d' }],
    fw: '1.19',
  },
  { name: 'gps fix_stats', group: 'GPS', desc: 'Time-to-first-fix statistics', fw: '1.19' },
  { name: 'gps diag', group: 'GPS', desc: 'GPS receiver diagnostics', fw: '1.18' },
  {
    name: 'gps guard',
    group: 'GPS',
    desc: 'GPS anti-spoofing guard',
    spec: '[on|off|accept]',
    args: [
      {
        name: 'action',
        enum: ['on', 'off', 'accept'],
        enumDesc: { on: 'check fixes (default)', off: 'trust every fix', accept: 'apply an alerted GPS time to the clock' },
      },
    ],
    fw: '1.19',
    note: 'Only on builds with GPS_GUARD; others reply "Error, gps guard not supported".',
  },
  {
    name: 'gps fence',
    group: 'GPS',
    desc: 'Guard fence radius around lat/lon',
    spec: '[metres]',
    args: [{ name: 'metres', hint: '0 = off' }],
    fw: '1.19',
  },
  { name: 'gps ref', group: 'GPS', desc: 'Guard reference position', fw: '1.19' },
  {
    name: 'get advert.loc',
    group: 'GPS',
    desc: 'Advert location policy',
    key: 'advert.loc',
    replyValue: GET_VALUE,
    fw: '1.19',
  },
  {
    name: 'set advert.loc',
    group: 'GPS',
    desc: 'Change what location adverts carry',
    key: 'advert.loc',
    fw: '1.19',
    args: [
      {
        name: 'policy',
        enum: ['none', 'share', 'prefs'],
        enumDesc: {
          none: 'never include location',
          share: 'share live GPS location',
          prefs: 'use stored lat/lon',
        },
      },
    ],
    note: 'Works without a GPS, unlike `gps advert`.',
  },
  {
    name: 'gps advert',
    group: 'GPS',
    desc: 'GPS advert policy',
    args: [
      {
        name: 'policy',
        enum: ['none', 'share', 'prefs'],
        enumDesc: {
          none: 'never include location',
          share: 'share live GPS location',
          prefs: 'use stored lat/lon',
        },
      },
    ],
    note: 'Only on GPS builds. Prefer `get/set advert.loc` on 1.19+.',
  },
];

const POWER: CliCommand[] = [
  {
    name: 'power',
    group: 'Power',
    desc: 'Battery and power sources',
    fw: '1.18',
    note: '`batt:<mV> mV usb:<yes|no|n/a> solar_chg:<…> ext:<yes|no> charger:<yes|no>`.',
  },
  {
    name: 'get pwrmgt.support',
    group: 'Power',
    desc: 'Power management support',
    key: 'pwrmgt.support',
    replyValue: GET_VALUE,
  },
  {
    name: 'get pwrmgt.source',
    group: 'Power',
    desc: 'Battery or external power',
    key: 'pwrmgt.source',
    replyValue: GET_VALUE,
    note: 'nRF52 power-management builds only; others reply "ERROR: Power management not supported".',
  },
  {
    name: 'get pwrmgt.bootreason',
    group: 'Power',
    desc: 'Why the node last reset and shut down',
    key: 'pwrmgt.bootreason',
    replyValue: GET_VALUE,
    fw: '1.17',
    note: '`> Reset: <reason>; Shutdown: <reason>`. Answers on every board since 1.17 (ESP32 maps brownout, watchdog and others); only nRF52 reports a shutdown reason.',
  },
  {
    name: 'get pwrmgt.bootmv',
    group: 'Power',
    desc: 'Battery voltage at boot',
    key: 'pwrmgt.bootmv',
    replyValue: GET_VALUE,
    note: 'nRF52 power-management builds only.',
  },
];

const SENSOR: CliCommand[] = [
  {
    name: 'sensor list',
    group: 'Sensor',
    desc: 'List the board’s sensor settings',
    spec: '[start]',
    args: [{ name: 'start', hint: 'index from a previous "... next:N"' }],
    note: 'Paged: a reply ending "... next:N" continues at `sensor list N`.',
  },
  { name: 'sensor get', group: 'Sensor', desc: 'Read a sensor setting', spec: '<key>' },
  { name: 'sensor set', group: 'Sensor', desc: 'Change a sensor setting', spec: '<key> <value>' },
  {
    name: 'io',
    group: 'Sensor',
    desc: 'Read or write the GPIO outputs',
    spec: '[hex | r<hex> | s<hex> | t<hex>]',
    kinds: ['sensor'],
    note: 'Bare `io` reads; a hex value writes; `r`/`s`/`t` reset, set or toggle bits. Replies the GPIO state in hex.',
  },
];

const BRIDGE: CliCommand[] = [
  { name: 'get bridge.type', group: 'Bridge', desc: 'Bridge build', key: 'bridge.type', replyValue: GET_VALUE },
  { name: 'get bridge.enabled', group: 'Bridge', desc: 'Bridge on/off', key: 'bridge.enabled', replyValue: GET_VALUE },
  {
    name: 'set bridge.enabled',
    group: 'Bridge',
    desc: 'Turn the bridge on or off',
    key: 'bridge.enabled',
    args: onOff,
    note: 'Bridge builds only (WITH_BRIDGE); others reply "unknown config".',
  },
  { name: 'get bridge.delay', group: 'Bridge', desc: 'Bridge forward delay', key: 'bridge.delay', replyValue: GET_VALUE },
  {
    name: 'set bridge.delay',
    group: 'Bridge',
    desc: 'Change the bridge forward delay',
    key: 'bridge.delay',
    args: [{ name: 'ms', hint: '0–10000', range: [0, 10000] }],
  },
  {
    name: 'get bridge.source',
    group: 'Bridge',
    desc: 'Packets the bridge forwards',
    key: 'bridge.source',
    // Replies `> logRx` / `> logTx` (CommonCLI.cpp:784); the setter takes `rx`
    // and treats anything else as tx (:624), so prefill the setter's word.
    replyValue: GET_VALUE,
    replyValueMap: { logRx: 'rx', logTx: 'tx' },
  },
  {
    name: 'set bridge.source',
    group: 'Bridge',
    desc: 'Forward received or sent packets',
    key: 'bridge.source',
    args: [{ name: 'source', enum: ['rx', 'tx'], enumDesc: { rx: 'packets received', tx: 'packets sent' } }],
  },
  { name: 'get bridge.baud', group: 'Bridge', desc: 'RS232 bridge baud rate', key: 'bridge.baud', replyValue: GET_VALUE },
  {
    name: 'set bridge.baud',
    group: 'Bridge',
    desc: 'Change the RS232 bridge baud rate',
    key: 'bridge.baud',
    args: [{ name: 'baud', hint: '9600–115200' }],
  },
  {
    name: 'get bridge.channel',
    group: 'Bridge',
    desc: 'ESP-NOW bridge channel',
    key: 'bridge.channel',
    replyValue: GET_VALUE,
  },
  {
    name: 'set bridge.channel',
    group: 'Bridge',
    desc: 'Change the ESP-NOW bridge channel',
    key: 'bridge.channel',
    args: [{ name: 'channel', hint: '1–14', range: [1, 14] }],
  },
  { name: 'get bridge.secret', group: 'Bridge', desc: 'ESP-NOW bridge secret', key: 'bridge.secret', replyValue: GET_VALUE },
  {
    name: 'set bridge.secret',
    group: 'Bridge',
    desc: 'Change the ESP-NOW bridge secret',
    key: 'bridge.secret',
    spec: '<secret>',
  },
];

export const CLI_COMMANDS: readonly CliCommand[] = [
  ...OPERATIONAL,
  ...POSTS,
  ...NEIGHBORS,
  ...STATISTICS,
  ...LOGGING,
  ...INFO,
  ...RADIO,
  ...SYSTEM,
  ...ROUTING,
  ...ACL,
  ...REGION,
  ...GPS,
  ...POWER,
  ...SENSOR,
  ...BRIDGE,
];

export const CLI_BY_NAME: Readonly<Record<string, CliCommand>> = Object.freeze(
  Object.fromEntries(CLI_COMMANDS.map((c) => [c.name, c])),
);

/** The read half of a get/set pair: the command that reports a `key`. */
export function isGetter(cmd: CliCommand): boolean {
  return cmd.name.startsWith('get ');
}

/** The write half of a get/set pair: the command that changes a `key`. */
export function isSetter(cmd: CliCommand): boolean {
  return cmd.name.startsWith('set ');
}

// Each key has at most one getter and one setter; the first in catalog order
// wins, matching a linear scan of CLI_COMMANDS.
function indexByKey(pick: (cmd: CliCommand) => boolean): ReadonlyMap<string, CliCommand> {
  const out = new Map<string, CliCommand>();
  for (const c of CLI_COMMANDS) if (c.key && pick(c) && !out.has(c.key)) out.set(c.key, c);
  return out;
}

/** `get <x>` by its pairing key: what verifies a `set`. */
export const CLI_GETTER_BY_KEY = indexByKey(isGetter);
/** `set <x>` by its pairing key: what changes the value a `get` reported. */
export const CLI_SETTER_BY_KEY = indexByKey(isSetter);

const BY_KIND = new Map<CliNodeKind, readonly CliCommand[]>();

/** The commands a node of `kind` answers: every entry without `kinds`, plus
 *  those that list it. Memoized, so the array is stable across renders. */
export function commandsForKind(kind: CliNodeKind): readonly CliCommand[] {
  let list = BY_KIND.get(kind);
  if (!list) {
    list = CLI_COMMANDS.filter((c) => !c.kinds || c.kinds.includes(kind));
    BY_KIND.set(kind, list);
  }
  return list;
}

/** Whether a reply is the firmware saying it has no such command:
 *  "Unknown command" from the dispatcher, "??: <key>" from `get`, and
 *  "unknown config: <key>" from `set` (CommonCLI.cpp). Older firmware answers a
 *  newer command this way, which is how the transcript can say "needs 1.19". */
export function unknownCommandReply(reply: string): boolean {
  const t = reply.trim();
  return t === 'Unknown command' || t.startsWith('??:') || t.startsWith('unknown config:');
}
