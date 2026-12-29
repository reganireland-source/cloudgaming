package main

import (
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// AeroSpace (a tiling window manager for macOS) decides where every new window goes, so Moonlight opens
// on whichever monitor it happens to like. This aims it: focus the chosen monitor before Moonlight starts
// (new windows open on the focused monitor), then, if the Moonlight window still turns up elsewhere, move it.
// Without AeroSpace running none of this does anything. See https://nikitabobko.github.io/AeroSpace/commands

type aero struct {
	bin string
	mon string // the monitor's name as AeroSpace knows it
	pat string // the same, as a pattern for AeroSpace's commands
}

func aeroRun(bin string, args ...string) (string, error) {
	out, err := runWithTimeout(3*time.Second, bin, args...)
	return strings.TrimSpace(string(out)), err
}

// findAero: AeroSpace aimed at the monitor called like `name` (the display's name in System Settings), or nil
// with a note for the user when AeroSpace is running but has no such monitor.
func findAero(name string) (*aero, string) {
	if name == "" {
		return nil, ""
	}
	bin, err := exec.LookPath("aerospace")
	if err != nil && !skipFixedAppPaths {
		for _, p := range []string{"/opt/homebrew/bin/aerospace", "/usr/local/bin/aerospace"} {
			if _, e := exec.LookPath(p); e == nil {
				bin, err = p, nil
				break
			}
		}
	}
	if err != nil {
		return nil, ""
	}
	out, err := aeroRun(bin, "list-monitors", "--format", "%{monitor-name}")
	if err != nil {
		return nil, "" // not running
	}
	want := strings.ToLower(name)
	for _, line := range strings.Split(out, "\n") {
		n := strings.TrimSpace(line)
		l := strings.ToLower(n)
		if n != "" && (strings.Contains(l, want) || strings.Contains(want, l)) {
			return &aero{bin: bin, mon: n, pat: regexp.QuoteMeta(n)}, ""
		}
	}
	return nil, "AeroSpace has no monitor called " + name + ", so Moonlight opens wherever AeroSpace puts it."
}

// focus makes the chosen monitor the focused one, so the window Moonlight is about to open lands there.
func (a *aero) focus() {
	_, _ = aeroRun(a.bin, "focus-monitor", "--", a.pat)
	time.Sleep(400 * time.Millisecond)
}

// watch moves the Moonlight window onto the chosen monitor if it opens on another one (for up to 15 seconds).
func (a *aero) watch() {
	go func() {
		for i := 0; i < 30; i++ {
			time.Sleep(500 * time.Millisecond)
			out, err := aeroRun(a.bin, "list-windows", "--all", "--format", "%{window-id}|%{app-name}|%{monitor-name}")
			if err != nil {
				continue
			}
			for _, line := range strings.Split(out, "\n") {
				f := strings.Split(strings.TrimSpace(line), "|")
				if len(f) < 3 || !strings.EqualFold(strings.TrimSpace(f[1]), "Moonlight") {
					continue
				}
				if strings.TrimSpace(f[2]) != a.mon {
					_, _ = aeroRun(a.bin, "move-node-to-monitor", "--window-id", strings.TrimSpace(f[0]), "--", a.pat)
				}
				return
			}
		}
	}()
}
