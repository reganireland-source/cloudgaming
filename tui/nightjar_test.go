package main

import (
	"strings"
	"testing"
)

func nightjarHarness(t *testing.T) *harness {
	h := newHarness(t, 140, 40)
	h.m.authed = true
	h.exec(h.m.afterLogin())
	h.poll()
	return h
}

func TestNightjarIsAChoiceKeptOnTheAccount(t *testing.T) {
	h := nightjarHarness(t)
	if h.m.usingNightjar() {
		t.Fatal("Moonlight is the default")
	}
	h.key("N")
	h.poll()
	if !h.m.usingNightjar() {
		t.Fatal("C should switch to Nightjar")
	}
	be := h.m.be.(*DemoBackend)
	if be.client != clientNightjar {
		t.Fatalf("the choice should be saved on the account, got %q", be.client)
	}
	if loadConfig().Client != clientNightjar {
		t.Fatal("the choice should also be kept in this app's settings")
	}
	h.key("N")
	if h.m.usingNightjar() {
		t.Fatal("N again should switch back")
	}
}

func TestNightjarPairsWithThePINItShows(t *testing.T) {
	h := nightjarHarness(t)
	h.key("N")
	h.key("p")
	if h.m.prompt == nil || h.m.prompt.kind != pInput || !strings.Contains(h.m.prompt.title, "Nightjar") {
		t.Fatalf("p should ask for the PIN Nightjar shows: %+v", h.m.prompt)
	}
	for _, c := range "12" {
		h.key(string(c))
	}
	h.key("enter")
	if h.m.prompt != nil && h.m.prompt.kind == pInput {
		// a short PIN is refused and the box stays closed or open; either way nothing was sent
	}
	if n := len(h.m.be.(*DemoBackend).ops); n > 0 {
		for _, o := range h.m.be.(*DemoBackend).ops {
			if o.Action == "pair" {
				t.Fatal("a PIN that is not four digits must not be sent")
			}
		}
	}
	h.key("p")
	for _, c := range "4821" {
		h.key(string(c))
	}
	h.key("enter")
	sent := false
	for _, o := range h.m.be.(*DemoBackend).ops {
		if o.Action == "pair" {
			sent = true
		}
	}
	if !sent {
		t.Fatalf("the four-digit PIN should have been sent to GGGH (notice: %q)", h.m.notice)
	}
	if !strings.Contains(h.m.notice, "4821") {
		t.Fatalf("the notice should say which PIN is being entered: %q", h.m.notice)
	}
}

func TestNightjarStreamsThroughTheSameLauncher(t *testing.T) {
	h := nightjarHarness(t)
	h.key("N")
	h.key("m")
	p := h.m.ml
	if p == nil || !p.nightjar {
		t.Fatalf("m should open the launcher for Nightjar: %+v", h.m.prompt)
	}
	has := map[string]bool{}
	for _, f := range p.fields {
		has[f.label] = true
	}
	for _, want := range []string{"What to open", "Streaming software", "Play with"} {
		if !has[want] {
			t.Fatalf("the launcher should offer %q; has %v", want, has)
		}
	}
	if has["Quality"] || has["Frame rate"] || has["Video"] {
		t.Fatalf("Nightjar keeps its own picture settings: %v", has)
	}
	if c := p.command(); !strings.Contains(c, "nightjar") || !strings.Contains(c, "--app") || !strings.Contains(c, "--quit-on-exit") {
		t.Fatalf("the Nightjar command should be shown: %s", c)
	}
	h.key("enter")
	if !strings.Contains(h.m.notice, "nightjar") || !strings.Contains(h.m.notice, "--app") {
		t.Fatalf("start should run Nightjar (demo): %q", h.m.notice)
	}
}

func TestPlayWithIsAFieldInTheLauncher(t *testing.T) {
	h := nightjarHarness(t)
	h.key("m")
	p := h.m.ml
	if p == nil || p.nightjar {
		t.Fatal("Moonlight is the default launcher")
	}
	for i, f := range p.fields {
		if f.label == "Play with" {
			p.field = i
		}
	}
	h.key("right")
	if !h.m.usingNightjar() || !h.m.ml.nightjar {
		t.Fatal("changing Play with should switch the launcher to Nightjar")
	}
	for _, f := range h.m.ml.fields {
		if f.label == "Quality" {
			t.Fatal("quality should disappear for Nightjar")
		}
	}
}

func TestMoonlightStaysTheDefaultForPairing(t *testing.T) {
	h := nightjarHarness(t)
	h.key("p")
	if h.m.prompt == nil || !strings.Contains(h.m.prompt.title, "Pair Moonlight") {
		t.Fatalf("without a choice, p still offers Moonlight's command: %+v", h.m.prompt)
	}
}

func TestHostIsASeparateChoiceKeptOnTheAccount(t *testing.T) {
	h := nightjarHarness(t)
	if normHost(h.m.cfg.Host) != hostSunshine {
		t.Fatal("Sunshine is the default")
	}
	h.key("W")
	h.poll()
	if normHost(h.m.cfg.Host) != hostRubylight {
		t.Fatal("W should switch new machines to Rubylight")
	}
	be := h.m.be.(*DemoBackend)
	if be.host != hostRubylight {
		t.Fatalf("the choice should be saved on the account, got %q", be.host)
	}
	if h.m.usingNightjar() {
		t.Fatal("choosing the host must not change the app you play on")
	}
	if !strings.Contains(h.m.notice, "Rubylight") {
		t.Fatalf("the notice should say what is now selected: %q", h.m.notice)
	}
	// every pairing can be chosen: Rubylight with Moonlight is allowed, with its limit stated
	if n := h.m.pairingNote(); !strings.Contains(n, "can't pair") {
		t.Fatalf("Rubylight + Moonlight should say a cloud machine can't pair: %q", n)
	}
	h.key("N")
	if n := h.m.pairingNote(); !strings.Contains(n, "built for") {
		t.Fatalf("Rubylight + Nightjar should be the recommended pairing: %q", n)
	}
	h.key("W")
	if normHost(h.m.cfg.Host) != hostSunshine {
		t.Fatal("W again should go back to Sunshine")
	}
}

func TestSwitchHostOnAPCWithBothInstalled(t *testing.T) {
	h := newHarness(t, 140, 46)
	h.m.authed = true
	h.exec(h.m.afterLogin())
	h.poll()
	for i := 0; i < 3; i++ {
		h.key("down") // past the cloud machines
	}
	h.poll()
	if h.m.selectedLocal() == nil {
		t.Fatal("expected a local PC")
	}
	h.key("T")
	if h.m.prompt == nil || !strings.Contains(h.m.prompt.title, "Switch") || !strings.Contains(h.m.prompt.title, "Rubylight") {
		t.Fatalf("T should offer to switch to Rubylight: %+v", h.m.prompt)
	}
	h.key("y")
	h.poll()
	if !strings.Contains(h.m.notice, "Rubylight") {
		t.Fatalf("the notice should say Rubylight is now active: %q", h.m.notice)
	}
	// the admin page follows the active host's port
	lp := &LocalMachine{Status: map[string]any{"hosts": map[string]any{"installed": []any{"sunshine", "rubylight"}, "active": "rubylight", "rubylightPort": float64(48589)}}}
	if adminPort(lp) != 48590 {
		t.Fatalf("Rubylight beside Sunshine has its console one port above its base: %d", adminPort(lp))
	}
	if adminPort(&LocalMachine{}) != 47990 {
		t.Fatal("the usual admin port is 47990")
	}
}

func TestSwitchHostOnACloudMachineBuiltWithBoth(t *testing.T) {
	h := nightjarHarness(t) // selects the first cloud machine (running)
	s := h.m.selected()
	if s == nil || !s.StreamHostsBoth {
		t.Fatalf("the demo's first machine is built with both hosts: %+v", s)
	}
	h.key("T")
	if h.m.prompt == nil || !strings.Contains(h.m.prompt.title, "Rubylight") {
		t.Fatalf("T should offer to switch to Rubylight: %+v", h.m.prompt)
	}
	h.key("y")
	h.poll()
	if got := normHost(h.m.be.(*DemoBackend).machines[0].StreamHost); got != hostRubylight {
		t.Fatalf("the backend should have been asked to switch: %q", got)
	}
	// a machine with one host says so instead of asking
	h.m.machines[0].StreamHostsBoth = false
	h.key("T")
	if h.m.prompt != nil && strings.Contains(h.m.prompt.title, "Switch") {
		t.Fatal("no switch prompt for a one-host machine")
	}
}

func TestPairFirstInTheLauncherFollowsPlayWith(t *testing.T) {
	h := nightjarHarness(t)
	h.m.cfg.Client = clientNightjar
	for i := 0; i < 12 && h.m.selectedLocal() == nil; i++ {
		h.key("down")
	}
	if h.m.selectedLocal() == nil {
		t.Fatal("the demo has a local PC to select")
	}
	h.key("m")
	if h.m.ml == nil {
		t.Fatal("the launcher should open")
	}
	h.key("p")
	if h.m.prompt == nil || !strings.Contains(strings.ToLower(h.m.prompt.title), "nightjar") {
		t.Fatalf("with Nightjar chosen, pairing first should ask for Nightjar's PIN: %+v", h.m.prompt)
	}
}

func TestMachineDetailShowsTheStreamingSoftwareBadge(t *testing.T) {
	h := nightjarHarness(t)
	if v := h.view(); !strings.Contains(v, "SUNSHINE") {
		t.Fatalf("the selected machine should show a Sunshine badge:\n%s", v)
	}
	if hostBadge(hostRubylight) == hostBadge(hostSunshine) || !strings.Contains(hostBadge(hostRubylight), "RUBYLIGHT") {
		t.Fatal("Rubylight has its own badge")
	}
	for i := 0; i < 12 && h.m.selectedLocal() == nil; i++ {
		h.key("down")
	}
	if v := h.view(); !strings.Contains(v, "SUNSHINE") && !strings.Contains(v, "RUBYLIGHT") {
		t.Fatalf("a local PC shows its software too:\n%s", v)
	}
}
