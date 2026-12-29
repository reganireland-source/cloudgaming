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

func TestNightjarStartsAStreamFromAPairedPC(t *testing.T) {
	h := nightjarHarness(t)
	h.key("N")
	h.key("m")
	if h.m.prompt == nil || !strings.Contains(h.m.prompt.title, "Start Nightjar") {
		t.Fatalf("m should offer to start Nightjar: %+v", h.m.prompt)
	}
	if b := h.m.prompt.body; !strings.Contains(b, "--host") || !strings.Contains(b, "--app") || !strings.Contains(b, "--quit-on-exit") {
		t.Fatalf("the exact command should be shown:\n%s", b)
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
