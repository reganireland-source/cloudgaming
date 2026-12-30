package main

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// fakeBrew installs a "brew" that keeps one cask version in a file and moves it on when "upgrade" runs.
func fakeBrew(t *testing.T, start, afterUpgrade string, failUpgrade bool) string {
	t.Helper()
	dir := t.TempDir()
	state := filepath.Join(dir, "ver")
	log := filepath.Join(dir, "log")
	if start != "" {
		os.WriteFile(state, []byte(start), 0o644)
	}
	fail := "0"
	if failUpgrade {
		fail = "1"
	}
	script := `#!/bin/sh
echo "$@" >> "` + log + `"
case "$1" in
  list) if [ -f "` + state + `" ]; then echo "nightjar $(cat "` + state + `")"; exit 0; else exit 1; fi ;;
  upgrade) if [ "` + fail + `" = 1 ]; then echo "Error: download failed"; exit 1; fi; echo "` + afterUpgrade + `" > "` + state + `"; exit 0 ;;
esac
`
	os.WriteFile(filepath.Join(dir, "brew"), []byte(script), 0o755)
	t.Setenv("PATH", dir+string(os.PathListSeparator)+"/usr/bin:/bin")
	updateOS = "darwin"
	t.Cleanup(func() { updateOS = runtime.GOOS })
	return log
}

func TestNightjarIsUpgradedWithHomebrew(t *testing.T) {
	log := fakeBrew(t, "1.2.0", "1.3.0", false)
	note, bad := updateNightjar()
	if bad || !strings.Contains(note, "1.2.0 → 1.3.0") {
		t.Fatalf("expected an update note, got %q (bad=%v)", note, bad)
	}
	b, _ := os.ReadFile(log)
	if !strings.Contains(string(b), "upgrade --cask --greedy ramazankara/tap/nightjar") {
		t.Fatalf("brew should upgrade the Nightjar cask:\n%s", b)
	}
}

func TestNothingToSayWhenAlreadyLatest(t *testing.T) {
	fakeBrew(t, "1.3.0", "1.3.0", false)
	if note, bad := updateNightjar(); note != "" || bad {
		t.Fatalf("already latest: no note expected, got %q", note)
	}
}

func TestNightjarNotFromHomebrewIsLeftAlone(t *testing.T) {
	log := fakeBrew(t, "", "9.9.9", false)
	if note, _ := updateNightjar(); note != "" {
		t.Fatalf("not installed with brew: nothing to do, got %q", note)
	}
	if b, _ := os.ReadFile(log); strings.Contains(string(b), "upgrade") {
		t.Fatalf("must not run an upgrade for a Nightjar brew does not own:\n%s", b)
	}
}

func TestFailedUpgradeIsReported(t *testing.T) {
	fakeBrew(t, "1.2.0", "1.3.0", true)
	note, bad := updateNightjar()
	if !bad || !strings.Contains(note, "download failed") {
		t.Fatalf("a failed upgrade should be shown as a problem, got %q (bad=%v)", note, bad)
	}
}

func TestRunningNightjarIsNotTouched(t *testing.T) {
	log := fakeBrew(t, "1.2.0", "1.3.0", false)
	dir := filepath.Dir(log)
	os.WriteFile(filepath.Join(dir, "pgrep"), []byte("#!/bin/sh\necho 4242\n"), 0o755)
	if note, _ := updateNightjar(); note != "" {
		t.Fatalf("running: no update, got %q", note)
	}
	if b, _ := os.ReadFile(log); strings.Contains(string(b), "upgrade") {
		t.Fatalf("must not upgrade while Nightjar runs:\n%s", b)
	}
}

func TestAutoUpdateCanBeTurnedOff(t *testing.T) {
	if autoUpdateOff(config{}) {
		t.Fatal("on by default")
	}
	if !autoUpdateOff(config{NoAutoUpdate: true}) {
		t.Fatal("the setting turns it off")
	}
	t.Setenv("GGGH_NO_AUTO_UPDATE", "1")
	if !autoUpdateOff(config{}) {
		t.Fatal("the environment variable turns it off")
	}
}
