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
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strings"

	"github.com/charmbracelet/bubbles/textinput"
	tea "github.com/charmbracelet/bubbletea"
)

const (
	clientMoonlight = "moonlight"
	clientNightjar  = "nightjar"
)

// StreamSettings is what GGGH keeps for the account: which app you play on.
type StreamSettings struct {
	Client string `json:"client"`
}

type clientMsg struct {
	client string
	err    error
}

func (h *HTTPBackend) StreamSettings() (*StreamSettings, error) {
	var out StreamSettings
	err := h.call("GET", "/stream-settings", nil, &out)
	return &out, err
}

func (h *HTTPBackend) SetStreamClient(client string) (*StreamSettings, error) {
	var out StreamSettings
	err := h.call("PUT", "/stream-settings", map[string]any{"client": client}, &out)
	return &out, err
}

func (d *DemoBackend) StreamSettings() (*StreamSettings, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	return &StreamSettings{Client: normClient(d.client)}, nil
}

func (d *DemoBackend) SetStreamClient(client string) (*StreamSettings, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.client = normClient(client)
	return &StreamSettings{Client: d.client}, nil
}

// normClient: anything but "nightjar" means Moonlight (an older backend has no setting).
func normClient(c string) string {
	if c == clientNightjar {
		return clientNightjar
	}
	return clientMoonlight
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
		return clientMsg{client: s.Client}
	}
}

func (m *model) onClient(msg clientMsg) tea.Cmd {
	if msg.err != nil { // an older backend has no such setting: keep what is saved here
		return nil
	}
	if c := normClient(msg.client); c != normClient(m.cfg.Client) {
		m.cfg.Client = c
		_ = saveConfig(m.cfg)
	}
	return nil
}

// toggleClient: "N" switches between Moonlight and Nightjar, here and on your GGGH account.
func (m *model) toggleClient() tea.Cmd {
	next := clientNightjar
	if m.usingNightjar() {
		next = clientMoonlight
	}
	m.cfg.Client = next
	_ = saveConfig(m.cfg)
	m.setNotice("You play on "+clientName(next)+" now. (N switches back.)", false)
	be := m.be
	return func() tea.Msg {
		_, err := be.SetStreamClient(next)
		return clientMsg{client: next, err: err}
	}
}

// nightjarBase: the command that starts Nightjar on this computer (nil when it isn't installed).
func nightjarBase() []string {
	if p, err := exec.LookPath("nightjar"); err == nil {
		return []string{p}
	}
	if runtime.GOOS == "darwin" && !skipFixedAppPaths {
		for _, p := range []string{"/Applications/Nightjar.app"} {
			if st, err := os.Stat(p); err == nil && st.IsDir() {
				return []string{"open", "-a", "Nightjar", "--args"}
			}
		}
	}
	return nil
}

func nightjarStreamArgs(pc, app string) []string {
	return []string{"--host", pc, "--app", app, "--quit-on-exit"}
}

func (m *model) nightjarApp() string {
	if m.cfg.Moonlight.App != "" {
		return m.cfg.Moonlight.App
	}
	return "Desktop"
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
	return m.askNightjarPin(localHost(p), func(m *model, pin string) tea.Cmd {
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
