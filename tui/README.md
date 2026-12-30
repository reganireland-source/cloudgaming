# gggh-tui: GGGH in your terminal

A [Bubble Tea](https://github.com/charmbracelet/bubbletea) terminal app for the GGGH cloud gaming
service. It talks to the same backend as the web app (`/api/...`), so everything you do here shows up
there and the other way round.

```
gggh-tui --demo     # try it with made-up machines: no login, no cost, nothing contacted
gggh-tui            # sign in (email + password, or paste a token), then use your real machines
```

## Screenshots

![Dashboard](screenshots/dashboard.png)
![Performance](screenshots/performance.png)
![Machines and your own PCs](screenshots/machines-local.png)
![Machines and hardware](screenshots/17-machines-hardware.png)
![Costs and billing](screenshots/18-costs.png)
![Regions and quotas](screenshots/19-regions.png)
![Fixing a region](screenshots/20-regions-fix.png)
![Monitor](screenshots/01-monitor.png)
![Connect](screenshots/02-connect.png)
![Launch wizard](screenshots/09-wizard-size.png)
![Review](screenshots/12-wizard-review.png)
![Local PC](screenshots/13-local-pc.png)

## Install with Homebrew (macOS and Linux)

```bash
brew tap reganireland-source/gggh https://github.com/reganireland-source/cloudgaming
brew install gggh-tui
gggh-tui --demo          # try it with made-up machines
gggh-tui                 # sign in and use your real machines
```

The formula lives in this repo (`Formula/gggh-tui.rb`), which is why the tap command names the
repo's address. It builds from source, so Homebrew installs Go for you (build-time only).
`brew install --HEAD gggh-tui` gets the newest code on `main`. `brew upgrade gggh-tui` picks up a new
release once the formula's `url` and `sha256` are bumped. To remove it: `brew uninstall gggh-tui`
and `brew untap reganireland-source/gggh`.

## Or build it yourself (macOS)

You need Go 1.22 or newer (`brew install go`).

```bash
cd tui
go run . --demo                 # try it
go build -o gggh-tui . && ./gggh-tui

# a binary for the other Mac architecture (from any machine):
GOOS=darwin GOARCH=arm64 go build -o gggh-tui-arm64 .    # Apple silicon
GOOS=darwin GOARCH=amd64 go build -o gggh-tui-amd64 .    # Intel
```

Any modern terminal works (Terminal.app, iTerm2, Ghostty, Kitty, Warp...). 100 columns or wider
gives the two-pane layout; narrower terminals stack it.

## Signing in

- **Email and password:** type them on the first screen. The token the backend returns is saved in
  `~/Library/Application Support/gggh/tui.json` (permissions 600). `L` signs out and deletes it.
- **Google or Apple sign-in:** press `ctrl+t` on the sign-in screen and paste your token. In the web
  app: browser developer tools, Application, Local Storage, copy the value of `cg_token`.
- **From the environment:** `GGGH_TOKEN=... gggh-tui`. A different backend: `--api https://host/api`
  or `GGGH_API`. The default is `https://cloudgaming-production.up.railway.app/api`.

## What you can do

| Screen | What it shows |
|---|---|
| **1 Dashboard** | The home page, like the web app's: money (running now, this month against the projection, standing cost, leftovers), fleet performance (average GPU, CPU, memory, who is streaming), a table of every machine that is on with live GPU / CPU / RAM / FPS / ping, what needs attention (alerts, failed launches, leftovers, disconnected clouds) and recent activity |
| **2 Machines** | Your cloud machines **and your own home PCs in one list** (failed ones hidden; `f` shows them) with status, cost per hour and a detail pane with hardware cards (GPU, CPU, memory, disk, with live use gauges): **Monitor** (live telemetry with trend lines: GPU, VRAM, temperature, game FPS and frame pacing, CPU and busiest core, RAM, network, disk, ping to your device, network errors, data sent, session and idle cost, auto-stop countdown, stalls, GPU programs, alerts), **Connect** (IP, Sunshine login, setup progress), **Info**, **Activity** |
| **3 Performance** | What is running gets the screen, split evenly: one running machine shows nearly every reading (GPU, temperature, VRAM, game FPS, CPU, RAM, network...), two get half each, and so on. Machines that are off shrink to a line each below. `enter` opens a machine on Machines for everything else. With many running at once it falls back to compact cards |
| **4 Activity** | Every operation (launch, start, stop, shelve...) and a live step-by-step log |
| **5 Costs & billing** | Today / this week / this month and the projected month (gauge against what you've spent), what's running now and what you pay when everything is idle, leftovers that still bill, a stacked 30-day chart (disks, machine time, data transfer), each cloud's estimate against what it actually billed, and recent invoices |
| **6 Regions & quotas** | For each cloud: every region with whether you can use it (ready, no quota, not enabled, not sold there), your GPU quotas against what you use, what you can run in each region (normal / spot / big screen), and the exact fix and command for each gap (`c` copies it, `o` opens the console) |
| **7 Infrastructure Map** | The web app's map, in ASCII: a world map with a letter per cloud (`G` Google, `A` AWS, `Z` Azure, `O` Oracle) and a glyph for its state (`*` running, `~` changing, `o` stopped, `x` problem, `-` resources only, `!` orphan), the running / standing / orphan cost strip, and a list of what is in each region with every disk, snapshot and network. `↑↓` choose a region, `c` one cloud at a time, `a` show where you could deploy, `enter` jump to Machines, `r` ask the clouds now. Refreshes every 10 s |
| **n New machine** | The launch wizard: what it is for, cloud, region, size (light / standard / heavy), options, extra tools, review |

Keys (press `?` in the app for the list): `s` start, `x` stop, `z` shelve, `r` restore, `p` pair
Moonlight (runs `moonlight pair` here), `u`/`U` update the on-machine script (and restart), `R` resume setup, `e` rename,
`m` stream launcher (opens in whichever app you play on; two fields there are the stream parameters: **Play with** (Moonlight or Nightjar, switchable right there) and **Streaming software** (what the machine runs: Sunshine or Rubylight, shown with how well it pairs with your app; it is installed on the machine, so it can't be changed in the launcher); app, quality, your screen shape, full screen or windowed; remembered; on your own PCs also Mirror / Headless, connection, frame rate, video, wake first, mute, overlay), `X` switch a local PC's own screens back on, `T` switch a local PC, or a Google Cloud machine launched with both, between Sunshine and Rubylight (a PC's agent stops one and starts the other; a cloud machine restarts its streaming container, about a minute), `V` copy the command that installs a virtual display (and a list of screen sizes, ultrawide included) on a local Windows PC for Headless mode, `M` copy the stream command, `W` choose the streaming software for new machines (Sunshine or Rubylight; each machine keeps its own, and a cloud launch uses it on Google Cloud), `N` switch between Moonlight and Nightjar (kept on your GGGH account; with Nightjar, `p` asks for the 4-digit PIN Nightjar shows and `m` opens the same launcher (what to open, Mirror / Headless, wake; Nightjar keeps its own quality settings) and starts `nightjar --host … --app … --quit-on-exit`, so the PC must already be saved in Nightjar under the same name), `$` spot or on-demand, `D` delete, `w` monitor window, `c`/`C` copy password / IP, `o` open Sunshine (works on your own PCs too: `m`, `M`, `p` do as well),
`←→` tabs, `↑↓` machines, `ctrl+r` refresh, `q` quit. Anything that costs money or deletes asks first.

## How it works

- `api.go`: the types and the `Backend` interface. `http.go`: the real backend (JSON over HTTPS with
  your token). `demo.go`: an in-memory fake account with machines that really change state.
- `model.go`: the Bubble Tea model (Init / Update / View), polling and keys. `view.go`: the screens.
  `monitor.go`: the telemetry picture. `wizard.go`: the launch wizard. `widgets.go`: sparklines and tiles.
- Polling: machines every 5 s (every 2 s while one is changing state), the open machine's telemetry
  every 5 s, status lights every 20 s, spend every minute. Nothing runs while you are signed out.

## Tests

`go test ./...` drives the whole app against the demo backend (keys in, rendered screens checked).
`SHOW=1 go test -run TestLaunchWizard -v` prints the screens it renders.

### Streaming from your own PC: things that need setting up once

- **Headless needs a virtual display.** Press `V` on the PC to copy the install command, then paste it into *Terminal (Admin)* on the Windows PC. It installs the Virtual Display Driver and writes `C:\VirtualDisplayDriver\vdd_settings.xml` with common sizes (5120×1440, 3440×1440, 3840×2160, MacBook sizes and more). Add a size to that file, then disable and enable the device in Device Manager, if Headless says a mode is missing.
- **Away from home.** If GGGH has a tested internet address for the PC (set up in the web app), `m` → start tries your network first and then that address, with the bitrate held at 25 Mbps.
- **AeroSpace.** If you use the AeroSpace tiling window manager, pick the display under *Your screen*: the TUI focuses that monitor before Moonlight starts and moves the Moonlight window there if it opens elsewhere. Needs `aerospace` on your PATH.
- **HDR.** The launcher has an HDR row: on by default for your own PCs, off for cloud machines (their GPUs and virtual screens can't produce HDR). It needs HEVC or AV1 (H.264 can't carry HDR, so it turns itself off), HDR switched on in Windows for the PC's screen (with Headless: a virtual display that offers HDR), and a screen on this computer that can show it. When any of those is missing, Moonlight streams normal colour.


## Asking a cloud for more quota

On **Regions & quotas** (6), `[` `]` choose a quota (the first one that is too low is chosen for you) and `a` asks the cloud for more:
you type the new total, see exactly what will be sent and whether your saved key may send it, then confirm. Google, AWS and Azure are
supported (Oracle has no API for it; `o` opens its console). The request is kept by GGGH and shown under **YOUR REQUESTS** for the region,
with who sent it (here, the web app, or the cloud's own console), its state and its history. A request sent from the web app's Regions or
Quota request status pages shows here too, and the other way round.

### Staying up to date (Nightjar)

If Nightjar is installed on this computer, the app checks for a newer one when it starts and every six hours after, and
installs it with the tool that installed it (Homebrew on a Mac: `brew upgrade --cask`; Flatpak on Linux). It skips a Nightjar
that is running and tries again later, and a Nightjar installed some other way keeps its own "Update now". It tells you
when it updated. Turn it off with `"noAutoUpdate": true` in the settings file, or `GGGH_NO_AUTO_UPDATE=1`.
