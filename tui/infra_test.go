package main

import (
	"github.com/charmbracelet/lipgloss"
	"strings"
	"testing"
)

func TestInfrastructureMapIsPage7(t *testing.T) {
	h := newHarness(t, 150, 46)
	h.key("7")
	if h.m.screen != scrInfra {
		t.Fatalf("7 should open the Infrastructure Map, on screen %d", h.m.screen)
	}
	h.exec(h.m.pollDue())
	v := h.view()
	show(t, "infra map", v)
	for _, want := range []string{"INFRASTRUCTURE MAP", "RUNNING NOW", "WHERE YOUR THINGS ARE", "Iowa", "Mumbai", "orphan"} {
		if !strings.Contains(v, want) {
			t.Errorf("map page lacks %q", want)
		}
	}
	if !strings.Contains(h.view(), "7 Infrastructure Map") && !strings.Contains(h.view(), "7 Map") {
		t.Error("tab bar should list page 7")
	}
	// choose another region, filter to one cloud, toggle the could-deploy markers
	h.key("down")
	if h.m.infraSel != 1 {
		t.Errorf("down should choose the next region, sel=%d", h.m.infraSel)
	}
	h.key("c")
	if h.m.infraCloud != 1 || !strings.Contains(h.view(), "Google Cloud only") {
		t.Error("c should show one cloud alone")
	}
	h.key("a")
	if !h.m.infraAvail {
		t.Error("a should show regions you could deploy to")
	}
	if !strings.Contains(h.view(), "+") {
		t.Error("available regions should be drawn as +")
	}
}

func TestInfrastructureMapFitsSmallTerminals(t *testing.T) {
	for _, sz := range [][2]int{{80, 24}, {100, 30}, {200, 60}} {
		h := newHarness(t, sz[0], sz[1])
		h.key("7")
		h.exec(h.m.pollDue())
		for i, line := range strings.Split(h.view(), "\n") {
			if w := lipgloss.Width(line); w > sz[0] {
				t.Fatalf("%dx%d: line %d is %d wide", sz[0], sz[1], i, w)
			}
		}
		if n := len(strings.Split(h.view(), "\n")); n > sz[1] {
			t.Fatalf("%dx%d: %d lines", sz[0], sz[1], n)
		}
	}
}

func TestAskForMoreQuotaFromTheTUI(t *testing.T) {
	h := newHarness(t, 150, 46)
	h.key("6")
	h.exec(h.m.pollDue())
	h.exec(h.m.cmdRegions(false))
	// the first GCP region with no quota
	for i, r := range h.m.regionList() {
		if r.Status == "no-quota" {
			h.m.regSel = i
			break
		}
	}
	h.key("a")
	if h.m.prompt == nil || !strings.Contains(h.m.prompt.title, "new total") {
		t.Fatalf("a should ask how many: %+v", h.m.prompt)
	}
	h.key("enter") // accept the suggestion
	if h.m.prompt == nil || !strings.Contains(h.m.prompt.title, "Send this request?") {
		t.Fatalf("should show exactly what will be sent: %+v", h.m.prompt)
	}
	h.key("y")
	be := h.m.be.(*DemoBackend)
	if len(be.quota) != 1 || be.quota[0].SentFrom != "tui" {
		t.Fatalf("the request should have been sent from the TUI: %+v", be.quota)
	}
	h.exec(h.m.cmdQuotaReqs("gcp"))
	if v := h.view(); !strings.Contains(v, "YOUR REQUESTS") || !strings.Contains(v, "sent here") {
		t.Errorf("the request should be tracked in the region detail:\n%s", v)
	}
}
