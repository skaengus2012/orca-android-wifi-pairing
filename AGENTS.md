# android Wi-Fi Pairing (AI Agent Guide)

An Orca sidebar plugin that pairs Android phones for wireless debugging. [README.md](README.md)
describes what it does for the person using it; read it before changing behavior, and keep it true.
See [CONTRIBUTING.md](CONTRIBUTING.md) for branch naming, pull requests, and repository rulesets.

## Layout

| Path | Role |
|---|---|
| `orca-plugin.json` | Manifest: version, settings, panel, capabilities |
| `src/worker.ts` | Runs in Orca's Node.js process: state, adb processes, `wifi.*` panel handlers |
| `src/adb.ts` | Finds and runs adb, parses its output, validates addresses |
| `src/mdns.ts` | Hears of phones from the adb server's `track-mdns-services` |
| `src/known.ts` | Reads and edits adb's `adb_known_hosts.pb` |
| `src/timing.ts` | Waits that tests shorten |
| `src/qr.ts` | QR encoder for one size only (version 3, level L) |
| `src/worker.test.ts` | All tests, with a shell script standing in for adb |
| `panel/` | The sidebar UI: plain HTML, CSS and JavaScript. Strings are in `panel/text.js` |

There is no build step and no `package.json`. Code imports only Node.js built-ins, `orca/*` and
local files.

## Commands

```sh
orca plugin test .       # run the tests (unsandboxed)
orca plugin validate .   # check the manifest and files the way Orca loads them
orca plugin dev watch .  # load into Orca, reload on change, stream logs
orca plugin install .    # update the installed copy
orca plugin types .      # write .orca/types, which tsconfig.json extends (ignored by Git)
```

Run `test` and `validate` before calling a change done.

## Rules that are easy to break

- **Nothing runs without a panel.** The panel keeps one `wifi.watch` request waiting. `LEASE_MS`
  after the last one ends, the device watch and the search for phones stop. Only where both are mere
  listening do they rest for `delays.rest` first, and nothing may be started then. Every new process,
  timer or socket must be ended by `stop()`.
- **Do not stop the adb server.** Android Studio shares it.
- **Secrets are not arguments.** Any program on the computer can read them, so pairing codes and
  passwords go to adb on stdin, and error messages never repeat the command.
- **Validate what becomes an adb argument** (`isAddress`, the 6-digit code).
- **Never rewrite what is not understood.** `known.ts` refuses an unexpected `adb_known_hosts.pb`
  instead of saving it in a new shape.
- **`track-mdns-services` is undocumented.** Anything unexpected ends the watch, and the worker looks
  with `adb mdns services` instead. Keep that fallback working.
- **An address is not an identity.** Ask a phone at a remembered address for its serial before
  treating it as the saved one.
- **Device and network text is untrusted.** Put it in the panel with `textContent`, not `innerHTML`.
- **State changes call `changed()`**, or the panel does not hear of them.
- **Tests never reach the real adb server.** The test file points `ANDROID_ADB_SERVER_PORT` at a
  closed port; keep it that way.

## Conventions

- Code, comments, UI strings and commit messages are in English.
- Comments say why, not what.
- The version is in `orca-plugin.json`; a released one is tagged `vX.Y.Z`.
