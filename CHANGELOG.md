# Changelog

## 0.3.45-antigravity.0 (unpublished draft)

All of this was written by an AI assistant and has not been read or reviewed by a person; no platform, image or production acceptance is claimed.

- Move the pinned Omnigent from 0.16.0 to 0.23.0 (the server's version). The native maintenance guard is re-derived for it: stock `native_bridge_common.py` is 10042 bytes (`d287e483...`), the overlay 15233 bytes (`1b62da34...`). The rule is unchanged: maintenance may remove a bridge folder only when it holds nothing but `owner.pid` and empty directories, never follows a link, and never removes an attachment cache. See `docs/maintenance-preservation.md`.
- Keep an install that already carries the 0.3.44 overlay (Omnigent 0.16.0) acceptable while it is still serving: the guard verifies it (`legacy: true`, never patches it). An unpatched 0.16.0 is refused with the new reason `legacy-core-not-guarded`.
- Version drift: when the plugin's own managed Omnigent is older than the pin and nothing runs from it, `installDependencies` replaces it and runs the guard. "Nothing runs from it" no longer rests on one scan: the check looks again every second for up to 30 seconds, because a host that was just stopped (or the processes of the previous Pi Web) need a few seconds to leave, and what is still there afterwards is named (pid and program path under the tool folder; never a command line or an environment). When a host or any other process still runs from it, less disk is free than the replacement needs, or the installed version is newer, nothing is touched: the result carries `upgrade: { state: 'pending', reason, ... }`, status and doctor report the new code `OMNIGENT_UPGRADE_PENDING`, and the old host keeps serving. On Linux with systemd a restart ends the host's whole service, so the replacement can follow at the next start; on macOS the host is started in a session of its own and survives a restart, so the replacement stays pending there until `pi-omnigent repair --update`. A native terminal's MCP bridge that lives in its own tmux scope blocks too (it belongs to a running conversation).
- The replacement can no longer leave the host without an Omnigent. `uv tool install --force` removes the old environment and its launchers before it fetches the new packages, so a 404 after the resolution, a network that goes away or a kill each left none (measured with uv 0.12.10). Now the packages are fetched first into the plugin's own uv cache (with the kit's hash lock: `uv pip install --require-hashes` into a scratch folder of hard links, deleted afterwards), the old tool folder is renamed to `uv/tools/omnigent.aside` (a rename, no copy), `uv tool install --force` runs with `UV_OFFLINE=1`, and the old copy is deleted only after the new one passed the maintenance guard and its console script reports the pinned version. A failed fetch changes nothing (`download-failed`); a failure after the old copy was set aside puts it back and restores the launcher links (`rolled-back`, `verify-failed`, and `rollback-failed` when even that fails). A process killed in between is finished or undone by the next start, which holds the plugin's operation lock and first waits for uv's own lock. The disk rule counts the aside copy: old copy + max(old copy, 600 MiB) + the 1 GiB floor (`UPGRADE_MIN_FREE_BYTES = 1024 ** 3`, pinned in the tests by a literal, with boundary tests at 1 GiB minus one byte and at 1 GiB). An automatic attempt that failed is not repeated for 10 minutes (`download-failed`) or 6 hours (`verify-failed`, `rolled-back`); `repair --update` always tries.
- `pi-omnigent repair --update` stops the plugin's own host (new adapter action `stop_host`: SIGTERM, up to 60 seconds, never SIGKILL; `HOST_STOP_TIMEOUT` when it does not leave, now with the command that starts it again), waits up to 30 seconds for what it left behind, replaces the install, runs the guard and starts the new host. When the replacement is refused or fails, the old host is started again from its receipts (the login stays) and the result says `hostRestarted: true`; if that is impossible the text says plainly that the host was stopped and gives the command that starts it (`pi-omnigent repair`). The low-disk refusal happens before the host is stopped. A host the kit supervises is not stopped by the plugin. `pi-omnigent install-dependencies` now takes the same operation lock as repair and connect, so it can answer `OPERATION_BUSY`.
- Why an upgrade is pending is shown, in English, zh-TW and zh-CN: too little disk (with the free and needed sizes), still in use (with the processes), download failed, new copy failed its checks, rolled back, being replaced, the installed copy is newer, each with the command that finishes it. `status()` carries `upgrade.reason`, `command`, `detail`, `blockers`, `free`, `needed` and `hints`, and, when no other issue is stored, an `issue` (`derived: true`) that the Settings page shows with the reason and the command in its hint text (the Pi Web adapter is hash-pinned and forwards only an issue's code, message and hints; the page's repair action runs the automatic path, the consent to stop the host is the command line's). `pi-omnigent doctor` and the command line say the same, the command-line sentence ending in `(OMNIGENT_UPGRADE_PENDING)`.
- A managed Omnigent (its uv receipt names omnigent, under the plugin's state directory) whose core `omnigent-<version>.dist-info` is gone or has no readable `METADATA`, or that has a stray `*.dist-info` without one, is replaced through the same safe path instead of staying `MAINTENANCE_PRESERVATION_REQUIRED` for good (`damage`: `missing-core-distribution`, `unreadable-distribution`). An image, global or hand-made Omnigent, and every other guard refusal, stay fail-closed.
- Correction to `docs/maintenance-preservation.md` and README: the overlay vetoes only the idle sweep (`prune_orphaned_dirs`), not the runner's own removal. In Omnigent 0.23.0 the runner deletes a conversation's native bridge folder and upload cache when the conversation is archived (after the server's 8-second Undo window), closed with `sys_session_close`, a side chat or sub-agent is stopped, a fork is released, and when it is deleted; this plugin does not change that. The cost of "keep any folder that holds anything" is stated: folders that nobody archives or deletes, including their `bridge.json` and `tool_relay.json`, stay, and the bridge area grows. The overlay's comment ("Deliberate explicit session deletion keeps its existing cleanup") names only one of the paths; the overlay is vendored and hash-pinned, so it was not edited. All of this was read from the source; no live server or runner was driven.
- Tests: `tests/replace-uv.test.mjs` runs the replacement against the real uv with a local index of fake wheels (a clean replacement with and without the hash lock, a 404 after the resolution, a hash mismatch, a cold cache with the index down, a lost cache, kills during the fetch and during the install). It needs `PI_TEST_UV=<uv 0.12.10>` and Python 3.12, prints a `SKIP` line without them, and fails instead of skipping under `PI_OMNIGENT_REQUIRE_SDK=1`; the workflow sets both.
- `OMNIGENT_DATA_DIR` handed to the host is always a real directory: a symlink is resolved first (0.23.0's native bridges refuse a symlinked data directory), a dangling link or a file is `DATA_DIR_UNSAFE`. `pi-omnigent doctor` has new `omnigent` and `dataDir` checks.
- The plugin keeps installing plain `omnigent==<pin>`: the `workspace-api` extra is not needed (a host without it does not advertise the capability, and the server answers "needs an update" instead of sending a workspace call). Contract tests pin this on the real package.
- CI runs `tests/test_native_guard_behaviour.py` (the real 0.23.0 sweep with stock and overlay modules, with negative controls) and `tests/test_omnigent_contract.py` against the real Omnigent 0.23.0, and fails instead of skipping when the SDK is missing.
- Known limits: the server-contract run and the UI installer test were not run in the authoring environment (CI runs them). No host was restarted onto 0.23.0, no real Pi Web restart was done on Linux with systemd, and nothing was run on a real macOS: the in-use scan without `/proc` (`pgrep` and `ps`), the host stop and the launchd behavior above are read from the code and exercised only with test doubles. Which processes outlive a stopped host was read from the layout of one live Linux host (names only). The replacement was exercised against the real uv 0.12.10 only with fake wheels and a local index, never against the real package index. After a start that happens before the network is up, the next automatic attempt waits 10 minutes (`repair --update` does not wait). The Settings page shows the notice but cannot run `repair --update` itself.

## 0.3.44-antigravity.0 (unpublished draft)

- Pair only with Agent Connect 0.1.29-antigravity.0. Preserve the Omnigent adapter and add the Agent Connect Antigravity provider and permission-mode warning to the combined Pi Web adapter.
- Draft contributor source and archive, plus the runtime lock and derived revision, are recorded in the combined metadata. Consumer installation security and real-device acceptance remain release blockers.
- Preserve the existing Pi Web dependency overrides and pin the SDK's minimatch, cross-spawn, and ws consumer dependencies to the reviewed security versions. These pins apply to Pi Web's SDK 1.4.0 graph.
- The isolated production audit reports no advisories; the full audit still reports a high-severity advisory for the existing `dompurify@3.4.17` override. Source installation and real-device acceptance remain blocked pending review.

## 0.3.43 — Stable

- Pair Agent Connect 0.1.28, which runs the official Paseo 0.18.1 daemon (source `5f93b865a63a64bbacbdd9a0401c96575d726111`, archive SHA-256 `da94791ed9dad247766b5e2821736726926e78a1e747c0b90df2dbfc207f59e0`). The Agent Connect adapter patch is unchanged (`22d3a604d0c3ddc9305afe07f9f68524bec906fddb16636c08ac2783b4442a6c`), so the combined Pi Web adapter and its patch SHA-256 (`8d55d6824307023eed5ead7fa89080650d3981fae1746378db9a400fab8a9632`) are unchanged; only the paired package version moves.
- The installer refuses every other Agent Connect version, including 0.1.27. The workflow's default Agent Connect ref now points at the 0.1.28 source commit.

## 0.3.42 — Stable

- Release 0.3.42 from the accepted 0.3.42-rc.6 with no code changes. The combined Pi Web adapter pins exactly Agent Connect 0.1.27 (source `053a39a7b72e83787a419b97206adc34f45e35bb`, archive SHA-256 `aecf3bdff1505d3745ddc694f1e50fead50a0fc19b3fa2c82205174917143b6f`, adapter SHA-256 `22d3a604d0c3ddc9305afe07f9f68524bec906fddb16636c08ac2783b4442a6c`); the combined patch SHA-256 stays `8d55d6824307023eed5ead7fa89080650d3981fae1746378db9a400fab8a9632` and the Paseo runtime stays 0.17.5-r4 `8664f2c3f8f5`.
- The installer refuses every other Agent Connect version, including 0.1.27-rc.1 through 0.1.27-rc.6. The workflow's default Agent Connect ref now points at the 0.1.27 source commit.

## 0.3.42-rc.6 — Candidate

- Pair Agent Connect 0.1.27-rc.6 (source `ba9f1c408a61193efc47c2914c6edd67c6f681b7`, archive SHA-256 `224c819fc14876c86f5febe0996a26e73ce618682faf611bac1b340b08b71335`, adapter SHA-256 `22d3a604d0c3ddc9305afe07f9f68524bec906fddb16636c08ac2783b4442a6c`) with Omnigent 0.3.42-rc.6 and Paseo 0.17.5-r4 `8664f2c3f8f5` / `a7full5`. Preserve the combined adapter's prior files and add the three shared JSON-response/session-contract files; verify the real Next production HTTP response contract.

## 0.3.42-rc.5 — Candidate

- Pair Agent Connect 0.1.27-rc.5 (source `867d9065f609aa5e32d88f2d55cf07c5d3fadc3e`, archive SHA-256 `581d5468020344dc93728da862118a4f8258a1a9a610ca16336e865345dceaa5`, adapter SHA-256 `aefb39dd6c378571ea8146bfa27fa153609da7460bc7198c3cfeb471ce02bcd6`) with Omnigent 0.3.42-rc.5 and Paseo 0.17.5-r4 `8664f2c3f8f5` / `a7full5`. Pin Pi Web `next` and `eslint-config-next` to 16.4.6; combined adapter is regenerated and the pair gate remains exact.

## 0.3.42-rc.4 — Candidate

- Phone-selected pairing: pin Agent Connect 0.1.27-rc.4 (source `a895f725aad645e7594c8405aac17aca409b3558`, archive SHA-256 `3fe3f9e7bad463c6a007703a8db67c2de320b061e93ba7bc79339cae68fe937b`) with Paseo 0.17.5-r4 `8664f2c3f8f5` / `a7full5`. Combined adapter patch bytes remain unchanged; refusal tests keep the exact pair gate.

## 0.3.42-rc.3 — Candidate

- Pin Agent Connect 0.1.27-rc.3 and its isolated 0.17.5-r3 builtin payload from Smart 2b012f9. Shortcut recording requires the matching Smart Web keyboard guard; the package pair gate stays exact. Combined Pi Web code and adapter hashes are unchanged.

## 0.3.42-rc.2 — Candidate

- Pin Agent Connect 0.1.27-rc.2 and its isolated 0.17.5-r2 builtin payload from Smart a61efefca. Fixes preference saves stalling after an unchanged revision. Combined Pi Web code and adapter hashes remain unchanged; the exact package pair gate is retained.

## 0.3.42-rc.1 — Candidate

- Pair the combined Pi Web adapter with Agent Connect **0.1.27-rc.1** and its Paseo **0.17.5** runtime. Keep the exact contributor patch digest guard; the Omnigent adapter patch and combined patch bytes are unchanged.
- Source pair: Agent Connect `e4c568ce3214592574f11243acf5ed7db743d47e`; adapter patch SHA-256 `29b0de5a1ab00518e8a99f3449ae5b8f0d2fa6ec621cd6105edbeb15a6ce3331`.

## 0.3.41 — Unreleased

- Pair the combined Pi Web adapter with Agent Connect **0.1.26**. Track scheduled startup, explain pending target changes, and recover from request timeouts without retrying lifecycle mutations.
- Preserve the existing Omnigent runtime and exact-version installation gate.

## 0.3.40

- Pin the combined Pi Web adapter to Agent Connect **0.1.25**, which adds the pinned Better Paseo Tasks builtin to official Paseo 0.17.4. Tasks defaults on, chat enhancements default off, and plugin updates stay product-managed.
- The Pi Web adapter bytes are unchanged (`5e2c36b4…`). The exact tested package pair advances to 0.3.40/0.1.25; older or newer connector versions remain refused.


## 0.3.39 — Unreleased

- The combined Pi Web adapter pins Agent Connect `@woowtech/pi-paseo` **0.1.24** (adapter `75685c21…`). 0.1.24 moves the managed Paseo daemon from 0.11.2 to **0.17.4** so the official app (app.paseo.sh, 0.17.x) can use daemon features such as the "All changes" diff. Its Pi Web adapter differs from 0.1.23's only in one test (`lib/paseo-name.test.mjs` takes the Paseo version from the plugin instead of hardcoding it), so the combined patch changes only that file.
- The combined patch is regenerated as `5e2c36b4…` from the 0.3.38 patch plus that one delta. The Omnigent adapter is unchanged. Only 0.1.24 is accepted; 0.1.23 and older are refused (`COMBINED_ADAPTER_MISMATCH`).

## 0.3.38 — Unreleased

- The combined Pi Web adapter pins Agent Connect `@woowtech/pi-paseo` **0.1.23** (adapter `2cd41472…`). The Paseo target now opens and pairs at the official `https://app.paseo.sh`, like the Smart targets open their own sites. The bundled `/paseo-web` client (patched Paseo Web 0.13.0-woow.1, about 11 MB downloaded per host) and its Pi Web route are gone, and Agent Connect removes the copy older versions left in its state directory. The settings page accepts a pairing link only for the selected target's official app with an exact `#offer=` entry.
- The combined patch is regenerated as `a5f5e6eb…` from the 0.3.37 patch plus only the Agent Connect 0.1.23 delta: every Agent Connect file now matches its 0.1.23 adapter, which also drops the combined-only normalization of the old `/paseo-web/#` links. The Omnigent adapter is unchanged. Only 0.1.23 is accepted; 0.1.22 and older are refused (`COMBINED_ADAPTER_MISMATCH`).

## 0.3.37 — Unreleased

- The combined Pi Web adapter pins Agent Connect `@woowtech/pi-paseo` **0.1.22** (adapter `d98667c0…`), which adds the 「允許代理彼此協作」 switch to Settings > Agent Connect. The switch is off by default. When on, agents get Paseo's own MCP tools through `daemon.mcp.injectIntoAgents`: agents, terminals and schedules, plus messaging, mode changes and permission approvals for any agent on the host. Paseo 0.11.2 leaves that setting off, so Agent Connect agents could not hand work to each other through the tools. The settings page states the risk (terminals run commands without permission prompts) and that turning it off reaches only newly opened conversations. The value shown is the daemon config, which a Paseo client can also change.
- 0.1.22's settings-page change gives it a new adapter digest, so only 0.1.22 is accepted. 0.1.20 and 0.1.21 are refused (`COMBINED_ADAPTER_MISMATCH`), as before for any version outside the exact combined candidate. The combined patch is regenerated as `178236c5…` from the 0.3.36 patch plus only the Paseo settings-page delta; the Omnigent adapter is unchanged.

## 0.3.36 — Unreleased

- Accept Agent Connect `@woowtech/pi-paseo` 0.1.21 in the combined Pi Web adapter, with 0.1.20 kept as the only other compatible version. 0.1.21 (pi-paseo-plugin #21, d382779 on top of the frozen 0.1.20 source aea2da4a) only changes the Ubuntu pid-file check: upstream Paseo writes `paseo.pid` without a mode, so under umask 002 it is 0664, which 0.1.20 refused (`DAEMON_IDENTITY_UNSAFE`) on every retry. Its `host/adapter.patch` is byte-identical (`814bf6df…`), so the combined patch is unchanged. CI's combined-ui job now builds against d382779.
- Name the cause when maintenance preservation refuses the SDK. The guard's JSON refusal carries a fixed `reason` token (for example `unsafe-source-file` for a hard-linked managed SDK, `packaged-review-pin-mismatch` for a tampered bundle, `os-error-<errno>`); the installer issue text, status details and the adapter's error message include it. Anything that is not a short lowercase token becomes `guard-refused`, so raw paths, OS messages and SDK output still never reach status or UI. For `unsafe-source-file` (a file the guard reads is hard-linked, not a regular file, or too large; usually a Linux managed SDK installed by plugin ≤ 0.3.34) the message suggests `pi-omnigent repair --update`. A guard ended by the 30 s timeout reports `guard-run-failed`. The guard's checks are unchanged; only `main()`'s failure output changed.

## 0.3.35 — Unreleased

- Enforce the exact reviewed native maintenance preservation patch before SDK install/update success and plugin-managed host launch, including authorized resume.
- Bind the selected SDK's own Python, purelib/scripts paths, Omnigent 0.16.0 distribution metadata, RECORD ownership and supported Python console entry before patching or success. Unknown source, version, entry or error blocks use.
- Patch only the exact known-before source in the plugin-owned uv tool. Verify exact-after source and checked-hash bytecode without writes for prepatched read-only SDK images.
- Force copy-mode files for fresh and explicit force-update managed SDK installs, overriding ambient link mode; existing hardlinked SDKs stay blocked until explicitly reinstalled/updated.
- Prepare the required CI SDK in a pinned uv environment and apply/verify the reviewed payload before contract tests, preserving required checks.
- Package the unchanged reviewed applicator, lock and overlay plus the supported console-body contract explicitly. Keep the npm package name and GUI branding unchanged.

Independent static review accepted the v2 source. Root separately verified the actual candidate's Omnigent 0.16.0/Python 3.12.14 read-only AFTER guard, with source/three caches unchanged and no host start, network or tenant data. Managed BEFORE now also has actual owned Omnigent 0.16.0/Python 3.12.14 fresh/force copy-install and CI strict-applicator acceptance, with full cache/other-install preservation around patch/guard. No SDK import, host/provider or tenant call was used. This release preparation adds no production/platform acceptance, recovery claim or publication. Already-loaded external host code is not attested; explicit DELETE/resource teardown remains unchanged. Native/HA/standalone k3s consumer pins follow a separately finalized published artifact.
