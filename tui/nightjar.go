package main

// Nightjar: the other app you can play on (the first is Moonlight). Both work with both streaming hosts
// (Sunshine and Rubylight). They differ in what you do:
//
//	Moonlight  has a command line: `moonlight pair <ip> --pin <PIN>` and `moonlight stream ...` (moonlight.go)
//	Nightjar   pairs inside the app: it shows a PIN, you type it here and GGGH enters it on the machine's host;
//	           it starts a stream from a saved, paired PC: `nightjar --host <name> --app <app> --quit-on-exit`.
//	           Resolution, frame rate and bitrate are set in Nightjar's own settings.
//
// The choice is kept on your GGGH account (so the web app agrees) and in this app's settings file.
// More in docs/stream-hosts.md.

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/charmbracelet/bubbles/textinput"
	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"
)

const (
	clientMoonlight = "moonlight"
	clientNightjar  = "nightjar"
	hostSunshine    = "sunshine"
	hostRubylight   = "rubylight"
)

// StreamSettings is what GGGH keeps for the account: which app you play on.
type StreamSettings struct {
	Client  string       `json:"client"`
	Host    string       `json:"host"`
	Current *streamCombo `json:"current"`
}

// streamCombo: how well a host and an app work together (the backend's wording).
type streamCombo struct {
	Host   string `json:"host"`
	Client string `json:"client"`
	Status string `json:"status"`
	Note   string `json:"note"`
}

type clientMsg struct {
	client, host string
	note         string // how well this host and app work together, from GGGH
	err          error
}

func (h *HTTPBackend) StreamSettings() (*StreamSettings, error) {
	var out StreamSettings
	err := h.call("GET", "/stream-settings", nil, &out)
	return &out, err
}

func (h *HTTPBackend) SetStreamChoice(choice map[string]any) (*StreamSettings, error) {
	var out StreamSettings
	err := h.call("PUT", "/stream-settings", choice, &out)
	return &out, err
}

func (d *DemoBackend) StreamSettings() (*StreamSettings, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return &StreamSettings{Client: normClient(d.client), Host: normHost(d.host)}, nil
}

func (d *DemoBackend) SetStreamChoice(choice map[string]any) (*StreamSettings, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if c, ok := choice["client"].(string); ok {
		d.client = normClient(c)
	}
	if h, ok := choice["host"].(string); ok {
		d.host = normHost(h)
	}
	return &StreamSettings{Client: normClient(d.client), Host: normHost(d.host)}, nil
}

// normClient: anything but "nightjar" means Moonlight (an older backend has no setting).
func normClient(c string) string {
	if c == clientNightjar {
		return clientNightjar
	}
	return clientMoonlight
}

// normHost: anything but "rubylight" means Sunshine.
func normHost(h string) string {
	if h == hostRubylight {
		return hostRubylight
	}
	return hostSunshine
}

func hostName(h string) string {
	if h == hostRubylight {
		return "Rubylight"
	}
	return "Sunshine"
}

func (m *model) usingNightjar() bool { return normClient(m.cfg.Client) == clientNightjar }

func clientName(c string) string {
	if c == clientNightjar {
		return "Nightjar"
	}
	return "Moonlight"
}

// cmdClient asks GGGH which app you play on, so the web app and this one agree.
func (m *model) cmdClient() tea.Cmd {
	be := m.be
	return func() tea.Msg {
		s, err := be.StreamSettings()
		if err != nil {
			return clientMsg{err: err}
		}
		return clientMsg{client: s.Client, host: s.Host, note: comboNote(s.Current)}
	}
}

func comboNote(c *streamCombo) string {
	if c == nil {
		return ""
	}
	return c.Note
}

func (m *model) onClient(msg clientMsg) tea.Cmd {
	if msg.err != nil { // an older backend has no such setting: keep what is saved here
		return nil
	}
	changed := false
	if c := normClient(msg.client); c != normClient(m.cfg.Client) {
		m.cfg.Client, changed = c, true
	}
	if msg.host != "" { // an older backend sends no host: keep what is saved here
		if h := normHost(msg.host); h != normHost(m.cfg.Host) {
			m.cfg.Host, changed = h, true
		}
	}
	if changed {
		_ = saveConfig(m.cfg)
	}
	return nil
}

// pairingNote is the one line shown after a choice: the pairing now selected and what to expect from it.
func (m *model) pairingNote() string {
	host, client := normHost(m.cfg.Host), normClient(m.cfg.Client)
	line := hostName(host) + " + " + clientName(client)
	switch {
	case host == hostRubylight && client == clientMoonlight:
		return line + ": works on your own PCs from the same network; a cloud machine can't pair this way. (N: Nightjar)"
	case host == hostRubylight:
		return line + ": the pairing Rubylight is built for. Cloud Rubylight is a Google-only preview."
	default:
		return line + "."
	}
}

// toggleClient: "N" switches between Moonlight and Nightjar, here and on your GGGH account.
func (m *model) toggleClient() tea.Cmd {
	next := clientNightjar
	if m.usingNightjar() {
		next = clientMoonlight
	}
	m.cfg.Client = next
	_ = saveConfig(m.cfg)
	m.setNotice("You play on "+clientName(next)+". "+m.pairingNote(), false)
	return m.saveChoice(map[string]any{"client": next})
}

// toggleHost: "W" switches the software chosen for NEW machines and PCs (Sunshine or Rubylight). Machines that exist keep theirs.
func (m *model) toggleHost() tea.Cmd {
	next := hostRubylight
	if normHost(m.cfg.Host) == hostRubylight {
		next = hostSunshine
	}
	m.cfg.Host = next
	_ = saveConfig(m.cfg)
	m.setNotice("New machines use "+hostName(next)+". "+m.pairingNote(), false)
	return m.saveChoice(map[string]any{"host": next})
}

// toggleAway: "A": reach your own PCs at their internet address (you are away from home) or their home-network one.
func (m *model) toggleAway() tea.Cmd {
	m.cfg.Away = !m.cfg.Away
	_ = saveConfig(m.cfg)
	if m.cfg.Away {
		m.setNotice("Away: your PCs are reached at their internet address (Moonlight commands, pairing, the launcher). In Nightjar, add each PC at that address too.", false)
	} else {
		m.setNotice("Home: your PCs are reached at their home-network address.", false)
	}
	return nil
}

func (m *model) saveChoice(choice map[string]any) tea.Cmd {
	be := m.be
	return func() tea.Msg {
		s, err := be.SetStreamChoice(choice)
		if err != nil {
			return clientMsg{err: err}
		}
		return clientMsg{client: s.Client, host: s.Host, note: comboNote(s.Current)}
	}
}

// nightjarBase: the command that starts Nightjar on this computer (nil when it isn't installed).
func nightjarBase() []string {
	if p, err := exec.LookPath("nightjar"); err == nil {
		return []string{p}
	}
	if runtime.GOOS == "darwin" && !skipFixedAppPaths {
		// Run the program inside the app itself, not `open -a`: open returns at once (so the launcher
		// thinks the stream is over and puts the screens back) and drops the arguments if Nightjar is already running.
		home, _ := os.UserHomeDir()
		for _, p := range []string{"/Applications/Nightjar.app/Contents/MacOS/nightjar", filepath.Join(home, "Applications/Nightjar.app/Contents/MacOS/nightjar")} {
			if st, err := os.Stat(p); err == nil && !st.IsDir() {
				return []string{p}
			}
		}
	}
	return nil
}

func nightjarStreamArgs(pc, app string) []string {
	return []string{"--host", nightjarHostName(pc), "--app", app, "--quit-on-exit"}
}

// pcNames: GGGH's name for each of your own PCs -> the name Windows gives it (what Nightjar saves it under when it pairs).
var (
	pcNamesMu sync.Mutex
	pcNames   = map[string]string{}
	njNames   = map[string]njName{} // looked-up Nightjar names, kept for a short while (the launcher redraws often)
)

type njName struct {
	name string
	at   time.Time
}

func rememberPCNames(l []LocalMachine) {
	pcNamesMu.Lock()
	defer pcNamesMu.Unlock()
	for _, p := range l {
		if h, _ := p.Status["host"].(string); h != "" {
			pcNames[p.Name] = h
		}
	}
}

// nightjarHostName: the name to give `nightjar --host`. Nightjar only knows a PC by the name it saved at pairing
// (for your own PC, its Windows name, e.g. "GintsBeast"), not by what you call it in GGGH ("Big Gaming PC").
// Match the GGGH name, then the PC's own name, against Nightjar's saved PCs, ignoring case; else use the name as given.
func nightjarHostName(pc string) string {
	base := nightjarBase()
	if base == nil {
		return pc
	}
	pcNamesMu.Lock()
	own := pcNames[pc]
	if c, ok := njNames[pc]; ok && time.Since(c.at) < 30*time.Second {
		pcNamesMu.Unlock()
		return c.name
	}
	pcNamesMu.Unlock()
	found := pc
	defer func() {
		pcNamesMu.Lock()
		njNames[pc] = njName{found, time.Now()}
		pcNamesMu.Unlock()
	}()
	out, err := exec.Command(base[0], append(append([]string{}, base[1:]...), "json", "hosts")...).Output()
	if err != nil {
		return pc
	}
	var res struct {
		Hosts []struct {
			Name  string `json:"name"`
			State string `json:"state"`
		} `json:"hosts"`
	}
	if json.Unmarshal(out, &res) != nil {
		return pc
	}
	for _, want := range []string{pc, own} {
		if want == "" {
			continue
		}
		for _, h := range res.Hosts {
			if h.State != "unpaired" && strings.EqualFold(h.Name, want) {
				found = h.Name
				return found
			}
		}
	}
	return pc
}

func (m *model) nightjarApp() string {
	if m.cfg.Moonlight.App != "" {
		return m.cfg.Moonlight.App
	}
	return "Desktop"
}

// localHosts reads what the agent reports about the streaming software on a PC: what is installed, which one is on.
func localHosts(lp *LocalMachine) (installed []string, active string, rubylightPort int) {
	h, _ := lp.Status["hosts"].(map[string]any)
	if h == nil {
		return nil, "", 0
	}
	if l, ok := h["installed"].([]any); ok {
		for _, x := range l {
			if v, ok := x.(string); ok {
				installed = append(installed, v)
			}
		}
	}
	active, _ = h["active"].(string)
	if f, ok := h["rubylightPort"].(float64); ok {
		rubylightPort = int(f)
	}
	return
}

// adminPort: where the active host's admin page is on that PC (Rubylight beside Sunshine has its own port).
func adminPort(lp *LocalMachine) int {
	if _, active, rp := localHosts(lp); active == hostRubylight && rp > 0 {
		return rp + 1
	}
	return 47990
}

// switchHost: "T" on one of your own PCs that has both Sunshine and Rubylight: turn the other one on (the agent does it).
func (m *model) switchHost(lp *LocalMachine) tea.Cmd {
	if !lp.Online {
		m.setNotice(lp.Name+" is offline.", true)
		return nil
	}
	installed, active, _ := localHosts(lp)
	if len(installed) < 2 {
		m.setNotice("Only one streaming host is on "+lp.Name+", so there is nothing to switch. Web app: the PC's Settings, Install Rubylight, keep Sunshine.", true)
		return nil
	}
	target := hostRubylight
	if active == hostRubylight {
		target = hostSunshine
	}
	be, id, name := m.be, lp.ID, lp.Name
	return m.confirm("Switch "+name+" to "+hostName(target)+"?",
		hostName(active)+" is stopped and "+hostName(target)+" starts; only one runs at a time. A stream in progress ends. If "+hostName(target)+" doesn't come up, "+hostName(active)+" is started again.", false,
		func(m *model, _ string) tea.Cmd {
			m.setNotice("Asking "+name+" to switch to "+hostName(target)+"…", false)
			return func() tea.Msg {
				ok, msg, err := be.LocalCommand(id, "host-switch", map[string]any{"host": target, "force": true}, 90)
				if err != nil {
					return moonlightDoneMsg{"Switch host", "", err}
				}
				if !ok {
					return moonlightDoneMsg{"Switch host", msg, fmt.Errorf("the PC said no")}
				}
				return screensBackMsg{name, msg}
			}
		})
}

// switchCloudHost: "T" on a cloud machine built with both hosts: the machine turns the other one on (about a minute).
func (m *model) switchCloudHost(s *Machine) tea.Cmd {
	if s == nil {
		return nil
	}
	if !s.StreamHostsBoth {
		m.setNotice("This machine has one streaming host, so there is nothing to switch. Launch a Google Cloud machine with both (web app, or key W set to Rubylight).", true)
		return nil
	}
	if s.Status != "running" && s.Status != "stopped" {
		m.setNotice("The machine must be running or stopped to switch its streaming host.", true)
		return nil
	}
	active := normHost(s.StreamHost)
	target := hostRubylight
	if active == hostRubylight {
		target = hostSunshine
	}
	be, id, name := m.be, s.ID, s.Name()
	body := hostName(active) + " stops and " + hostName(target) + " starts (about a minute); a stream in progress ends. If " + hostName(target) + " doesn't answer, the machine goes back to " + hostName(active) + " by itself."
	if s.Status == "stopped" {
		body = hostName(target) + " will be used when the machine next starts."
	}
	return m.confirm("Switch "+name+" to "+hostName(target)+"?", body, false, func(m *model, _ string) tea.Cmd {
		m.setNotice("Telling "+name+" to use "+hostName(target)+"…", false)
		return func() tea.Msg {
			applies, err := be.SwitchStreamHost(id, target)
			if err != nil {
				return moonlightDoneMsg{"Switch host", "", err}
			}
			when := "within about a minute"
			if applies != "soon" {
				when = "at its next start"
			}
			return screensBackMsg{name, hostName(target) + " " + when + "."}
		}
	})
}

// comboText: how well this machine's software works with the app chosen (short; the web has the long notes).
func comboText(host, client string) string {
	switch {
	case host == hostRubylight && client == clientMoonlight:
		return "limited: Moonlight can pair only on the same network (Nightjar pairs anywhere)"
	case host == hostRubylight:
		return "the pairing Rubylight is built for"
	case client == clientNightjar:
		return "should work (not tried with a real stream)"
	}
	return ""
}

func hostSwitchHint(local bool) string {
	if local {
		return "Web app: this PC's Settings, Install Rubylight on this PC."
	}
	return "Pick the software when you launch a machine (key W sets the default)."
}

// clientBase / clientArgs: the program and arguments for the app you play on (the launcher serves both).
func (m *model) clientBase() []string {
	if m.usingNightjar() {
		return nightjarBase()
	}
	return moonlightBase()
}

func (m *model) clientArgs(name, host, app string, st mlSettings) []string {
	if m.usingNightjar() {
		return nightjarStreamArgs(name, app)
	}
	return streamArgs(host, app, st)
}

func (m *model) installClient() tea.Cmd {
	if m.usingNightjar() {
		return m.installNightjar()
	}
	return m.installMoonlight("")
}

// installNightjar offers the Homebrew install (macOS) or says where to get Nightjar.
func (m *model) installNightjar() tea.Cmd {
	if _, err := exec.LookPath("brew"); err == nil && runtime.GOOS == "darwin" {
		return m.confirm("Nightjar isn't installed on this Mac", "Install it now with Homebrew (brew install --cask ramazankara/tap/nightjar)? macOS asks once before the first start: System Settings → Privacy & Security → Open Anyway.", false,
			func(m *model, _ string) tea.Cmd {
				if m.demo {
					m.setNotice("Demo: would run brew install --cask ramazankara/tap/nightjar.", false)
					return nil
				}
				return tea.ExecProcess(exec.Command("brew", "install", "--cask", "ramazankara/tap/nightjar"), func(err error) tea.Msg { return brewDoneMsg{err} })
			})
	}
	m.prompt = &prompt{kind: pInfo, title: "Nightjar isn't installed",
		body: "Get it from https://github.com/RamazanKara/nightjar/releases/latest (macOS: brew install --cask ramazankara/tap/nightjar; Linux: flatpak install --user --from https://ramazankara.github.io/nightjar/flatpak/nightjar.flatpakref). Then press the key again."}
	return nil
}

var fourDigits = regexp.MustCompile(`^[0-9]{4}$`)

// askNightjarPin: Nightjar shows a PIN while it waits; you type it here and `send` gives it to GGGH,
// which enters it on the machine's streaming host (it keeps trying for 3 minutes).
func (m *model) askNightjarPin(address string, send func(m *model, pin string) tea.Cmd) tea.Cmd {
	if nightjarBase() == nil && !m.demo {
		return m.installNightjar()
	}
	ti := textinput.New()
	ti.CharLimit = 4
	ti.Placeholder = "1234"
	ti.Focus()
	where := address
	if where == "" {
		where = "the machine's address"
	}
	m.prompt = &prompt{kind: pInput, title: "Pair Nightjar: the PIN it shows",
		body: "In Nightjar choose Add PC, enter " + where + ", then Pair. Nightjar shows a 4-digit PIN: type it here.", ti: ti,
		run: func(m *model, v string) tea.Cmd {
			v = strings.TrimSpace(v)
			if !fourDigits.MatchString(v) {
				m.setNotice("The PIN is four digits.", true)
				return nil
			}
			return send(m, v)
		}}
	return nil
}

// pairCloud: "p" on a cloud machine.
func (m *model) pairCloud(s *Machine) tea.Cmd {
	if !m.usingNightjar() {
		return m.cmdAct(s.ID, "pair", "Pair", nil)
	}
	id, addr := s.ID, m.streamHost(s)
	return m.askNightjarPin(addr, func(m *model, pin string) tea.Cmd {
		return m.cmdAct(id, "pair", "Pair", map[string]any{"pin": pin})
	})
}

// pairLocalNightjar: "p" on one of your own PCs: the PC's agent enters the PIN into its streaming host.
func (m *model) pairLocalNightjar(p *LocalMachine) tea.Cmd {
	id, name := p.ID, p.Name
	return m.askNightjarPin(m.localAddr(p), func(m *model, pin string) tea.Cmd {
		m.setNotice("Entering the PIN on "+name+"… (up to 3 minutes). Start pairing in Nightjar now if you haven't.", false)
		be := m.be
		return func() tea.Msg {
			ok, msg, err := be.LocalCommand(id, "sunshine-pin", map[string]any{"pin": pin, "name": "GGGH"}, 180)
			if err == nil && !ok {
				err = errors.New(msg)
			}
			return moonlightDoneMsg{"Pair", msg, err}
		}
	})
}

// nightjarStreamCommand is what you would paste into a terminal.
func (m *model) nightjarStreamCommand(pc string) string {
	return commandLine(nightjarBase(), nightjarStreamArgs(pc, m.nightjarApp()))
}

// startNightjar: "m": start the stream from the PC saved and paired in Nightjar.
func (m *model) startNightjar(pc string) tea.Cmd {
	base := nightjarBase()
	if base == nil && !m.demo {
		return m.installNightjar()
	}
	cmd := m.nightjarStreamCommand(pc)
	return m.confirm("Start Nightjar for "+pc+"?",
		"Runs this (the PC must be saved and paired in Nightjar, under the same name; quality is set in Nightjar's settings):\n\n"+cmd+"\n\n(n copies it instead.)", false,
		func(m *model, _ string) tea.Cmd {
			if m.demo {
				m.setNotice("Demo: would run "+cmd, false)
				return nil
			}
			c := exec.Command(base[0], append(append([]string{}, base[1:]...), nightjarStreamArgs(pc, m.nightjarApp())...)...)
			if err := c.Start(); err != nil {
				m.setNotice("Nightjar did not start: "+err.Error(), true)
				return nil
			}
			go func() { _ = c.Wait() }()
			m.setNotice(fmt.Sprintf("Nightjar is starting %s (%s).", pc, m.nightjarApp()), false)
			return nil
		})
}

func (m *model) copyNightjarCommand(pc string) {
	copyText(m.nightjarStreamCommand(pc))
	m.setNotice("Nightjar command copied. Paste it in a terminal.", false)
}

// hostBadge: which streaming software runs on a machine, as a bold pill (Sunshine amber with a sun, Rubylight ruby with a gem).
func hostBadge(host string) string {
	if host == hostRubylight {
		return pill("◆ RUBYLIGHT", rgb{251, 58, 99})
	}
	return pill("☀ SUNSHINE", rgb{251, 191, 36})
}

// hostGlyph: the same, as one coloured symbol for list rows.
func hostGlyph(host string) string {
	if host == hostRubylight {
		return lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color("#fb3a63")).Render("◆")
	}
	return lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color("#fbbf24")).Render("☀")
}

// localActiveHost: the software running on one of your PCs (the agent's active host; else what GGGH has on record).
func localActiveHost(lp *LocalMachine) string {
	if _, active, _ := localHosts(lp); active != "" {
		return normHost(active)
	}
	return normHost(lp.StreamHost)
}
