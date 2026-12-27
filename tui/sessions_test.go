package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const mlLog = `00:00:07 - SDL Info (0): Video stream is 3320x2160x60 (format 0x200)
00:04:14 - SDL Info (0): Network dropped 12 frames (frames 8100 to 8111)
00:06:23 - SDL Info (0): Global video stats
Incoming frame rate from network: 20.52 FPS
Decoding frame rate: 20.52 FPS
Rendering frame rate: 20.10 FPS
Host processing latency min/max/average: 2.5/35.0/3.0 ms
Frames dropped by your network connection: 36.95%
Average network latency: 146 ms (variance: 44 ms)
Average rendering time (including monitor V-sync latency): 2.57 ms
`

func TestMoonlightStats(t *testing.T) {
	check := func(name, got string) {
		for _, want := range []string{"3320x2160x60", "20.52 FPS", "36.95%", "146 ms", "V-sync latency): 2.57"} {
			if !strings.Contains(got, want) {
				t.Errorf("%s: lacks %q in %q", name, want, got)
			}
		}
		if strings.Contains(got, "frames 8100") {
			t.Errorf("%s: keeps noise", name)
		}
	}
	// from the log file Moonlight names
	f := filepath.Join(t.TempDir(), "Moonlight-1.log")
	if err := os.WriteFile(f, []byte(mlLog), 0o600); err != nil {
		t.Fatal(err)
	}
	p := &headTail{}
	fmt.Fprintf(p, "Redirecting log output to %s\n", f)
	check("file", moonlightStats(p))
	// or from what it printed, with megabytes of noise in between
	p = &headTail{}
	head, tail, _ := strings.Cut(mlLog, "00:06:23")
	fmt.Fprint(p, head)
	for i := 0; i < 40000; i++ {
		fmt.Fprintf(p, "00:05:00 - SDL Info (0): Network dropped audio data %d\n", i)
	}
	fmt.Fprint(p, "00:06:23"+tail)
	if len(p.head)+len(p.tail) > 4*headTailMax {
		t.Error("keeps too much")
	}
	check("printed", moonlightStats(p))
	if moonlightStats(&headTail{}) != "" {
		t.Error("no stats should be empty")
	}
}

type logBackend struct {
	Backend
	launch map[string]any
	stats  string
}

func (b *logBackend) StartSession(_ bool, _ string, l map[string]any) (string, error) {
	b.launch = l
	return "s2", nil
}
func (b *logBackend) EndSession(_ bool, _, id, stats string) error {
	b.stats = id + " " + stats
	return nil
}

func TestRecordStream(t *testing.T) {
	b := &logBackend{Backend: NewDemo()}
	printed := &headTail{}
	c := exec.Command("printf", "%s", mlLog)
	c.Stdout, c.Stderr = printed, printed
	if err := c.Start(); err != nil {
		t.Skip(err)
	}
	args := streamArgs("1.2.3.4", "Desktop", mlSettings{W: 3320, H: 2160, FPS: 60, Kbps: 25000, Codec: "HEVC"})
	note := recordStream(b, true, "pc", args, c, printed)
	if b.launch["fps"] != 60 || b.launch["width"] != 3320 || b.launch["kbps"] != 25000 {
		t.Errorf("launch %v", b.launch)
	}
	if !strings.Contains(b.stats, "s2 ") || !strings.Contains(b.stats, "36.95%") {
		t.Errorf("stats %q", b.stats)
	}
	if !strings.Contains(note, "37% of frames never arrived") {
		t.Errorf("note %q", note)
	}
}

func TestStreamLogScreen(t *testing.T) {
	h := newHarness(t, 140, 60)
	h.m.authed = true
	h.exec(h.m.afterLogin())
	h.poll()
	v := h.view()
	show(t, "frame rate live", v)
	for _, want := range []string{"STEP BY STEP", "Game renders", "Machine sends", "Reaches you", "known when the stream ends"} {
		if !strings.Contains(v, want) {
			t.Errorf("monitor lacks %q", want)
		}
	}
	h.key("S")
	h.poll()
	v = h.view()
	show(t, "stream log", v)
	for _, want := range []string{"STREAM LOG", "37% of frames never arrived", "120 fps", "Delay (not frame rate)", "160 → 60 → 60 → 60 of 60 fps", "busiest CPU core 86%"} {
		if !strings.Contains(v, want) {
			t.Errorf("stream log lacks %q", want)
		}
	}
	h.key("S")
	if strings.Contains(h.view(), "STREAM LOG") {
		t.Error("S should close the stream log")
	}
}
