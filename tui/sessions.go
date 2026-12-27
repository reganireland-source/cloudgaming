package main

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// The log of streams: what the game drew, what the machine sent, what reached this computer and what was shown.
// GGGH works out which step was the limit (src/services/StreamSessions.ts); this side adds the half only this
// computer knows, from the stats Moonlight writes to its log when a stream ends.

type FrameStep struct {
	Key   string   `json:"key"`
	Label string   `json:"label"`
	FPS   *float64 `json:"fps"`
	Note  string   `json:"note"`
}

type Verdict struct {
	Limit string   `json:"limit"`
	OK    bool     `json:"ok"`
	Title string   `json:"title"`
	Why   string   `json:"why"`
	Fixes []string `json:"fixes"`
}

type StreamDelay struct {
	Ms   float64 `json:"ms"`
	Bad  bool    `json:"bad"`
	Text string  `json:"text"`
}

// Frames is the frame-rate picture of one stream, live or finished.
type Frames struct {
	Path      []FrameStep  `json:"path"`
	Verdict   Verdict      `json:"verdict"`
	Delay     *StreamDelay `json:"delay"`
	TargetFPS *float64     `json:"targetFps"`
}

type StreamSummary struct {
	GPU      *float64 `json:"gpu"`
	GPUPeak  *float64 `json:"gpuPeak"`
	GPUTemp  *float64 `json:"gpuTemp"`
	VRAMPct  *float64 `json:"vramPct"`
	TopCore  *float64 `json:"topCore"`
	CPU      *float64 `json:"cpu"`
	RAMPct   *float64 `json:"ramPct"`
	Mbps     *float64 `json:"mbps"`
	PingMs   *float64 `json:"pingMs"`
	JitterMs *float64 `json:"jitterMs"`
	LossPct  *float64 `json:"lossPct"`
}

type StreamSession struct {
	Frames
	ID        string         `json:"id"`
	StartedAt string         `json:"startedAt"`
	Live      bool           `json:"live"`
	Seconds   float64        `json:"seconds"`
	Summary   *StreamSummary `json:"summary"`
}

type sessionsMsg struct {
	id   string
	list []StreamSession
	err  error
}

// ---- recording a stream ----------------------------------------------------------------------------------

var (
	mlLogPath = regexp.MustCompile(`Redirecting log output to (\S+\.log)`)
	mlStats   = regexp.MustCompile(`Video stream is \d+x\d+x\d+|Video bitrate: \d+ kbps|target \d+ Hz with|frame rate[^:]*: [\d.]+ FPS|Host processing latency|Frames dropped (by|due)|Average (network latency|decoding time|frame queue delay|rendering time)`)
)

// headTail keeps the start and the end of what a program prints (Moonlight can print megabytes on a bad network).
type headTail struct{ head, tail []byte }

const headTailMax = 64 << 10

func (h *headTail) Write(p []byte) (int, error) {
	if room := headTailMax - len(h.head); room > 0 {
		h.head = append(h.head, p[:min(room, len(p))]...)
	}
	h.tail = append(h.tail, p...)
	if len(h.tail) > 2*headTailMax {
		h.tail = append([]byte{}, h.tail[len(h.tail)-headTailMax:]...)
	}
	return len(p), nil
}

// moonlightStats is the few log lines GGGH reads, from the log file Moonlight named or from what it printed.
func moonlightStats(printed *headTail) string {
	text := append(append(append([]byte{}, printed.head...), '\n'), printed.tail...)
	if m := mlLogPath.FindSubmatch(printed.head); m != nil {
		if b, err := os.ReadFile(string(m[1])); err == nil {
			text = b
		}
	}
	var keep []string
	for _, l := range bytes.Split(text, []byte("\n")) {
		if mlStats.Match(l) {
			keep = append(keep, strings.TrimSpace(string(l)))
		}
	}
	if len(keep) > 40 {
		keep = append(keep[:10:10], keep[len(keep)-30:]...)
	}
	return strings.Join(keep, "\n")
}

// launchOf reads the stream's settings back from Moonlight's arguments.
func launchOf(args []string) map[string]any {
	out := map[string]any{}
	for i := 0; i+1 < len(args); i++ {
		v := args[i+1]
		switch args[i] {
		case "--resolution":
			if w, h, ok := strings.Cut(v, "x"); ok {
				out["width"], _ = strconv.Atoi(w)
				out["height"], _ = strconv.Atoi(h)
			}
		case "--fps":
			out["fps"], _ = strconv.Atoi(v)
		case "--bitrate":
			out["kbps"], _ = strconv.Atoi(v)
		case "--video-codec":
			out["codec"] = v
		}
	}
	return out
}

// recordStream waits for a started Moonlight to end and logs the stream with GGGH. Returns what limited it, in a line.
// Logging never gets in the way of playing: any failure here only means a thinner log.
func recordStream(be Backend, local bool, id string, args []string, c *exec.Cmd, printed *headTail) string {
	sid, err := be.StartSession(local, id, launchOf(args))
	_ = c.Wait()
	if err != nil {
		return "this stream couldn't be logged"
	}
	stats := moonlightStats(printed)
	if err := be.EndSession(local, id, sid, stats); err != nil {
		return "this stream couldn't be logged"
	}
	if stats == "" {
		return ""
	}
	if list, err := be.Sessions(local, id); err == nil {
		for _, s := range list {
			if s.ID == sid {
				return "limit: " + s.Verdict.Title + " (S shows the stream log)"
			}
		}
	}
	return ""
}

// ---- drawing ---------------------------------------------------------------------------------------------

func stepFPS(s FrameStep) string {
	if s.FPS == nil {
		return "?"
	}
	return f0(*s.FPS)
}

func verdictLine(v Verdict) string {
	if v.OK {
		return sGood.Render("✓ " + v.Title)
	}
	return sWarn.Render("▲ Limit: " + v.Title)
}

// framesLine is the whole picture in one line: "? → 33 → 21 → 20 of 60 fps".
func framesLine(f *Frames) string {
	var p []string
	for _, s := range f.Path {
		p = append(p, stepFPS(s))
	}
	out := strings.Join(p, " → ")
	if f.TargetFPS != nil {
		out += fmt.Sprintf(" of %.0f", *f.TargetFPS)
	}
	return out + " fps"
}

// framesView is the frame rate at each step, what limits it, and the delay as a separate thing.
func framesView(f *Frames, width int) string {
	var out []string
	for i, s := range f.Path {
		v := pad(stepFPS(s)+" fps", 9)
		if s.FPS == nil {
			v = sDim.Render(pad("?", 9))
		} else {
			v = sBold.Render(v)
		}
		out = append(out, sDim.Render(fmt.Sprintf("%d ", i+1))+sText.Render(pad(s.Label, 17))+v+sDim.Render(truncate(s.Note, width-28)))
	}
	out = append(out, verdictLine(f.Verdict))
	for _, l := range wrap(f.Verdict.Why, width-2) {
		out = append(out, "  "+sText.Render(l))
	}
	for _, x := range f.Verdict.Fixes {
		for i, l := range wrap(x, width-4) {
			lead := "  → "
			if i > 0 {
				lead = "    "
			}
			out = append(out, sAccent.Render(lead)+sText.Render(l))
		}
	}
	if d := f.Delay; d != nil {
		st := sDim
		if d.Bad {
			st = sWarn
		}
		for i, l := range wrap("Delay (not frame rate): "+d.Text, width-2) {
			if i > 0 {
				l = "  " + l
			}
			out = append(out, st.Render(l))
		}
	}
	return strings.Join(out, "\n")
}

func summaryLine(s *StreamSummary) string {
	if s == nil {
		return "machine readings: none for this stream"
	}
	var p []string
	add := func(v *float64, f string) {
		if v != nil {
			p = append(p, fmt.Sprintf(f, *v))
		}
	}
	add(s.GPU, "GPU %.0f%%")
	add(s.GPUPeak, "peak %.0f%%")
	add(s.GPUTemp, "up to %.0f °C")
	add(s.VRAMPct, "video memory %.0f%%")
	add(s.TopCore, "busiest CPU core %.0f%%")
	add(s.RAMPct, "RAM %.0f%%")
	add(s.Mbps, "sent %.0f Mbit/s")
	add(s.PingMs, "ping %.0f ms")
	add(s.LossPct, "ping loss %.0f%%")
	return "Machine: " + strings.Join(p, " · ")
}

// sessionsView is the stream log of one machine: the newest in full, the older ones in three lines each.
func sessionsView(list []StreamSession, err error, width int) string {
	head := sectionTitle("STREAM LOG") + sDim.Render("  S closes") + "\n" +
		sDim.Render(strings.Join(wrap("Frames per second at each step: 1 game renders → 2 machine sends → 3 reaches you → 4 shown on screen. The first big drop is the limit. ? = not recorded.", width), "\n"))
	switch {
	case err != nil:
		return head + "\n\n" + sWarn.Render("Couldn't read the stream log: "+err.Error())
	case list == nil:
		return head + "\n\n" + sDim.Render("Reading…")
	case len(list) == 0:
		return head + "\n\n" + sDim.Render("No streams recorded yet. Start one with m: it's logged here when it ends.")
	}
	out := []string{head}
	for i := range list {
		s := &list[i]
		when := s.StartedAt
		if t, e := time.Parse(time.RFC3339, s.StartedAt); e == nil {
			when = t.Local().Format("2 Jan 15:04")
		}
		title := sBold.Render(when) + sDim.Render(" · "+shortDur(time.Duration(s.Seconds)*time.Second))
		if s.Live {
			title += sGood.Render(" · live")
		}
		if i == 0 {
			out = append(out, title+"\n"+framesView(&s.Frames, width)+"\n"+sDim.Render(strings.Join(wrap(summaryLine(s.Summary), width), "\n")))
			continue
		}
		out = append(out, title+"   "+sText.Render(framesLine(&s.Frames))+"\n"+truncateAnsi(verdictLine(s.Verdict), width)+"\n"+sDim.Render(truncate(summaryLine(s.Summary), width)))
	}
	return strings.Join(out, "\n\n")
}
