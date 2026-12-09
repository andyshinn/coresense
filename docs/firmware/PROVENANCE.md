# Vendored MeshCore firmware sources

These are read-only copies of upstream firmware, kept so that design and
implementation work can cite firmware behaviour precisely instead of inferring it
from documentation. **Nothing here is compiled, linted, or imported.** Do not edit
them; re-vendor instead.

Upstream: <https://github.com/meshcore-dev/MeshCore>

Every file is pinned to **v1.19.0**: commit
`a2921870ce519bc05db29e1a8aa6d717ba19624c`, which the `companion-v1.19.0`,
`repeater-v1.19.0` and `room-server-v1.19.0` tags all point at. Vendored
2026-12-09.

| Local file | Upstream path | Notes |
|---|---|---|
| `CommonCLI.cpp` | `src/helpers/CommonCLI.cpp` | The shared CLI dispatcher for repeater, room server and sensor. Radio keys moved out to `CommonRadioPrefs.cpp` and the GPS family to `CommonGpsPrefs.cpp` in 1.18; `handleCommand` tries those (and the board's own `handleCommand`, e.g. `radio.fem.*`) **first**. |
| `CommonRadioPrefs.cpp` | `src/helpers/CommonRadioPrefs.cpp` | `get/set radio`, `freq`, `af`, `dutycycle`, `int.thresh`, `cad`, `radio.rxgain`, `tx`, `rxdelay`, `agc.reset.interval`, `path.hash.mode`, `multi.acks`, `txdelay`, `direct.txdelay`. New file in 1.18. |
| `CommonGpsPrefs.cpp` | `src/helpers/CommonGpsPrefs.cpp` | `gps`, `gps on/off/sync/once/period/firstfix/fix/fix_stats/diag/guard/fence/ref`. New file in 1.18. |
| `ClientACL.h` | `src/helpers/ClientACL.h` | `PERM_ACL_*` role values and `shared_login`. |
| `MyMeshRepeater.cpp` | `examples/simple_repeater/MyMesh.cpp` | Renamed locally to disambiguate. Handles `setperm`, `get acl` and `discover.neighbors` itself and forwards the rest to `CommonCLI`. |
| `MyMeshRoomServer.cpp` | `examples/simple_room_server/MyMesh.cpp` | Handles `setperm`, `get acl` and `room.post` (1.17+) itself. |
| `SensorMesh.cpp` | `examples/simple_sensor/SensorMesh.cpp` | Handles `setperm`, `get acl` and `io` (1.19) itself. |
| `MyMesh.cpp` | `examples/companion_radio/MyMesh.cpp` | The **companion node**. Its serial rescue CLI and, from 1.18, `CMD_RUN_CLI_COMMAND` (`runCli`) are a different grammar from the remote nodes'. Do not mine it as a repeater command catalog. |

Before 2026-12-09 the copies were `CommonCLI.cpp` at `03b6ef4b` (mid-1.17.0-dev) and
the two `MyMesh.cpp` files at an unrecorded commit before that. Historical plans
under `docs/superpowers/plans/` still cite those older line numbers; the CLI
autocomplete design spec and `src/` were re-pointed (see
`tests/unit/shared/firmware-citations.test.ts`, which fails when a re-vendor moves a
line a source comment cites).

## Re-vendoring

```sh
SHA=<commit>
base="https://raw.githubusercontent.com/meshcore-dev/MeshCore/$SHA"
curl -sf "$base/src/helpers/CommonCLI.cpp"            -o docs/firmware/CommonCLI.cpp
curl -sf "$base/src/helpers/CommonRadioPrefs.cpp"     -o docs/firmware/CommonRadioPrefs.cpp
curl -sf "$base/src/helpers/CommonGpsPrefs.cpp"       -o docs/firmware/CommonGpsPrefs.cpp
curl -sf "$base/src/helpers/ClientACL.h"              -o docs/firmware/ClientACL.h
curl -sf "$base/examples/simple_repeater/MyMesh.cpp"  -o docs/firmware/MyMeshRepeater.cpp
curl -sf "$base/examples/simple_room_server/MyMesh.cpp" -o docs/firmware/MyMeshRoomServer.cpp
curl -sf "$base/examples/simple_sensor/SensorMesh.cpp"  -o docs/firmware/SensorMesh.cpp
curl -sf "$base/examples/companion_radio/MyMesh.cpp"  -o docs/firmware/MyMesh.cpp
```

Update the SHA above when you do, then run the citation test and fix what it
reports.
