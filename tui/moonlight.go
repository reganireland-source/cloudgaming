package main

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	tea "github.com/charmbracelet/bubbletea"
)

// Moonlight from the terminal: pair this computer, then stream, without leaving the TUI.
// The settings match the web app's launcher (MoonlightLauncher.tsx): the machine's quality preset
// and the apps defined in the Sunshine container.

type streamPreset struct {
	res   string
	fps   int
	kbps  int
	codec string
	label string
}

var streamPresets = map[string]streamPreset{
	"budget": {"1280x720", 30, 3000, "H.264", "720p30 · 3 Mbps"},
	"good":   {"1920x1080", 60, 8000, "HEVC", "1080p60 · 8 Mbps"},
	"high":   {"2560x1440", 60, 12000, "HEVC", "1440p60 · 12 Mbps"},
	"ultra":  {"2560x1440", 60, 20000, "HEVC", "1440p60 · 20 Mbps"},
}

var streamApps = []string{"Desktop", "Steam (Big Picture)", "Steam", "Battle.net", "Discord", "Google Chrome", "Heroic Games Launcher", "Lutris", "Firefox"}

type moonlightDoneMsg struct {
	label string
	out   string
	err   error
}

type brewDoneMsg struct{ err error }

// skipFixedAppPaths: tests set it so the apps installed on the developer's own computer
// (in /Applications or /opt/homebrew) don't change what a test sees.
var skipFixedAppPaths bool

// moonlightBase: the command that starts Moonlight on this computer (nil when it isn't installed).
func moonlightBase() []string {
	for _, n := range []string{"moonlight", "Moonlight"} {
		if p, err := exec.LookPath(n); err == nil {
			return []string{p}
		}
	}
	if skipFixedAppPaths {
		return nil
	}
	home, _ := os.UserHomeDir()
	for _, p := range []string{
		"/Applications/Moonlight.app/Contents/MacOS/Moonlight",
		filepath.Join(home, "Applications/Moonlight.app/Contents/MacOS/Moonlight"),
		"/opt/homebrew/bin/moonlight", "/usr/local/bin/moonlight",
	} {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return []string{p}
		}
	}
	if _, err := exec.LookPath("flatpak"); err == nil {
		if exec.Command("flatpak", "info", "com.moonlight_stream.Moonlight").Run() == nil {
			return []string{"flatpak", "run", "com.moonlight_stream.Moonlight"}
		}
	}
	return nil
}

// streamArgs: the Moonlight command line for the chosen settings (see mlSettings).
func streamArgs(host, app string, st mlSettings) []string {
	mode := "fullscreen"
	if st.Windowed {
		mode = "windowed"
	}
	args := []string{"stream", host, app,
		"--resolution", fmt.Sprintf("%dx%d", st.W, st.H), "--fps", fmt.Sprint(st.FPS), "--bitrate", fmt.Sprint(st.Kbps),
		"--video-codec", st.Codec, "--display-mode", mode, "--audio-config", "stereo",
		"--game-optimization", "--quit-after", "--no-multi-controller"}
	if st.HDR { // 10-bit HDR: needs HEVC or AV1, a PC that can make it and a screen here that can show it; otherwise Moonlight streams normal colour
		args = append(args, "--hdr")
	} else {
		args = append(args, "--no-hdr")
	}
	if st.Local { // where the sound goes: Mirror plays on the PC, Headless plays here
		if st.Mirror {
			args = append(args, "--audio-on-host", "--absolute-mouse")
		} else {
			args = append(args, "--no-audio-on-host")
		}
		if st.Overlay {
			args = append(args, "--performance-overlay")
		}
	}
	return args
}

func shellQuote(s string) string {
	if strings.ContainsAny(s, " ()'\"") {
		return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
	}
	return s
}

// commandLine is what you would paste into a terminal.
func commandLine(base []string, args []string) string {
	if base == nil {
		base = []string{"moonlight"}
	}
	var parts []string
	for _, a := range append(append([]string{}, base...), args...) {
		parts = append(parts, shellQuote(a))
	}
	return strings.Join(parts, " ")
}

// installMoonlight offers the Homebrew install (macOS) or says where to get Moonlight.
func (m *model) installMoonlight(then string) tea.Cmd {
	if _, err := exec.LookPath("brew"); err == nil && runtime.GOOS == "darwin" {
		return m.confirm("Moonlight isn't installed on this Mac", "Install it now with Homebrew (brew install --cask moonlight)? "+then, false,
			func(m *model, _ string) tea.Cmd {
				if m.demo {
					m.setNotice("Demo: would run brew install --cask moonlight.", false)
					return nil
				}
				return tea.ExecProcess(exec.Command("brew", "install", "--cask", "moonlight"), func(err error) tea.Msg { return brewDoneMsg{err} })
			})
	}
	m.prompt = &prompt{kind: pInfo, title: "Moonlight isn't installed", body: "Get it from https://moonlight-stream.org (macOS: brew install --cask moonlight; Linux: flatpak install flathub com.moonlight_stream.Moonlight). Then press the key again."}
	return nil
}

func (m *model) onBrewDone(msg brewDoneMsg) tea.Cmd {
	if msg.err != nil {
		m.setNotice("The Moonlight install did not finish: "+msg.err.Error(), true)
		return nil
	}
	m.setNotice("Moonlight is installed. Press p to pair, then m to stream.", false)
	return nil
}

// offerPair: after GGGH has picked a PIN, run `moonlight pair` here (GGGH types the PIN into Sunshine).
func (m *model) offerPair(host, pin string) tea.Cmd {
	if m.usingNightjar() { // Nightjar showed the PIN: GGGH is entering it on the machine's host now
		m.setNotice("Entering PIN "+pin+" on the machine's streaming host (up to 3 minutes). Start pairing in Nightjar now if you haven't.", false)
		return nil
	}
	base := moonlightBase()
	cmd := commandLine(base, []string{"pair", host, "--pin", pin})
	if m.demo {
		base = []string{"moonlight"}
	}
	if base == nil {
		copyText(cmd)
		return m.installMoonlight("The pair command is copied to your clipboard for later: " + cmd)
	}
	m.prompt = &prompt{kind: pConfirm, title: "Pair Moonlight now?",
		body: "GGGH has picked PIN " + pin + " and types it into Sunshine for you (it keeps trying for 3 minutes). Run this here?\n\n" + cmd + "\n\n(n copies it instead.)",
		run: func(m *model, _ string) tea.Cmd {
			if m.demo {
				m.setNotice("Demo: would run "+cmd, false)
				return nil
			}
			m.setNotice("Pairing… GGGH is entering the PIN into Sunshine (up to 3 minutes).", false)
			args := []string{"pair", host, "--pin", pin}
			return func() tea.Msg {
				ctx, cancel := context.WithTimeout(context.Background(), 200*time.Second)
				defer cancel()
				c := exec.CommandContext(ctx, base[0], append(append([]string{}, base[1:]...), args...)...)
				out, err := c.CombinedOutput()
				return moonlightDoneMsg{"Pair", strings.TrimSpace(string(out)), err}
			}
		}}
	m.prompt.onNo = func(m *model) { copyText(cmd); m.setNotice("Pair command copied to the clipboard.", false) }
	return nil
}

func (m *model) onMoonlightDone(msg moonlightDoneMsg) tea.Cmd {
	if msg.err != nil {
		out := msg.out
		if len(out) > 160 {
			out = out[len(out)-160:]
		}
		m.setNotice(msg.label+" failed: "+msg.err.Error()+" "+strings.ReplaceAll(out, "\n", " "), true)
		return nil
	}
	m.setNotice(msg.label+" done. Press m to stream.", false)
	return tea.Batch(m.cmdOps(""), m.cmdMachines())
}

// streamHost: the address Moonlight should connect to.
func (m *model) streamHost(s *Machine) string {
	if c := m.conn[s.ID]; c != nil && c.IP != "" {
		return c.IP
	}
	return s.IP
}

// ---- not too soon ----------------------------------------------------------------------------------------
// A cloud machine is "running" long before it can stream: a new one installs its driver and Sunshine for 10-25
// minutes, and a restarted one needs a few minutes to boot. Until Sunshine answers, Moonlight only says "Failed to
// connect", so pairing and streaming ask first, every time (the status on screen can be old).

type readyMsg struct {
	id   string
	what string // "Pair" or "Stream"
	c    *Connection
	err  error
	up   bool // Sunshine's port answers from this computer
	then func(*model, *Machine) tea.Cmd
}

// whenReady checks the machine now, then runs then, or says what it is still waiting for.
func (m *model) whenReady(s *Machine, what string, then func(*model, *Machine) tea.Cmd) tea.Cmd {
	be, id, host, demo := m.be, s.ID, s.IP, m.demo
	m.setNotice("Checking that "+s.Name()+" is ready…", false)
	return func() tea.Msg {
		r := readyMsg{id: id, what: what, then: then}
		r.c, r.err = be.Connection(id)
		if r.err == nil && r.c.IP != "" {
			host = r.c.IP
		}
		r.up = demo || (host != "" && tcpUp(host))
		return r
	}
}

func (m *model) onReady(r readyMsg) tea.Cmd {
	if r.err == nil {
		m.conn[r.id] = r.c
	}
	s := m.selected()
	if s == nil || s.ID != r.id { // moved on to another machine meanwhile
		m.notice = ""
		return nil
	}
	if why := notReady(r.c, r.err, r.up); why != "" {
		m.setNotice(r.what+": not yet. "+why, true)
		return nil
	}
	m.notice = ""
	return r.then(m, s)
}

// notReady says why a machine can't be streamed from yet, or "" when it can.
func notReady(c *Connection, err error, up bool) string {
	if err != nil || c == nil {
		if up {
			return "" // GGGH can't say, but Sunshine answers
		}
		return "Sunshine isn't answering on this machine."
	}
	st := c.Setup
	if !st.Ready && !st.Failed && !st.Stale && len(st.Stages) > 0 {
		return "Still setting up: " + setupLine(c) + ". You'll see a message here when it's ready."
	}
	switch {
	case up:
		return ""
	case st.Failed:
		return "The setup stopped: " + setupLine(c) + ". Press R to resume it."
	case st.Ready:
		return "It's set up, but Sunshine isn't answering from here. Just started? Give it a minute."
	case st.Starting:
		return "It's still booting: Sunshine isn't answering yet. Try again in a few minutes."
	case len(st.Stages) == 0:
		return "It has only just started and hasn't reported any setup progress."
	}
	return "Setup was last seen at " + setupLine(c) + ", and Sunshine isn't answering."
}

// setupLine is where the setup is now: "65% · Downloading the streaming container".
func setupLine(c *Connection) string {
	cur := c.Setup.Current
	if cur == nil {
		if len(c.Setup.Stages) == 0 {
			return "starting"
		}
		cur = &c.Setup.Stages[len(c.Setup.Stages)-1]
	}
	return fmt.Sprintf("%.0f%% · %s", cur.Percent, cur.Message)
}

// startStreamPicker: "m" opens the launcher (app, quality, your screen, full screen).
func (m *model) startStreamPicker(s *Machine) tea.Cmd {
	host := m.streamHost(s)
	if host == "" {
		m.setNotice("This machine has no address yet.", true)
		return nil
	}
	if base := m.clientBase(); base == nil && !m.demo {
		return m.installClient()
	}
	m.ml = newMLPanel(m, s, host)
	return nil
}

// copyStreamCommand: "M" copies the command with the launcher's remembered settings.
func (m *model) copyStreamCommand(s *Machine) {
	host := m.streamHost(s)
	if host == "" {
		m.setNotice("This machine has no address yet.", true)
		return
	}
	if m.usingNightjar() {
		m.copyNightjarCommand(s.Name())
		return
	}
	p := newMLPanel(m, s, host)
	copyText(p.command())
	m.setNotice("Stream command copied ("+p.app()+", "+p.settings().summary()+"). Paste it in a terminal.", false)
}

// ---- your own PCs --------------------------------------------------------------------------------------

// localHost: where Moonlight finds a local PC (its address on your network).
func localHost(p *LocalMachine) string { return p.LanIP }

// localAddr: where this Mac should reach one of your PCs: its home-network address, or (key A, when you are away) its internet address.
func (m *model) localAddr(p *LocalMachine) string {
	if m.cfg.Away {
		if ip, _ := p.Status["publicIp"].(string); ip != "" {
			return ip
		}
	}
	return localHost(p)
}

func (m *model) localReady(p *LocalMachine) bool {
	if !p.Online && p.Mac == "" {
		m.setNotice(p.Name+" is offline: the GGGH agent on it isn't reporting (and there is no MAC address to wake it).", true)
		return false
	}
	if m.localAddr(p) == "" {
		m.setNotice(p.Name+" has no network address yet.", true)
		return false
	}
	if v, ok := p.Status["sunshine"].(string); ok && strings.EqualFold(v, "NotInstalled") {
		host := "Sunshine"
		if h, _ := p.Status["streamHost"].(string); h == "rubylight" {
			host = "Rubylight"
		}
		m.setNotice(host+" isn't installed on "+p.Name+": install it there first (it streams the PC).", true)
		return false
	}
	return true
}

// startLocalStream: "m" on one of your own PCs: the same launcher, plus the web's Mirror / Headless modes.
func (m *model) startLocalStream(p *LocalMachine) tea.Cmd {
	if !m.localReady(p) {
		return nil
	}
	if base := m.clientBase(); base == nil && !m.demo {
		return m.installClient()
	}
	m.ml = newMLPanelFor(m, p.Name, m.localAddr(p), "high", false, p, p.StreamHost)
	return nil
}

func (m *model) copyLocalStreamCommand(p *LocalMachine) {
	if !m.localReady(p) {
		return
	}
	if m.usingNightjar() {
		m.copyNightjarCommand(p.Name)
		return
	}
	pn := newMLPanelFor(m, p.Name, m.localAddr(p), "high", false, p, p.StreamHost)
	copyText(pn.command())
	m.setNotice("Stream command copied ("+pn.app()+", "+pn.settings().summary()+", "+pn.mode+"). Paste it in a terminal.", false)
}

// pairLocal: "p" on one of your own PCs. GGGH can't type the PIN into a PC at home, so Moonlight
// shows the PIN here and you enter it in that PC's Sunshine page (opened for you).
func (m *model) pairLocal(name, host string) tea.Cmd {
	base := moonlightBase()
	if base == nil && !m.demo {
		return m.installMoonlight("")
	}
	cmd := commandLine(base, []string{"pair", host})
	url := "https://" + host + ":47990"
	return m.confirm("Pair Moonlight with "+name+"?",
		"Moonlight prints a PIN here. Enter it in Sunshine's page on that PC ("+url+", opened for you now; accept the certificate warning and sign in). Run this?\n\n"+cmd, false,
		func(m *model, _ string) tea.Cmd {
			if m.demo {
				m.setNotice("Demo: would run "+cmd, false)
				return nil
			}
			openURL(url)
			c := exec.Command(base[0], append(append([]string{}, base[1:]...), "pair", host)...)
			return tea.ExecProcess(c, func(err error) tea.Msg { return moonlightDoneMsg{"Pair", "", err} })
		})
}

// ---- starting a stream ---------------------------------------------------------------------------------------

// streamState: a stream this TUI started on one of your own PCs, so the screens can be put back after it.
type streamState struct {
	name     string
	headless bool
}

type localPreparedMsg struct {
	id, name, host string
	args           []string
	headless       bool
	monitor        string // the display Moonlight should open on (AeroSpace)
	wasMuted       string // "true"/"false" when this computer was muted for the stream
	notes          []string
	err            error
}

type streamEndedMsg struct {
	id, name string
	notes    []string
}

func tcpUp(host string) bool {
	c, err := net.DialTimeout("tcp", net.JoinHostPort(host, "47989"), 2*time.Second)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

// wakeOnLAN sends the "magic packet": 6 x FF, then the PC's MAC address 16 times.
func wakeOnLAN(mac, host string) {
	hw, err := net.ParseMAC(strings.ReplaceAll(mac, "-", ":"))
	if err != nil {
		return
	}
	pkt := bytes.Repeat([]byte{0xff}, 6)
	for i := 0; i < 16; i++ {
		pkt = append(pkt, hw...)
	}
	targets := []string{"255.255.255.255:9"}
	if ip := net.ParseIP(host).To4(); ip != nil {
		targets = append(targets, fmt.Sprintf("%d.%d.%d.255:9", ip[0], ip[1], ip[2]))
	}
	for _, t := range targets {
		if c, err := net.Dial("udp", t); err == nil {
			_, _ = c.Write(pkt)
			_ = c.Close()
		}
	}
}

func osascript(script string) string {
	out, _ := exec.Command("osascript", "-e", script).Output()
	return strings.TrimSpace(string(out))
}

// launchStream starts the stream with the panel's settings. For your own PCs it first wakes the PC,
// sets its screens for the mode (Headless: virtual display, speakers muted; Mirror: own screens),
// mutes this computer in Mirror mode, then starts Moonlight and puts everything back when it ends.
func (m *model) launchStream() tea.Cmd {
	p := m.ml
	m.rememberML()
	m.ml = nil
	st := p.settings()
	args := m.clientArgs(p.machine, p.host, p.app(), st)
	base := m.clientBase()
	if m.demo {
		note := "Demo: would "
		if p.local {
			if p.wake {
				note += "wake the PC, "
			}
			if st.Mirror {
				note += "keep its own screens (sound from the PC), "
			} else {
				note += fmt.Sprintf("switch its screens off and use a %d×%d virtual display (sound here), ", st.W, st.H)
			}
		}
		shown := base
		if shown == nil && m.usingNightjar() {
			shown = []string{"nightjar"}
		}
		m.setNotice(note+"run "+commandLine(shown, args), false)
		return nil
	}
	if base == nil {
		return m.installClient()
	}
	if !p.local {
		ae, aeNote := findAero(p.monitorName())
		if ae != nil {
			ae.focus()
		}
		c := exec.Command(base[0], append(append([]string{}, base[1:]...), args...)...)
		printed := &headTail{}
		c.Stdout, c.Stderr = printed, printed
		if err := c.Start(); err != nil {
			m.setNotice("Could not start "+clientName(normClient(m.cfg.Client))+": "+err.Error(), true)
			return nil
		}
		if ae != nil {
			ae.watch()
		}
		m.setNotice(strings.TrimSpace(clientName(normClient(m.cfg.Client))+" is starting: "+p.app()+" from "+p.host+" ("+st.summary()+"). "+aeNote), false)
		be, id, name := m.be, p.id, p.machine
		return func() tea.Msg {
			var notes []string
			if n := recordStream(be, false, id, args, c, printed); n != "" {
				notes = append(notes, n)
			}
			return streamEndedMsg{id, name, notes}
		}
	}
	m.setNotice("Getting "+p.machine+" ready…", false)
	be, id, name, host, mac := m.be, p.id, p.machine, p.host, p.mac
	wake, mute, headless := p.wake && mac != "", p.mute && st.Mirror && runtime.GOOS == "darwin", !st.Mirror
	away, app, monitor, nightjar := p.away, p.app(), p.monitorName(), p.nightjar
	return func() tea.Msg {
		r := localPreparedMsg{id: id, name: name, host: host, args: args, headless: headless, monitor: monitor}
		if !tcpUp(host) && away {
			// Not at home? GGGH knows the PC's internet address (it changes with the provider), so ask it.
			if wan, err := be.LocalAway(id); err == nil && wan != "" && tcpUp(wan) && !nightjar {
				host = wan
				r.host = wan
				aw := st
				if aw.Kbps > 25000 {
					aw.Kbps = 25000 // over the internet: keep the bitrate where it holds up
				}
				r.args = streamArgs(wan, app, aw)
				r.notes = append(r.notes, "away from home: streaming over the internet from "+wan)
			}
		}
		if !tcpUp(host) {
			if !wake {
				r.err = fmt.Errorf("can't reach Sunshine on %s. Is the PC on?", host)
				return r
			}
			wakeOnLAN(mac, host)
			up := false
			for i := 0; i < 45 && !up; i++ {
				time.Sleep(2 * time.Second)
				up = tcpUp(host)
			}
			if !up {
				r.err = fmt.Errorf("%s didn't wake up within 90 seconds. Is Wake-on-LAN on, and is it on a network cable?", name)
				return r
			}
			time.Sleep(3 * time.Second)
			r.notes = append(r.notes, "woke the PC")
		}
		var ok bool
		var msg string
		var err error
		if headless {
			ok, msg, err = be.LocalCommand(id, "display-headless", map[string]any{"width": st.W, "height": st.H, "fps": st.FPS}, 50)
		} else {
			ok, msg, err = be.LocalCommand(id, "display-restore", nil, 20)
		}
		switch {
		case err != nil:
			r.notes = append(r.notes, "Could not reach GGGH, so the PC was left as it is.")
			r.headless = false
		case msg != "":
			r.notes = append(r.notes, msg)
		}
		if err == nil && !ok && headless {
			// Streaming now would show the PC's real screen (e.g. 5120x1440), not the size picked here.
			// Put back anything half-applied and stop, saying why.
			_, _, _ = be.LocalCommand(id, "display-restore", nil, 20)
			r.headless = false
			r.err = fmt.Errorf("the virtual display didn't switch to %d×%d: %s", st.W, st.H, msg)
			return r
		}
		if mute {
			r.wasMuted = osascript("output muted of (get volume settings)")
			osascript("set volume output muted true")
		}
		return r
	}
}

// onLocalPrepared starts Moonlight, then waits for it to end in the background and puts things back.
func (m *model) onLocalPrepared(r localPreparedMsg) tea.Cmd {
	if r.err != nil {
		m.setNotice("Not streaming: "+r.err.Error(), true)
		return nil
	}
	base := m.clientBase()
	ae, aeNote := findAero(r.monitor)
	if ae != nil {
		ae.focus()
	}
	if aeNote != "" {
		r.notes = append(r.notes, aeNote)
	}
	c := exec.Command(base[0], append(append([]string{}, base[1:]...), r.args...)...)
	printed := &headTail{}
	c.Stdout, c.Stderr = printed, printed
	if err := c.Start(); err != nil {
		m.setNotice("Could not start "+clientName(normClient(m.cfg.Client))+": "+err.Error(), true)
		return m.restoreAfter(r, nil, nil)
	}
	if ae != nil {
		ae.watch()
	}
	if m.streams == nil {
		m.streams = map[string]*streamState{}
	}
	m.streams[r.id] = &streamState{name: r.name, headless: r.headless}
	m.setNotice(clientName(normClient(m.cfg.Client))+" is starting: "+strings.Join(append(r.notes, "streaming from "+r.name), " · "), false)
	return m.restoreAfter(r, c, printed)
}

// restoreAfter waits for Moonlight to exit (when c != nil), then puts the PC's screens and this computer's sound back.
func (m *model) restoreAfter(r localPreparedMsg, c *exec.Cmd, printed *headTail) tea.Cmd {
	be := m.be
	return func() tea.Msg {
		var notes []string
		if c != nil {
			if n := recordStream(be, true, r.id, r.args, c, printed); n != "" {
				notes = append(notes, n)
			}
		}
		if r.headless {
			if _, msg, err := be.LocalCommand(r.id, "display-restore", nil, 20); err != nil {
				notes = append(notes, "couldn't put the PC's screens back (press X on it to try again)")
			} else if msg != "" {
				notes = append(notes, msg)
			}
		}
		if r.wasMuted == "false" {
			osascript("set volume output muted false")
			notes = append(notes, "sound back on here")
		}
		return streamEndedMsg{r.id, r.name, notes}
	}
}

func (m *model) onStreamEnded(r streamEndedMsg) tea.Cmd {
	delete(m.streams, r.id)
	m.last["sess:"+r.id] = time.Time{}
	m.setNotice("Stream from "+r.name+" ended."+map[bool]string{true: " " + strings.Join(r.notes, ", ") + ".", false: ""}[len(r.notes) > 0], false)
	m.last["local"] = time.Time{}
	return nil
}

// screensBack: "X" on one of your own PCs: switch its own screens back on (the web's "Screens back on").
func (m *model) screensBack(p *LocalMachine) tea.Cmd {
	if !p.Online {
		m.setNotice(p.Name+" is offline.", true)
		return nil
	}
	be, id, name := m.be, p.ID, p.Name
	m.setNotice("Asking "+name+" to switch its screens back on…", false)
	return func() tea.Msg {
		ok, msg, err := be.LocalCommand(id, "display-restore", nil, 20)
		if err != nil {
			return moonlightDoneMsg{"Screens back on", "", err}
		}
		if !ok {
			return moonlightDoneMsg{"Screens back on", msg, fmt.Errorf("the PC said no")}
		}
		return screensBackMsg{name, msg}
	}
}

type screensBackMsg struct{ name, msg string }
