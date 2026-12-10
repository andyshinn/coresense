// How much text fits in one MeshCore packet, in UTF-8 bytes. Shared by the
// renderer (Composer cap and counter) and main (the send choke point refuses
// what can't go out), so both sides agree on one number. Pure and dependency
// free on purpose: the renderer can't import meshcore-ts (Node-only).
//
// Every figure below is from the MeshCore firmware (checked against
// companion-v1.18.0) and matches meshcore-ts 0.10.0's own channel check:
//
// - MAX_TEXT_LEN = 10 × CIPHER_BLOCK_SIZE = 160 bytes (helpers/BaseChatMesh.h).
//   It is the cap on the plaintext text of both message kinds.
//
// - Channel (CMD_SEND_CHANNEL_TXT_MSG): BaseChatMesh::sendGroupMessage writes
//   "<node name>: <text>" into the GRP_TXT body and, when prefix + text would
//   pass MAX_TEXT_LEN, silently truncates the text to MAX_TEXT_LEN − prefix. So
//   the budget is 160 minus the UTF-8 length of "<our node name>: ". The node
//   name is the radio's `_prefs.node_name` (char[32], so at most 31 bytes),
//   which is the name SELF_INFO reports as our owner name. A 4-byte name gives
//   meshcore-ts's "max 154". The companion frame cap (MAX_FRAME_SIZE 176 minus
//   the 7-byte [cmd][txt_type][idx][ts×4] header = 169) never binds below 160.
//
// - Direct message (CMD_SEND_TXT_MSG): BaseChatMesh::composeMsgPacket returns
//   NULL (the companion answers ERR) when strlen(text) > MAX_TEXT_LEN, and also
//   when attempt > 3 && strlen(text) > MAX_TEXT_LEN − 2, because those attempts
//   append [0x00][attempt] to the body. meshcore-ts's sendDmTextWithRetry sends
//   up to five attempts (0..4: three on the known path, two flooded), so for
//   every retry to be valid a DM must fit in 158 bytes. No name prefix: the
//   sender is identified by the packet's source hash. Frame header is 13 bytes
//   ([cmd][txt_type][attempt][ts×4][pubkey prefix×6]); 176 − 13 = 163 > 160.
//
// - Repeater CLI command (CMD_SEND_TXT_MSG with txt_type CLI_DATA):
//   BaseChatMesh::sendCommandData refuses strlen(text) > MAX_TEXT_LEN and
//   appends no attempt tail, so 160 bytes.

import { isChannelKey, isContactKey } from './conversationKey';

/** Firmware MAX_TEXT_LEN: the plaintext text cap of one message packet. */
export const MAX_TEXT_LEN = 160;

/** Longest node name the firmware stores (`char node_name[32]`, NUL-terminated). */
export const MAX_NODE_NAME_BYTES = 31;

/** Bytes of text one direct message can carry on every retry attempt. */
export const DM_TEXT_BUDGET = MAX_TEXT_LEN - 2;

/** Bytes of text one repeater CLI command can carry. */
export const CLI_COMMAND_BUDGET = MAX_TEXT_LEN;

/** UTF-8 byte length of `s`, as the radio will see it. Counts what
 *  TextEncoder / Buffer.byteLength would produce (a lone surrogate encodes as
 *  U+FFFD, 3 bytes) without allocating, since the Composer runs it per input. */
export function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

/** Bytes of text a channel post can carry when our node name is `selfName`.
 *  The firmware spends `"<name>: "` of MAX_TEXT_LEN on the sender prefix. With
 *  no name known yet, assume the longest name the firmware allows, so a post
 *  allowed now still fits whatever name SELF_INFO turns out to report. */
export function channelTextBudget(selfName: string | null | undefined): number {
  const nameBytes = selfName == null ? MAX_NODE_NAME_BYTES : utf8ByteLength(selfName);
  return Math.max(0, MAX_TEXT_LEN - (nameBytes + 2) /* ": " */);
}

/** Bytes of text a message to `key` can carry. `ch:` keys get the channel
 *  budget for `selfName`, `c:` keys the DM budget; anything else gets the
 *  smaller of the two, so an unknown target is never over-allowed. */
export function messageTextBudget(key: string, selfName: string | null | undefined): number {
  if (isChannelKey(key)) return channelTextBudget(selfName);
  if (isContactKey(key)) return DM_TEXT_BUDGET;
  return Math.min(channelTextBudget(selfName), DM_TEXT_BUDGET);
}

export type TextFit =
  | { ok: true; bytes: number; budget: number }
  | { ok: false; bytes: number; budget: number; error: string };

/** Whether `text` fits one packet to `key`, with a user-facing reason if not. */
export function checkMessageFits(key: string, text: string, selfName: string | null | undefined): TextFit {
  const bytes = utf8ByteLength(text);
  const budget = messageTextBudget(key, selfName);
  if (bytes <= budget) return { ok: true, bytes, budget };
  const where = isChannelKey(key) ? 'a channel post' : 'a direct message';
  return {
    ok: false,
    bytes,
    budget,
    error: `message is ${bytes} bytes; ${where} fits at most ${budget} bytes in one packet`,
  };
}

/** Index (UTF-16 code units) of the first character a firmware ≥ v1.19 node
 *  silently drops a DM or repeater CLI text for, or -1. Such a node runs
 *  `mesh::isValidUtf8TextAndPadding` over every inbound DM and CLI text and
 *  discards one that fails it: no message, no ACK, no CLI reply. A JS string
 *  always encodes to valid UTF-8, so the only refusable text is a C0 control
 *  character other than tab, LF and CR (NUL included). Channel text is not
 *  checked by the firmware.
 *
 *  A copy of meshcore-ts `Protocol.findRefusedTextChar` (meshcore-ts 0.12.0)
 *  for the renderer, which can't import the lib;
 *  tests/unit/shared/message-budget-refused-char.test.ts fails when they drift. */
export function findRefusedTextChar(s: string): number {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) return i;
  }
  return -1;
}

/** Short user-facing reason `text` can't go to `key`, or null. Only direct
 *  messages are checked (see findRefusedTextChar). */
export function refusedTextReason(key: string, text: string): string | null {
  if (!isContactKey(key)) return null;
  const i = findRefusedTextChar(text);
  if (i === -1) return null;
  return `contains control character U+${text.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0')}, which the recipient’s radio would drop`;
}

/** Cut `text` to at most `budget` UTF-8 bytes on a code-point boundary, so a
 *  surrogate pair (emoji) is never split in half. */
export function truncateToBytes(text: string, budget: number): string {
  if (utf8ByteLength(text) <= budget) return text;
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const b = utf8ByteLength(ch);
    if (bytes + b > budget) break;
    bytes += b;
    end += ch.length;
  }
  return text.slice(0, end);
}
