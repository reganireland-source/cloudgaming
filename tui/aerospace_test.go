package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A stand-in `aerospace` that logs every call and reports three monitors and a Moonlight window on the wrong one.
func fakeAerospace(t *testing.T) (log string) {
	dir := t.TempDir()
	log = filepath.Join(dir, "calls.log")
	script := `#!/bin/sh
echo "$@" >> ` + log + `
case "$1" in
  list-monitors) printf 'Built-in Retina Display\nX490\nLG (UltraFine)\n';;
  list-windows) echo '12|Moonlight|Built-in Retina Display';;
esac
`
	if err := os.WriteFile(filepath.Join(dir, "aerospace"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return log
}

func TestAeroSpaceIsAimedAtTheChosenMonitor(t *testing.T) {
	log := fakeAerospace(t)
	a, note := findAero("X490")
	if a == nil || note != "" || a.mon != "X490" {
		t.Fatalf("should find the X490 monitor, got %+v %q", a, note)
	}
	a.focus()
	a.watch()
	time.Sleep(1500 * time.Millisecond)
	b, _ := os.ReadFile(log)
	calls := string(b)
	if !strings.Contains(calls, "focus-monitor -- X490") {
		t.Fatalf("the chosen monitor should be focused first:\n%s", calls)
	}
	if !strings.Contains(calls, "move-node-to-monitor --window-id 12 -- X490") {
		t.Fatalf("a Moonlight window on another monitor should be moved:\n%s", calls)
	}
	if n, note := findAero("Nonexistent"); n != nil || !strings.Contains(note, "no monitor called") {
		t.Fatalf("an unknown display should say so, got %v %q", n, note)
	}
	if n, note := findAero(""); n != nil || note != "" {
		t.Fatalf("no chosen display: nothing to aim at")
	}
}

func TestNoAeroSpaceMeansNothingHappens(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	skipFixedAppPaths = true
	t.Cleanup(func() { skipFixedAppPaths = false })
	if a, note := findAero("X490"); a != nil || note != "" {
		t.Fatalf("without AeroSpace there is nothing to do, got %v %q", a, note)
	}
}
