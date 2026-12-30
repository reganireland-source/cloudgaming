package main

// Keep Nightjar (the app you play on) on its newest release.
//
// When Nightjar is installed on this computer, the app checks for a newer one when it starts and every six hours
// after that, and installs it with the same tool that installed it: Homebrew on a Mac (brew upgrade --cask), Flatpak on
// Linux. It never touches a Nightjar that is running (it tries again later), and it never installs Nightjar when
// it is missing (that is still the explicit "install" prompt). A Nightjar installed some other way keeps its own
// "Update now". Turn it off with  "noAutoUpdate": true  in the settings file, or GGGH_NO_AUTO_UPDATE=1.

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"time"

	tea "github.com/charmbracelet/bubbletea"
)

const (
	nightjarCheckEvery = 6 * time.Hour
	nightjarMinGap     = time.Hour // an app restarted again and again does not run brew each time
	nightjarCask       = "ramazankara/tap/nightjar"
)

// updateOS: tests change it to run the Mac and Linux steps on one machine.
var updateOS = runtime.GOOS

type nightjarUpdatedMsg struct {
	note string
	bad  bool
}

type nightjarCheckMsg struct{}

func autoUpdateOff(c config) bool {
	return c.NoAutoUpdate || os.Getenv("GGGH_NO_AUTO_UPDATE") != ""
}

// nightjarRunning: a program called Nightjar is running now.
func nightjarRunning() bool {
	out, err := exec.Command("pgrep", "-xi", "nightjar").Output()
	return err == nil && strings.TrimSpace(string(out)) != ""
}

var versionWord = regexp.MustCompile(`[0-9][0-9A-Za-z.\-_+]*`)

// brewCaskVersion: the installed version of the Nightjar cask, "" when it is not installed through Homebrew.
func brewCaskVersion(ctx context.Context) string {
	out, err := exec.CommandContext(ctx, "brew", "list", "--cask", "--versions", "nightjar").Output()
	if err != nil {
		return ""
	}
	f := strings.Fields(string(out))
	if len(f) < 2 {
		return ""
	}
	return f[len(f)-1]
}

func flatpakNightjarID(ctx context.Context) string {
	out, err := exec.CommandContext(ctx, "flatpak", "list", "--user", "--app", "--columns=application").Output()
	if err != nil {
		return ""
	}
	for _, l := range strings.Split(string(out), "\n") {
		if l = strings.TrimSpace(l); strings.Contains(strings.ToLower(l), "nightjar") {
			return l
		}
	}
	return ""
}

func flatpakVersion(ctx context.Context, id string) string {
	out, err := exec.CommandContext(ctx, "flatpak", "info", "--user", "--show-commit", id).Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// updateNightjar does one check. note is what to tell the person ("" = nothing to say).
func updateNightjar() (note string, bad bool) {
	if nightjarRunning() {
		return "", false // not while it is being used; the next check does it
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Minute)
	defer cancel()
	switch updateOS {
	case "darwin":
		if _, err := exec.LookPath("brew"); err != nil {
			return "", false
		}
		before := brewCaskVersion(ctx)
		if before == "" {
			return "", false // not installed with Homebrew: Nightjar's own "Update now" applies
		}
		c := exec.CommandContext(ctx, "brew", "upgrade", "--cask", "--greedy", nightjarCask)
		c.Env = append(os.Environ(), "HOMEBREW_NO_ENV_HINTS=1", "HOMEBREW_NO_INSTALL_CLEANUP=1", "HOMEBREW_AUTO_UPDATE_SECS=3600")
		out, err := c.CombinedOutput()
		after := brewCaskVersion(ctx)
		if after != "" && after != before {
			return fmt.Sprintf("Nightjar updated: %s → %s.", before, after), false
		}
		if err != nil {
			tail := strings.TrimSpace(string(out))
			if i := strings.LastIndex(tail, "\n"); i >= 0 {
				tail = tail[i+1:]
			}
			return "Nightjar could not be updated: " + tail, true
		}
	case "linux":
		if _, err := exec.LookPath("flatpak"); err != nil {
			return "", false
		}
		id := flatpakNightjarID(ctx)
		if id == "" {
			return "", false
		}
		before := flatpakVersion(ctx, id)
		out, err := exec.CommandContext(ctx, "flatpak", "update", "--user", "-y", "--noninteractive", id).CombinedOutput()
		after := flatpakVersion(ctx, id)
		if after != "" && after != before {
			return "Nightjar updated (Flatpak).", false
		}
		if err != nil {
			return "Nightjar could not be updated: " + strings.TrimSpace(string(out)), true
		}
	}
	return "", false
}

// cmdNightjarUpdate: check now (in the background) when it has been long enough since the last check.
func (m *model) cmdNightjarUpdate(force bool) tea.Cmd {
	if m.demo || autoUpdateOff(m.cfg) || nightjarBase() == nil {
		return nil
	}
	if !force && time.Since(time.Unix(m.cfg.NightjarChecked, 0)) < nightjarMinGap {
		return nil
	}
	m.cfg.NightjarChecked = time.Now().Unix()
	_ = saveConfig(m.cfg)
	return func() tea.Msg {
		note, bad := updateNightjar()
		return nightjarUpdatedMsg{note, bad}
	}
}

func nightjarCheckTick() tea.Cmd {
	return tea.Tick(nightjarCheckEvery, func(time.Time) tea.Msg { return nightjarCheckMsg{} })
}
