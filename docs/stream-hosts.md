# Streaming host and client options: Sunshine/Moonlight vs Rubylight/Nightjar

Research done 2026-12-29 from the projects' own repositories and docs. Nothing here has been run on a GPU machine yet.

## What the two projects are

| | Role | What it is | Licence | Latest | Source |
|---|---|---|---|---|---|
| **Rubylight** | **Host** (replaces Sunshine) | Rust rewrite that began as a fork of Vibepollo (itself an Apollo / Sunshine fork). Named Butterpollo until Oct 2026. Speaks the Moonlight protocol. | GPL-3.0 | 8.1.7 (2026-12-28) | github.com/RamazanKara/Rubylight |
| **Nightjar** | **Client** (replaces Moonlight) | Fork of Moonlight Android, now also Windows, Linux, Steam Deck, macOS, iOS/iPadOS/tvOS, webOS. Works with Sunshine, Apollo, Vibepollo and Rubylight. | GPL-3.0 | 8.1.7 | github.com/RamazanKara/nightjar |

Both are young (Rubylight ~630 stars, Nightjar ~590), have one main author, and the repos carry `AGENTS.md` / `CLAUDE.md`, so a good part of the code is AI-written. Treat as promising, not battle-tested. Windows releases after 4.7.1 are signed (Certum, open-source certificate).

## Compatibility with what GGGH already does

| GGGH relies on | Sunshine | Rubylight |
|---|---|---|
| Admin API on `:47990`, HTTP Basic | yes | **yes**, same port and auth |
| `GET /api/configLocale` (health check, no login) | yes | **yes** (public route) |
| `POST /api/pin`, `GET /api/apps`, `POST /api/apps`, `/api/config`, `/api/clients/list` | yes | **yes**, same paths |
| Set login without a UI: `sunshine --creds USER PASS` | yes | **yes**: `butterpollo.exe --creds USER PASS` (password 8+ characters) |
| Config files `sunshine.conf`, `apps.json`, `sunshine_state.json` | yes | **yes**, names kept "for compatibility" |
| Pairing ports 47984/47989/47990/48010, 47998-48000, 48002 | yes | same defaults |
| Moonlight / Artemis clients | yes | **yes** |
| First admin account | `--creds` | `--creds`, or the web console from the host PC only |

Not the same:

| | Sunshine | Rubylight |
|---|---|---|
| Windows service | `SunshineService` | `ApolloService` when it replaces another host; `RubylightService` when installed beside one (name is in `HKLM:\SOFTWARE\Rubylight\ServiceName`) |
| Windows program / profile | `C:\Program Files\Sunshine\sunshine.exe`, `...\config` | `C:\Program Files\Rubylight\butterpollo.exe`, `%ProgramData%\Butterpollo\config`, log `logs\butterpollo.log` |
| Silent Windows install | winget `LizardByte.Sunshine` | `rubylight-setup-<ver>.exe --quiet` from the release page (not in winget). Exit code 4 = another host present, 5 = stream/game open, 6 = no video encoder. `--replace-host` keeps settings and pairings; `--side-by-side` moves to port 48589 |
| Linux | `.deb` and many others; runs fine in a container | `.deb`/`.rpm`/pkg for a **desktop session with PipeWire**; user systemd service; no documented container, headless-VM or cloud setup |
| macOS host | none | none (Nightjar is a client on macOS) |
| GPU | NVENC/VAAPI/AMF | NVENC (needs its NVIDIA component), AMF, Quick Sync |

Rubylight extras that GGGH could use later: one-time pairing links (`POST /api/pairing/qr`, opened by Nightjar as `rubylight://pair?...`), WebRTC play in a browser (`/play`), session history and stutter diagnostics (`/api/sessions/history`, `/api/rtsp/sessions`), scoped API tokens (better than sending the admin password), webhooks, signed updates through `/api/updates`.

## Nightjar as a client

- Pairs by PIN or by a Rubylight pairing link. **No `pair --pin` command line** (Moonlight has one, and the TUI uses it): pairing is in the app. The PIN GGGH already picks can be sent to the host with `POST /api/pin` and typed into Nightjar.
- `nightjar --host <name|uuid> [--app <name|uuid>] [--quit-on-exit]` starts a stream from a saved, paired PC.
- Installs: macOS `brew install --cask ramazankara/tap/nightjar`; Windows `nightjar-desktop-<ver>-windows-x86_64-setup.exe /VERYSILENT`; Linux Flatpak/deb/rpm/AppImage; Android on Google Play (`com.butterpollo.client`) or `nightjar.apk`.
- `rubylight:` link handler is registered by the Windows installer and Linux packages, **not** by the macOS app or portable builds (paste the link there).
- Can take over a Moonlight installation's PCs, already paired.

## What this means for each part of GGGH

| Part | Needed for Nightjar (client) | Needed for Rubylight (host) | Risk |
|---|---|---|---|
| Web app and TUI | A saved choice (Moonlight / Nightjar); show matching install, pair and launch commands | Show which host a machine runs | low |
| Backend | Store the client choice per user; the PIN endpoint is unchanged | Store the host per machine (cloud: chosen at launch; local: reported by the agent) | low |
| Windows local agent | none | Find `ApolloService` / `RubylightService` and the `Butterpollo` profile instead of `SunshineService` and `Program Files\Sunshine`; same API; installer step for `--quiet` | **medium**: a 1,500-line PowerShell script that updates itself. It must be syntax-checked before it ships |
| Mac/Linux local agent | none | Linux: `~/.config/rubylight`, user service `rubylight.service` | medium |
| Cloud build | none | The container is CloudyPad's (Ubuntu, Xorg `:42`, PulseAudio, supervisord). Rubylight needs PipeWire and runs as a user service, and every Sunshine-specific setting in the rendered `sunshine.conf` must be accepted | **high**: undocumented, not testable without a GPU VM |

## Tried on a real GPU machine (2026-12-29)

A fresh Google Cloud `g2-standard-4` (NVIDIA L4, driver 590.48.01, Ubuntu 24.04 container, spot, Taiwan), launched through GGGH,
then the pinned Rubylight 8.1.7 package built into the apps image and the container recreated with `docker compose`.

| # | Question | Answer |
| --- | --- | --- |
| 1 | Captures headless Xorg `:42` and encodes with NVENC on an L4 in the container? | **Encoder: yes.** Opens `h264_nvenc`, `hevc_nvenc` and `av1_nvenc`, completes its capability probe, no crash. **Capture with a live client: not tested** (no client could pair, see below). |
| 2 | Runs without systemd or a login session? | **Yes.** `butterpollo --config-dir DIR` as the desktop user under supervisord (it only needs `ConditionUser=!root`). The tray, seat monitor and sleep warnings in its log are harmless. |
| 3 | PipeWire instead of PulseAudio? | **Beside it.** `pipewire` + `wireplumber` start as the same user; the desktop's PulseAudio stays. Rubylight's `pipewire-pulse` recommendation is not needed (and would replace PulseAudio). Audio in a stream: not tested. |
| 4 | Accepts the Sunshine settings? | It reads `sunshine.conf` in its config dir. The cloud launcher writes its own small file (name, `origin_web_ui_allowed = wan`, encryption modes), not the Sunshine 2026 template. |
| 5 | Telemetry and add-ons? | **apps.json: works** after one fix (GGGH writes `"cmd": []` for Desktop, Rubylight wants text; the launcher converts it). All 10 GGGH apps load (Rubylight adds its own Battle.net entry, so it shows twice). **Telemetry: not working.** The agent reads Sunshine log lines (`Streaming bitrate is ...`); Rubylight logs differently, so a Rubylight machine shows no stream stats. |

What else the machine showed:

- **The Rubylight admin API works unchanged from outside the machine:** `/api/configLocale` (the container health check), HTTP Basic login (wrong password: 401), `/api/clients/pending`, `/api/apps`, `/api/pairing/qr`. `GET /api/pin` does not exist on Rubylight, which is why GGGH's PIN code falls back to `/api/clients/pending`.
- **Classic Moonlight cannot pair from outside the host's network.** Moonlight 6.1.0 on a Mac in another country got: *"This PC pairs new devices only on its own network."* A cloud machine is always remote, so **a Rubylight cloud machine pairs with Nightjar** (its pairing link `rubylight://pair?...` and one-time PIN work over the internet; the link carries the container's internal address, so the public address has to be put in). GGGH refuses a Moonlight pairing on such a machine with a clear message.
- **The browser (Moonlight Web) player is not set up for Rubylight** (it pairs over the classic protocol).
- **A real stream was not tried.** Pairing needs a Nightjar client; nothing here could drive it. This is the one thing left before calling the cloud option more than a preview.

### A bug found on the way (fixed for Sunshine machines too)

The new Sunshine machine never became healthy. On the container's first start something runs `sunshine` as root and leaves an **empty, root-owned `sunshine.conf`**. The launcher (running as `cloudy`) then cannot render its template ("Permission denied"), so Sunshine ran with defaults (NvFBC capture instead of the `capture = x11` GGGH sets for L4s, no settings), hung while testing encoders and never answered the health check. Removing the file fixed it at once. The setup script now has `start-sunshine.sh` delete the stale file first (the folder is `cloudy`'s, so it can). Checked by building that Dockerfile step on the machine.

## Still open

- A real client stream from a Rubylight cloud machine (video, audio, input), with Nightjar.
- Telemetry for Rubylight (a log parser for its format).
- Rubylight on AWS, Azure, Oracle (only Google was tried), and on T4/A10G GPUs (only L4).
- `internet_play` (Nightjar finding the machine without open ports) was not tried; GGGH opens the ports in the cloud firewall as it does for Sunshine.

## Both hosts on one Windows PC (side by side)

Added with agent v25. Rubylight's own installer supports `--side-by-side`: it keeps Sunshine, runs as `RubylightService`
with its own base port (48589, or the next free range) and fresh settings, so devices pair with it again. GGGH uses that.

- **Install:** the PC's Settings in the web app offers "Keep Sunshine and add Rubylight" (installer switch `-Alongside`) or
  "Replace Sunshine" (`-ReplaceHost`, which imports Sunshine's settings and pairings). `-Alongside` needs the agent to be
  installed with Sunshine first; it leaves Sunshine active, stops Rubylight and sets it to start by hand.
- **Switch:** `host-switch {host, force?}` (web: Switch to ..., TUI: `T`). The agent stops the other host and sets it to start by
  hand, starts the new one and sets it to start with Windows, and records the choice in `C:\ProgramData\GGGH\active-host.txt`.
  It refuses during a stream unless `force`; if the new host does not start, the old one is started again.
- **Ports and logins:** the agent reads Rubylight's base port and profile folder from its service and `sunshine.conf`, calls the
  active host's admin API on base + 1, and keeps a separate login for each host in `agent.json` (`rubylightUser`,
  `rubylightPassword`). The status carries `hosts: {installed, active, sunshinePort, rubylightPort}`.
- **Clients:** Rubylight beside Sunshine is reached as `<PC address>:<its port>`; Nightjar 8.1.2 and later also finds it by itself.
- **Not verified on a real PC:** the profile folder and port discovery, and the switch itself, have been run only against
  simulated services. If the profile folder cannot be found the agent falls back to Rubylight's usual folder.

## Both hosts on one Google Cloud machine (switch)

Launch with `bothHosts: true` (web: "Also install Rubylight, so you can switch between it and Sunshine"; TUI: key `W` set to Rubylight
builds both and starts Rubylight). `streamHost` is the host to start with. Migration 037 adds `machines.stream_hosts_both`.

- **One container, two launchers.** The apps image gets the pinned Rubylight .deb and both launchers. supervisord's `sunshine`
  program runs a dispatcher (`start-sunshine.sh`) that starts whichever host `/cloudy/data/stream-host` names (default Sunshine;
  Sunshine's own launcher is kept as `start-sunshine-orig.sh`). Same ports, same health check, so firewall rules, addresses and the
  browser player are unchanged. Settings and pairings stay separate (`/cloudy/conf/sunshine` and `/cloudy/data/rubylight`).
- **How the switch reaches the machine.** There is no SSH and no inbound channel, so the app sets the instance metadata item
  `stream-host` (`POST /api/machines/:id/stream-host {host}`, `GCPProvider.setStreamHost`). A watcher service on the machine
  (`cloudgaming-hostwatch`) polls the metadata server every 15 s, writes the marker file, runs `docker restart cloudy` and waits for
  the admin API to answer. If it doesn't, it puts the old host back and restarts again; it also refuses Rubylight when the build
  fell back to the standard container. Results go to the serial console as `CLOUDGAMING_HOST ...` lines (not parsed by the app yet).
  A switch while the machine is stopped is applied at its next start (the setup script reads the metadata item before it starts the container).
- **State.** `machines.stream_host` follows the switch, so pairing picks the right flow (Rubylight: Nightjar; Moonlight cannot pair
  with it from outside the network).
- **Verified:** the generated script is valid bash, the Dockerfile and dispatcher are exercised by tests, and the watcher was run
  against stubbed `curl`/`docker` for a switch, switching back, a new host that won't answer (rollback), Rubylight not built in, and
  junk metadata. **Not verified on a real machine:** the full path (image build with both hosts, metadata change, container restart,
  a client streaming from each host).

### One set of ports (agent v28)

Side by side, Rubylight's own base port is 48589, so a router set up for Sunshine would not reach it. Only one host runs at a time,
so on a switch to Rubylight the agent writes Sunshine's port (usually 47989) into Rubylight's `sunshine.conf` (remembering its own
in `C:\ProgramData\GGGH\rubylight-port.txt`), makes sure an inbound firewall rule for its program exists (`GGGH Rubylight`), and
starts it. On a switch back to Sunshine the remembered port is restored. Router forwards and firewall rules for Sunshine's ports
then serve whichever host is active, and nothing more has to be opened. A failed switch puts the old arrangement back.
Not yet tried on the real PC; the settings-file edit was run against a sample file.


## Always the newest Rubylight (from December 30)

GGGH no longer stays on one pinned Rubylight release. `rubylightLatest.ts` reads github.com's own "latest" download links
(`SHA256SUMS` for the Windows installer, `SHA256SUMS-linux` for the .deb), at server start, every 30 minutes, and before a
cloud machine is built or a PC install command is handed out. Every installer still installs exactly that file and refuses
it if the hash differs (the Windows installer also checks the publisher's signature). If GitHub cannot be reached or the
lists look wrong, the last good value stays, and at first that is the pinned release in `streamHost.ts` (also the floor:
it never goes below it). Set `RUBYLIGHT_PIN=1` on the server to freeze on the pinned release.

Machines that are already running update themselves: the PC agents (Windows v30, Linux/macOS v3) ask Rubylight's own updater
(`/api/updates`, then `/api/updates/install`, which waits for an idle service) about every six hours, only when Rubylight is
the active host and nobody is streaming. Cloud machines get the newest Rubylight when they are built or rebuilt.
Untested on a real PC: the agents' update step (no Windows machine here) and a stream from 8.2.x.
