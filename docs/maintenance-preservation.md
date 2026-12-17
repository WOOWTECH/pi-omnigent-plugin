# Native maintenance preservation (plugin 0.3.45-antigravity.0, Omnigent 0.23.0)

Status: unpublished draft. This text, the guard and the tests were written by an AI assistant and have not been read or reviewed by a person. No platform, image or production acceptance is claimed. What was actually run is listed at the end and in `docs/maintenance-release-provenance.json`.

## What is protected, and from what

Omnigent keeps native conversations (Codex, Antigravity, Pi and the others) in per-conversation "bridge" folders below `OMNIGENT_DATA_DIR`. Stock Omnigent 0.23.0 has a maintenance sweep, `prune_orphaned_dirs` in `omnigent/native/native_bridge_common.py`, that removes a bridge folder when its owner process is gone or its owner marker is missing, once the harness's retention check agrees (the Codex, Pi and Antigravity bridges pass 7 days of inactivity), together with the folder's attachment cache (the files a user uploaded). Omnigent runs the sweep when a host starts. A host that was stopped for a week, or a folder whose marker was lost, loses the conversation and its uploads.

The plugin replaces that one file with a reviewed overlay (`src/native-maintenance/overlay/omnigent/native/native_bridge_common.py`). The overlay keeps the rule the plugin has always had: **the sweep removes a bridge folder only when it holds nothing but `owner.pid` and empty directories.** Anything else (conversation history of any format, dead letters including empty ones, auth or config files, links) vetoes the removal. In addition, the overlay

- never follows a symlinked bridge root, bridge folder, lock directory or lock file;
- inspects with descriptors (`O_NOFOLLOW`, `scandir` on a file descriptor), bounds the scan (1024 entries, depth 16, one filesystem) and compares two snapshots, repeating the inspection under the preparation lock after every owner and age callback;
- never removes an attachment cache, even for a bridge folder it does remove.

Explicit deletion of a session by a person is unchanged: it does not call the sweep, and it still cleans up its own attachment caches. The protection is maintenance-only.

Bytes (`omnigent/native/native_bridge_common.py`):

| | SHA-256 | size |
|---|---|---|
| stock 0.23.0 (before) | `d287e48384e7e11eccdbd3571eaa5f89fb3d2ab43493478c2d86522f1d3d1b0a` | 10042 |
| overlay (after) | `1b62da34d054cd56df1172241985566a4177ddc9c131e40bb51ca3bafe4f345d` | 15233 |

The applicator (`apply_maintenance_patch.py`, 5949 bytes, `8c1c5357e178473a0af5b567f35ca5926d998c7eb42e5e782eb5cbdf2d01ceef`), the source lock (`source-lock.json`, `08a081a3b2a00083e2cbcade439442fa2b66bd53ca1b63ee9710fea5a550b32b`) and the overlay are recorded per file in `src/native-maintenance/bundle-provenance.json`; the recomputed manifest hash is `81022ea315394614626d81fd61ebabbfb7fcb5858ae77d0778cdf05a9fae87a8`. Only `native_bridge_common.py` is changed. The stock bytes were captured from the PyPI wheel `omnigent==0.23.0` installed with uv on Python 3.12; the overlay was derived from them with the same kind of edits as the 0.16.0 overlay (the 0.16.0 overlay does not apply to 0.23.0, which has a different file).

## The guard

`src/maintenance_preservation.py` is stdlib-only and runs under the selected SDK's own Python with `-I -B`. It does not import Omnigent. Before any patch or success it checks, without trusting a launcher alias:

1. **Packaged bytes.** The applicator, the source lock, the overlay and the console-entry body are read as stable regular files and compared with the hashes pinned in the guard. A mismatch is `packaged-review-pin-mismatch`.
2. **Identity.** Purelib and scripts come from the interpreter's `sysconfig` and must lie under `sys.prefix`. The selected `omnigent` console script must be `scripts/omnigent`, next to that Python, with a shebang naming that Python and a body byte-identical to the uv-generated entry pinned at `f2356b7e212bcff63f614285750e50422de13a325ca1491e712637c998325f5b` (import `main` from `omnigent.cli`, the `-script.pyw`/`.exe` normalizer, `sys.exit(main())`). Node, shell, `/usr/bin/env` and path-redirecting entries are not accepted. Exactly one core distribution `omnigent-<version>.dist-info` must exist in this purelib, with `Name: omnigent`, a `Version` equal to the directory name, an explicit `omnigent = omnigent.cli:main` console declaration, and RECORD rows that own the script, METADATA, `entry_points.txt`, `omnigent/__init__.py` and `omnigent/cli.py` with matching hashes and sizes. The RECORD row for the common source must still be the captured stock hash and size (10042 bytes for 0.23.0). The checks are bounded (8192 names, 1024 distribution entries, 32 MiB, a 10-second cooperative deadline), compare file identity before and after each read, and run twice around the source check; a change in between is a refusal.
3. **Source.** The target file must be stock (then it is patched) or already the overlay (then it is only verified). Patching is allowed only inside this plugin's own `<stateDir>/uv/tools/omnigent` environment, atomically, with read-back and regenerated checked-hash bytecode for all optimization levels. An unknown file is `unknown-installed-source` and is never overwritten. Existing bytecode must be checked-hash and equal a fresh compilation of the pinned source; timestamp-only, unchecked, stale or foreign bytecode is refused.
4. **Single-link files.** The file must have one link. A hard-linked uv cache file is refused (`unsafe-source-file`), which is why fresh and forced installs set `UV_LINK_MODE=copy` after any inherited value. An existing hard-linked install stays blocked until an explicit managed reinstall replaces it.

The proof (schema `plugin-native-maintenance-preservation/v2`) names the core version, the validated script and Python paths and the source hash. A new host is started from those validated paths with `-I -B`, with `PYTHONPATH`, `PYTHONHOME` and `PYTHONPYCACHEPREFIX` removed. The guard runs before an install is reported successful, in `ensure_host` (which connect and resume share) before any early return for an already running manager, and again under `host-launch.lock` immediately before a host is spawned. Failures are the fixed error `MAINTENANCE_PRESERVATION_REQUIRED` with a fixed reason token; raw paths, OS messages and Omnigent output never leave.

## The previous core, 0.16.0: accepted only while it is already guarded

Plugin 0.3.44 pinned Omnigent 0.16.0 and guarded it with its own overlay. Plugin 0.3.45 pins 0.23.0, but a host that was started from a managed 0.16.0 install keeps running until that install can be replaced (see the next section). During that time the old install must not be reported broken, and nothing may ever write to it. So the guard also accepts an install whose core is **0.16.0 and whose common source is exactly the 0.3.44 overlay**:

- the proof is `verified`, never `applied`, and carries `legacy: true`; Node accepts a legacy proof only as `verified` with the 0.16.0 overlay hash (`68f4c2a3c0a3aa75436a15828e325bd279995435d83931d93b12516cca303962`), and the adapter accepts it only with that hash for that core version;
- the carried lock and overlay (`src/native-maintenance/legacy/0.16.0/`, recorded in `bundle-provenance.json` under `legacy`) are pinned by hash in the guard, and the installed bytes are compared with the carried overlay bytes, not only with a hash;
- the RECORD row for the common source must be the 0.16.0 stock hash and size (8754 bytes);
- an unpatched 0.16.0 is refused as `legacy-core-not-guarded` and is **not** patched here: this plugin installs 0.23.0 and owns no patch procedure for the older core. The message tells the person to run `pi-omnigent repair --update`;
- any other bytes are `unknown-installed-source`; any other core version is refused.

The legacy path can be deleted in the release after every host has moved.

## Replacing a managed Omnigent of another version

`installDependencies` compares the version of the plugin's own managed Omnigent (under `<stateDir>`) with the pin. An image or global Omnigent is never replaced; a version that cannot be read is not drift.

| Situation | What happens |
|---|---|
| nothing runs from the managed tool, the disk has room, installed is older | `uv tool install --force omnigent==<pin>` with `UV_LINK_MODE=copy`, then the guard patches and verifies the new install. Result `upgrade: { state: 'applied', from, to }`. |
| a process runs from the tool (the managed host, a runner, any `omnigent` command) | Nothing is touched; the old host keeps serving, still guarded (legacy verification). Result `upgrade: { state: 'pending', reason: 'in-use' }` and status and doctor show `OMNIGENT_UPGRADE_PENDING`. This is a notice, not a failure. |
| less than 1 GiB free | Same as above with reason `low-disk`. |
| the installed Omnigent is newer than the pin | Never replaced automatically (reason `newer-installed`). |
| `pi-omnigent repair --update` (explicit consent) | The plugin's own host is stopped (SIGTERM, up to 60 seconds, never SIGKILL; the login and registration stay), the install is force-replaced, the guard runs, and the ordinary connect path starts the new host. If the host does not leave, `HOST_STOP_TIMEOUT` and nothing is installed. If something else still runs from the tool, or the disk is too small, `OMNIGENT_UPGRADE_PENDING` as an error. |

"Something runs from the tool" means a process whose `argv[0]` is under `<stateDir>/uv/tools/omnigent/` (checked against both the configured and the real path), read from `/proc` on Linux or from `pgrep` and `ps` where there is no `/proc`; the plugin's own short helpers (`src/omnigent.py`, `src/maintenance_preservation.py`) do not count. When it cannot tell, it answers "in use". Without `/proc` (macOS) the scan falls back to `pgrep -f` and `ps`; that fallback, and the host stop on macOS, were only exercised through test doubles, never on a real macOS.

The guard is not run against a half-written install: it runs after `uv` returns, and a failed `uv` leaves `ok: false` with the install failure. If `uv` removes the old environment and then fails, the host stays stopped and the next `pi-omnigent repair` installs from scratch.

## The data directory

Omnigent 0.23.0's native bridges refuse a symlinked, non-directory or foreign-owned `OMNIGENT_DATA_DIR` ("refusing to use ...: is a symlink"; a mode wider than 0700 is tightened, not refused). The plugin therefore hands the host the real directory: `locations()` resolves a link before it is placed in the host's environment, and the adapter resolves it again before deriving its state directory or comparing a process's `OMNIGENT_DATA_DIR`. A dangling link or a file raises `DATA_DIR_UNSAFE`; a path that does not exist yet is left for Omnigent to create. `pi-omnigent doctor` reports the configured path, the real path, whether it is a link and, if it cannot work, why.

## Install spec: plain `omnigent==0.23.0`, without the `workspace-api` extra

The plugin installs exactly `omnigent==<pin>` and no extras. Omnigent 0.23.0 offers an optional extra `workspace-api` (it adds `connectrpc` 0.13). Without it the host does not advertise the `workspace_api` capability (`omnigent/host/frames.py` adds the token only when `connectrpc` can be imported) and does not open its workspace socket. The server's workspace route is behind the server flag `workspace_api_server_access`, which is off unless the server enables it, and even with the flag on it answers "The session's host needs an update" for a host without the capability instead of sending it a workspace call. The only code that builds the workspace call frame and its target is that route, after the capability check. The plugin itself never uses the workspace API.

So the extra is not needed, and installing it would add a dependency for a feature nothing here uses. `tests/test_omnigent_contract.py` pins these facts on the real package: a plain install carries no `connectrpc`, the capability follows the import, and no second path builds the frame; a new Omnigent that changes any of them fails there before a host starts on it. Not known: whether the production server has `workspace_api_server_access` or `workspace_direct_access` on (neither is on by default, and this work could not query the server). Read from the code, with either on, workspace reads for a plugin-managed host are refused and the client stays on its other routes: the server route answers "needs an update", and direct access answers 404 when the host's hello carries no workspace socket. That was not exercised against a running server.

## What is not covered

Installed bytes do not attest code already loaded in a running process; no host is stopped by the guard. A change made by an uncoordinated updater after the final check is outside the point-in-time guarantee, so the controller that owns the update must serialize update and launch. Direct external supervisors that start `omnigent host` themselves bypass this plugin and need their own enforcement. Protection is maintenance-only: explicit deletion semantics are unchanged.

## What was run

- Node tests (`node --test tests/*.test.mjs`, without `ui-installer.test.mjs`, which needs a private PID namespace) and the Python adapter tests on a real `omnigent==0.23.0` environment; the guard and the overlay against synthetic SDK trees (venvs whose package bodies are import traps) for both the 0.23.0 and the 0.16.0 case.
- `tests/test_native_guard_behaviour.py`: the real 0.23.0 package with the stock module and with the overlay, eleven sweep cases (including a symlinked bridge root) and two negative controls.
- `tests/test_omnigent_contract.py`: the SDK names the adapter imports, the native bridges' refusal of a symlinked data directory, and the workspace API capability being off without its optional extra.
- Not run here: `tests/server-contract/run.py` (it starts a real server and a real managed host; CI runs it against server 0.23.0 and 0.26.0), `tests/ui-installer.test.mjs`, any real device, any production host. The `uv` failure path was not exercised against a real `uv`.
