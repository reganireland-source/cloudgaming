package main

import (
	"os"
	"path/filepath"
	"testing"
)

// Nightjar knows a PC by the name it saved at pairing (the Windows name), not by GGGH's name for it.
func TestNightjarStreamUsesTheNameNightjarSaved(t *testing.T) {
	dir := t.TempDir()
	script := "#!/bin/sh\necho '{\"hosts\":[{\"name\":\"192.168.1.157\",\"state\":\"unpaired\"},{\"name\":\"GintsBeast\",\"state\":\"away\"}]}'\n"
	if err := os.WriteFile(filepath.Join(dir, "nightjar"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	njNames = map[string]njName{}
	rememberPCNames([]LocalMachine{{Name: "Test PC", Status: map[string]any{"host": "GINTSBEAST"}}})
	if got := nightjarStreamArgs("Test PC", "Desktop")[1]; got != "GintsBeast" {
		t.Fatalf("host = %q, want GintsBeast", got)
	}
	if got := nightjarStreamArgs("Unknown PC", "Desktop")[1]; got != "Unknown PC" {
		t.Fatalf("an unknown PC should keep its name, got %q", got)
	}
}
