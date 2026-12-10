// Guards the line citations source comments make into docs/firmware/. A
// re-vendor shifts line numbers silently; this fails instead, so the citations
// get re-pointed in the same change (docs/firmware/PROVENANCE.md).

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const FIRMWARE_DIR = path.resolve(__dirname, '../../../docs/firmware');
const ROOT = path.resolve(__dirname, '../../..');

const cache = new Map<string, string[]>();
function lines(file: string): string[] {
  let l = cache.get(file);
  if (!l) {
    l = readFileSync(path.join(FIRMWARE_DIR, file), 'utf8').split('\n');
    cache.set(file, l);
  }
  return l;
}

/** [vendored file, 1-based line, a token that line must contain]. */
const ANCHORS: ReadonlyArray<readonly [string, number, string]> = [
  ['CommonCLI.cpp', 194, '"shutdown"'],
  ['CommonCLI.cpp', 288, 'sender_timestamp == 0 && strcmp(command, "erase")'],
  ['CommonCLI.cpp', 435, 'sender_timestamp == 0 && memcmp(command, "log", 3)'],
  ['CommonCLI.cpp', 438, '"stats-packets"'],
  ['CommonCLI.cpp', 440, '"stats-radio"'],
  ['CommonCLI.cpp', 442, '"stats-core"'],
  ['CommonCLI.cpp', 604, 'sender_timestamp == 0 && memcmp(config, "freq ", 5)'],
  ['CommonCLI.cpp', 724, 'sender_timestamp == 0 && memcmp(config, "prv.key", 7)'],
  ['CommonCLI.cpp', 547, '"flood.max.unscoped "'],
  ['CommonCLI.cpp', 739, '"flood.max.unscoped"'],
  ['CommonCLI.cpp', 924, '"load"'],
  ['CommonCLI.cpp', 947, '"get"'],
  ['CommonCLI.cpp', 959, '"home"'],
  ['CommonCLI.cpp', 967, '"home"'],
  ['CommonCLI.cpp', 970, '"default"'],
  ['CommonCLI.cpp', 991, '"default"'],
  ['CommonRadioPrefs.cpp', 118, '"get int.thresh"'],
  ['CommonRadioPrefs.cpp', 122, '"set int.thresh "'],
  ['CommonRadioPrefs.cpp', 183, '"set agc.reset.interval "'],
  ['MyMeshRepeater.cpp', 830, 'client->isAdmin()'],
  ['MyMeshRepeater.cpp', 867, 'uint8_t temp[169]'],
  ['MyMeshRepeater.cpp', 876, 'if (text_len > 0)'],
  ['MyMeshRepeater.cpp', 1371, "command[2] == '|'"],
  ['MyMeshRepeater.cpp', 1378, '"setperm "'],
  ['MyMeshRepeater.cpp', 1400, 'sender_timestamp == 0 && strcmp(command, "get acl")'],
  ['MyMeshRepeater.cpp', 1411, '"discover.neighbors"'],
  ['CommonCLI.cpp', 837, '"extra.sf"'],
  ['MyMeshRoomServer.cpp', 988, '"room.post"'],
  ['MyMeshRepeater.cpp', 1272, 'removeNeighbor'],
  ['CommonCLI.cpp', 784, 'logRx'],
  ['CommonGpsPrefs.cpp', 167, '"OK - %s"'],
  ['MyMesh.cpp', 171, 'void MyMesh::writeContactRespFrame'],
  ['MyMesh.cpp', 364, 'PUSH_CODE_ADVERT'],
];

describe('firmware citations', () => {
  it.each(ANCHORS)('%s:%i contains %s', (file, line, token) => {
    expect(lines(file)[line - 1]).toContain(token);
  });

  // Every `<VendoredFile>:<n>` the catalog cites names a vendored file and a
  // line that exists in it — catches a citation to a file that was dropped or a
  // number past its end. The table above pins what the line must say.
  it('every catalog citation is anchored above', () => {
    const src = readFileSync(path.join(ROOT, 'src/shared/repeater-cli/catalog.ts'), 'utf8');
    const anchored = new Set(ANCHORS.map(([f, l]) => `${f}:${l}`));
    const missing: string[] = [];
    for (const m of src.matchAll(/\b(\w+\.(?:cpp|h)):(\d+)(?:\/(\d+))?/g)) {
      for (const n of [m[2], m[3]].filter(Boolean)) {
        if (!anchored.has(`${m[1]}:${n}`)) missing.push(`${m[1]}:${n}`);
      }
    }
    for (const m of src.matchAll(/(\w+\.(?:cpp|h)) \(set :(\d+) \/ get :(\d+)\)/g)) {
      for (const n of [m[2], m[3]]) if (!anchored.has(`${m[1]}:${n}`)) missing.push(`${m[1]}:${n}`);
    }
    expect(missing).toEqual([]);
  });
});
