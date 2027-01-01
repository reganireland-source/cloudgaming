package main

import (
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/charmbracelet/bubbles/viewport"
	"github.com/charmbracelet/lipgloss"
	"github.com/charmbracelet/x/ansi"
)

func placeCenter(s string, w, h int) string {
	return lipgloss.Place(w, h, lipgloss.Center, lipgloss.Center, s)
}

func (m *model) View() string {
	if m.quitting {
		return ""
	}
	if !m.authed {
		return m.loginView()
	}
	bodyH := m.bodyHeight()
	var body string
	switch {
	case m.prompt != nil:
		body = placeCenter(m.promptView(), m.w, bodyH)
	case m.ml != nil:
		body = placeCenter(m.mlView(), m.w, bodyH)
	case m.help:
		body = placeCenter(m.helpView(), m.w, bodyH)
	default:
		switch m.screen {
		case scrDashboard:
			body = m.dashboardView(m.w, bodyH)
		case scrMachines:
			body = m.machinesView(m.w, bodyH)
		case scrPerf:
			body = m.perfView(m.w, bodyH)
		case scrActivity:
			body = m.activityView(m.w, bodyH)
		case scrCosts:
			m.cvp.Width, m.cvp.Height = m.w, bodyH
			m.cvp.SetContent(m.costsContent(m.w - 2))
			body = withMoreHint(m.cvp)
		case scrRegions:
			body = m.regionsView(m.w, bodyH)
		case scrInfra:
			body = m.infraView(m.w, bodyH)
		case scrWizard:
			body = m.wizardView(m.w, bodyH)
		}
	}
	// exactly bodyH lines so the footer stays at the bottom
	lines := strings.Split(body, "\n")
	if len(lines) > bodyH {
		lines = lines[:bodyH]
	}
	for len(lines) < bodyH {
		lines = append(lines, "")
	}
	for i := range lines { // never wider than the terminal
		lines[i] = ansi.Truncate(lines[i], m.w, "")
	}
	return m.header() + "\n" + strings.Join(lines, "\n") + "\n" + strings.Join(m.footerLines(), "\n")
}

// ---- header / footer ---------------------------------------------------------------------

func light(name string, svc Svc, known bool) string {
	switch {
	case !known:
		return sDim.Render("○ " + name)
	case svc.Connected:
		return sGood.Render("●") + " " + sDim.Render(name)
	}
	return sBad.Render("●") + " " + sDim.Render(name)
}

func (m *model) header() string {
	var lights []string
	st := m.status
	if st != nil {
		lights = append(lights, light("API", st.Backend, true), light("DB", st.Database, true), sDim.Render("│"))
		for _, k := range []string{"aws", "azure", "gcp", "oracle"} {
			s, ok := st.Providers[k]
			lights = append(lights, light(strings.ToUpper(k), s, ok))
		}
	} else {
		lights = append(lights, sDim.Render("○ checking…"))
	}
	left := gradientText("GGGH", gCyan, gViol, true) + "  " + strings.Join(lights, "  ")
	right := ""
	if sp := m.spend; sp != nil {
		full := sDim.Render("TODAY ") + sText.Render(money(sp.Today.Usd)) + sDim.Render("  WTD ") + sText.Render(money(sp.WeekToDate.Usd)) + sDim.Render("  MTD ") + sText.Render(money(sp.MonthToDate.Usd))
		if sp.ProjectedMonthUsd > 0 {
			full += sDim.Render("  →  ") + sText.Render(money(sp.ProjectedMonthUsd))
		}
		if sp.ProjectedMonthUsd > 0 {
			full = sDim.Render("TODAY ") + sText.Render(money(sp.Today.Usd)) + sDim.Render("  WTD ") + sText.Render(money(sp.WeekToDate.Usd)) + sDim.Render("  MTD ") + sText.Render(money(sp.MonthToDate.Usd)) + " " +
				gauge(sp.MonthToDate.Usd, sp.ProjectedMonthUsd, 10) + sDim.Render(" of ") + sText.Render(money(sp.ProjectedMonthUsd)) + sDim.Render(" projected")
		}
		short := sDim.Render("MTD ") + sText.Render(money(sp.MonthToDate.Usd))
		switch {
		case lipgloss.Width(left)+2+lipgloss.Width(full) <= m.w:
			right = full
		case lipgloss.Width(left)+2+lipgloss.Width(short) <= m.w:
			right = short
		}
	}
	if m.demo && lipgloss.Width(left)+lipgloss.Width(right)+8 <= m.w {
		right = sWarn.Render("DEMO ") + right
	}
	gap := m.w - lipgloss.Width(left) - lipgloss.Width(right)
	if gap < 1 {
		gap = 1
	}
	line1 := left + strings.Repeat(" ", gap) + right

	tab := func(n, label string, on bool) string {
		if on {
			return pill(n+" "+label, gCyan) + " "
		}
		return sDim.Render(" "+n+" ") + sText.Render(label) + " "
	}
	costsLabel, regionsLabel, mapLabel := "Costs & billing", "Regions & quotas", "Infrastructure Map"
	if m.w < 120 {
		costsLabel, regionsLabel = "Costs", "Regions"
	}
	if m.w < 150 {
		mapLabel = "Map"
	}
	dashLabel, perfLabel := "Dashboard", "Performance"
	if m.w < 100 {
		dashLabel, perfLabel = "Dash", "Perf"
	}
	line2 := tab("1", dashLabel, m.screen == scrDashboard) + tab("2", "Machines", m.screen == scrMachines) + tab("3", perfLabel, m.screen == scrPerf) +
		tab("4", "Activity", m.screen == scrActivity) + tab("5", costsLabel, m.screen == scrCosts) + tab("6", regionsLabel, m.screen == scrRegions) + tab("7", mapLabel, m.screen == scrInfra)
	if m.screen == scrWizard {
		line2 += pill("n New machine", gViol)
	}
	rule := sDim.Render(strings.Repeat("─", m.w))
	return line1 + "\n" + ansi.Truncate(line2, m.w, "") + "\n" + rule
}

// footerLines: a rule, one line for notices and errors, then EVERY shortcut that works
// right now, wrapped to the terminal width.
func (m *model) footerLines() []string {
	rule := sDim.Render(strings.Repeat("─", m.w))
	var msg string
	switch {
	case m.notice != "":
		st := sGood
		if m.noticeBad {
			st = sBad
		}
		msg = st.Render(truncate(m.notice, m.w))
	case m.err != "":
		msg = sBad.Render(truncate("✖ "+m.err, m.w))
	}
	out := []string{rule, msg}
	return append(out, wrapHints(m.hintPairs(), m.w)...)
}

// wrapHints lays "key label" pairs out in as many lines as the width needs.
func wrapHints(pairs [][2]string, w int) []string {
	var lines []string
	cur := ""
	for _, p := range pairs {
		item := keyCap(p[0]) + " " + sDim.Render(p[1])
		if cur != "" && lipgloss.Width(cur)+2+lipgloss.Width(item) > w {
			lines = append(lines, cur)
			cur = ""
		}
		if cur != "" {
			cur += "  "
		}
		cur += item
	}
	if cur != "" {
		lines = append(lines, cur)
	}
	return lines
}

func (m *model) hintPairs() [][2]string {
	global := [][2]string{{"1-7", "screens"}, {"n", "new machine"}, {"P", "make this a local PC"}, {"W", "streaming software"}, {"N", "play app"}, {"A", "home / away address"}, {"ctrl+r", "refresh"}, {"?", "help"}, {"L", "sign out"}, {"q", "quit"}}
	switch {
	case m.prompt != nil:
		switch m.prompt.kind {
		case pInput:
			return [][2]string{{"enter", "save"}, {"esc", "cancel"}}
		case pInfo:
			return [][2]string{{"enter", "close"}}

		}
		return [][2]string{{"y", "yes"}, {"n / esc", "no"}}
	case m.ml != nil:
		return [][2]string{{"↑↓", "option"}, {"←→", "change it"}, {"enter", "start streaming"}, {"c", "copy command"}, {"p", "pair first"}, {"esc", "close"}}
	case m.help:
		return [][2]string{{"any key", "close"}}
	case m.screen == scrWizard && m.wiz != nil:
		return m.wizardHints()
	case m.screen == scrMachines && m.selectedLocal() != nil:
		return append([][2]string{{"↑↓", "machine"}, {"m", "Moonlight launcher"}, {"M", "copy stream command"}, {"S", "stream log"}, {"p", "pair Moonlight"}, {"X", "screens back on"}, {"T", "switch Sunshine/Rubylight"}, {"V", "virtual display setup"}, {"o", "open Sunshine"}, {"C", "copy IP"}, {"w", "window"}, {"J K", "scroll"}, {"f", "show/hide failed"}, {"r", "refresh"}}, global...)
	case m.screen == scrMachines:
		s := m.selected()
		p := [][2]string{{"↑↓", "machine"}, {"←→", "tab"}, {"f", "show/hide failed"}}
		if s != nil {
			switch {
			case s.Busy():
				p = append(p, [2]string{"e", "rename"}, [2]string{"w", "window"}, [2]string{"J K", "scroll"})
			case s.Status == "running":
				p = append(p, [2]string{"x", "stop"}, [2]string{"z", "shelve"}, [2]string{"p", "pair Moonlight"}, [2]string{"m", "Moonlight launcher"}, [2]string{"M", "copy stream command"}, [2]string{"S", "stream log"}, [2]string{"e", "rename"},
					[2]string{"u", "update script"}, [2]string{"U", "update+restart"}, [2]string{"R", "resume setup"}, [2]string{"$", "spot/on-demand"},
					[2]string{"y", "sync"}, [2]string{"D", "delete"}, [2]string{"w", "window"}, [2]string{"c", "copy password"}, [2]string{"v", "show password"},
					[2]string{"C", "copy IP"}, [2]string{"o", "open Sunshine"}, [2]string{"J K", "scroll"})
				if s.StreamHostsBoth {
					p = append(p, [2]string{"T", "switch Sunshine/Rubylight"})
				}
			case s.Status == "stopped":
				p = append(p, [2]string{"s", "start"}, [2]string{"z", "shelve"}, [2]string{"e", "rename"}, [2]string{"$", "spot/on-demand"},
					[2]string{"R", "resume setup"}, [2]string{"y", "sync"}, [2]string{"D", "delete"}, [2]string{"C", "copy IP"}, [2]string{"J K", "scroll"})
			case s.Status == "shelved":
				p = append(p, [2]string{"r", "restore"}, [2]string{"e", "rename"}, [2]string{"$", "spot/on-demand"}, [2]string{"D", "delete"})
			default:
				p = append(p, [2]string{"e", "rename"}, [2]string{"y", "sync"}, [2]string{"D", "delete"})
			}
		}
		return append(p, global...)
	case m.screen == scrActivity:
		if m.opv != nil {
			return [][2]string{{"↑↓", "scroll"}, {"pgup pgdn", "page"}, {"G", "latest"}, {"esc", "back to list"}, {"2", "machines"}, {"ctrl+c", "quit"}}
		}
		return append([][2]string{{"↑↓", "choose"}, {"enter", "open log"}, {"r", "refresh"}}, global...)
	case m.screen == scrCosts:
		return append([][2]string{{"↑↓ J K", "scroll"}, {"r", "reload"}, {"R", "ask clouds for fresh bills"}}, global...)
	case m.screen == scrRegions:
		return append([][2]string{{"←→", "cloud"}, {"↑↓", "region"}, {"f", "ready only / all"}, {"[ ]", "choose quota"}, {"a", "ask the cloud for more"}, {"c", "copy fix command"}, {"o", "open console"}, {"J K", "scroll"}, {"r", "reload"}, {"R", "re-check live"}}, global...)
	case m.screen == scrInfra:
		return append([][2]string{{"↑↓", "region"}, {"c", "cloud filter"}, {"a", "regions you could use"}, {"enter", "machines"}, {"J K", "scroll"}, {"r", "ask the clouds now"}}, global...)
	case m.screen == scrDashboard:
		return append([][2]string{{"↑↓ J K", "scroll"}, {"r", "refresh"}}, global...)
	case m.screen == scrPerf:
		return append([][2]string{{"↑↓", "machine"}, {"enter", "open on Machines"}, {"w", "window"}, {"J K", "scroll"}, {"r", "refresh"}}, global...)
	}
	return global
}

func (m *model) wizardHints() [][2]string {
	w := m.wiz
	base := [][2]string{{"enter", "next"}, {"esc", "back"}}
	if w.opts == nil {
		return [][2]string{{"esc", "cancel"}}
	}
	switch w.step {
	case stPurpose:
		return [][2]string{{"↑↓", "choose"}, {"enter", "next"}, {"esc", "cancel"}}
	case stSize:
		return [][2]string{{"↑↓", "choose"}, {"1 2 3", "light / standard / heavy"}, {"enter", "next"}, {"esc", "back"}}
	case stOptions:
		return [][2]string{{"↑↓ tab", "field"}, {"space", "toggle spot"}, {"← →", "auto-stop"}, {"enter", "next"}, {"esc", "back"}}
	case stExtras:
		return [][2]string{{"↑↓", "choose"}, {"space", "tick / untick"}, {"enter", "next"}, {"esc", "back"}}
	case stReview:
		return [][2]string{{"enter", "LAUNCH"}, {"esc", "back"}}
	}
	return append([][2]string{{"↑↓", "choose"}}, base...)
}

// ---- machines ----------------------------------------------------------------------------

func machineRow(x Machine, selected bool, w int) string {
	l1 := truncate(x.Name(), w-2)
	l2 := statusPill(x.Status) + sDim.Render(fmt.Sprintf(" %s · %s/h", x.Provider, money(x.CostPerHour)))
	if x.Status == "running" || x.Status == "starting" {
		l2 += " " + hostGlyph(normHost(x.StreamHost))
	}
	if x.Spot {
		l2 += " " + lipgloss.NewStyle().Foreground(cAmber).Render("spot")
	}
	bar := lipgloss.NewStyle().Foreground(gCyan.color()).Render("▌")
	if selected {
		return bar + " " + lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color("#ffffff")).Render(l1) + "\n" + bar + " " + l2
	}
	return "  " + sText.Render(l1) + "\n  " + l2
}

func (m *model) machinesView(w, h int) string {
	if !m.loaded {
		return m.spin.View() + " loading your machines…"
	}
	if m.entries() == 0 {
		msg := sDim.Render("No machines yet.") + "\n\n" + sDim.Render("Press ") + sKey.Render("n") + sDim.Render(" to launch one: choose what it's for and GGGH picks the size and tools.")
		if m.failedCount > 0 {
			msg = sDim.Render(fmt.Sprintf("No working machines. %d failed machine%s hidden: press ", m.failedCount, plural(m.failedCount))) + sKey.Render("f") + sDim.Render(" to show them, or ") + sKey.Render("n") + sDim.Render(" to launch a new one.")
		}
		return msg
	}
	listW := 38
	wide := w >= 100
	title := fmt.Sprintf("MACHINES (%d)", m.entries())
	var note string
	switch {
	case m.failedCount > 0 && !m.showFailed:
		note = sDim.Render(fmt.Sprintf("%d failed hidden · f shows", m.failedCount))
	case m.failedCount > 0:
		note = sWarn.Render(fmt.Sprintf("incl. %d failed · f hides", m.failedCount))
	}
	s := m.selected()
	detail := func(dw, dh int) string {
		if p := m.selectedLocal(); p != nil {
			return m.localDetail(p, dw, dh)
		}
		return m.detailView(s, dw, dh)
	}
	if !wide {
		// stacked: a compact list on top (a few rows around the selection), the detail underneath
		rowsMax := 6
		start := 0
		if m.sel >= rowsMax {
			start = m.sel - rowsMax + 1
		}
		var rows []string
		for i := start; i < m.entries() && i < start+rowsMax; i++ {
			name, pl := m.entryShort(i)
			line := pad(truncate(name, 30), 30) + pl
			if i == m.sel {
				line = lipgloss.NewStyle().Foreground(gCyan.color()).Render("▌ ") + line
			} else {
				line = "  " + line
			}
			rows = append(rows, line)
		}
		if note != "" {
			rows = append(rows, note)
		}
		return strings.Join(rows, "\n") + "\n" + sDim.Render(strings.Repeat("─", w)) + "\n" + detail(w, h-len(rows)-1)
	}
	// wide: a scrolling list (two lines a machine) keeping the selection in view
	var list strings.Builder
	list.WriteString(sectionTitle(title) + "\n")
	if note != "" {
		list.WriteString(note + "\n")
	} else {
		list.WriteString("\n")
	}
	list.WriteString("\n")
	visible := (h - 6) / 2
	if visible < 1 {
		visible = 1
	}
	start := 0
	if m.sel >= visible {
		start = m.sel - visible + 1
	}
	for i := start; i < m.entries() && i < start+visible; i++ {
		list.WriteString(m.entryRow(i, i == m.sel, listW-4) + "\n")
	}
	if start+visible < m.entries() {
		list.WriteString(sDim.Render(fmt.Sprintf("  ▼ %d more", m.entries()-start-visible)))
	}
	left := panel.Width(listW - 2).Height(h - 2).Render(strings.TrimRight(list.String(), "\n"))
	right := detail(w-listW-1, h)
	return lipgloss.JoinHorizontal(lipgloss.Top, left, " ", right)
}

// entryShort / entryRow: list entries 0..len(machines)-1 are cloud machines, the rest are your own PCs.
func (m *model) entryShort(i int) (string, string) {
	if i < len(m.machines) {
		return m.machines[i].Name(), statusPill(m.machines[i].Status)
	}
	e := perfEntry{local: &m.local[i-len(m.machines)]}
	return e.name() + " (PC)", e.pill()
}

func (m *model) entryRow(i int, selected bool, w int) string {
	if i < len(m.machines) {
		return machineRow(m.machines[i], selected, w)
	}
	p := m.local[i-len(m.machines)]
	e := perfEntry{local: &p}
	l1 := truncate(p.Name, w-2)
	lp := p
	l2 := e.pill() + sDim.Render(" local PC ") + hostGlyph(localActiveHost(&lp))
	bar := lipgloss.NewStyle().Foreground(gCyan.color()).Render("▌")
	if selected {
		return bar + " " + lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color("#ffffff")).Render(l1) + "\n" + bar + " " + l2
	}
	return "  " + sText.Render(l1) + "\n  " + l2
}

// localDetail: one of your own PCs: what it is, then the same monitor the cloud machines get.
func (m *model) localDetail(p *LocalMachine, w, h int) string {
	e := perfEntry{local: p}
	head := sBold.Render(p.Name) + "  " + e.pill() + "  " + hostBadge(localActiveHost(p))
	info := []string{"Local PC"}
	if v := agentVersion(p.Status); v != "" {
		info = append(info, "agent v"+v) // early: the line is cut off at the right on narrow windows
	}
	if p.LanIP != "" {
		info = append(info, "LAN "+p.LanIP)
	}
	if ip, _ := p.Status["publicIp"].(string); ip != "" {
		info = append(info, "public "+ip)
	}
	// The agent's "sunshine" field is the service of whichever host is active, so name that host.
	if v, ok := p.Status["sunshine"].(string); ok {
		info = append(info, hostName(localActiveHost(p))+" "+strings.ToLower(v))
	}
	if v, ok := p.Status["link"].(string); ok {
		wired := "wired"
		if wv, ok := p.Status["wired"].(bool); ok && !wv {
			wired = "Wi-Fi"
		}
		info = append(info, wired+" "+v)
	}
	if d, ok := p.Status["display"].(map[string]any); ok {
		if mode, _ := d["mode"].(string); mode == "headless" {
			info = append(info, "screens: headless")
		} else {
			info = append(info, "screens: mirror")
		}
	}
	if p.DisplayMode != "" {
		info = append(info, "default mode "+p.DisplayMode)
	}
	if p.LastSeenAt != "" {
		info = append(info, "seen "+ago(p.LastSeenAt))
	}
	hd := head + "\n" + sDim.Render(truncate(strings.Join(info, " · "), w))
	m.vp.Width, m.vp.Height = w, h-3
	if m.vp.Height < 3 {
		m.vp.Height = 3
	}
	var body string
	if m.showSess {
		body = m.sessBody(p.ID, w-1)
	} else if !p.Online {
		body = sDim.Render("Offline: the GGGH agent on this PC is not reporting. Readings return when it is back.")
	} else {
		body = renderMonitor(m.localTele[p.ID], w-1, true, teleRanges[m.rangeIx].label)
	}
	m.vp.SetContent(body)
	return hd + "\n" + sDim.Render(strings.Repeat("─", w)) + "\n" + withMoreHint(m.vp)
}

// shapeFor: the catalog entry (GPU, vCPU, RAM) for a machine, when the launch options are loaded.
func (m *model) shapeFor(x *Machine) *Shape {
	if m.options == nil || x == nil {
		return nil
	}
	for i := range m.options.Providers {
		p := &m.options.Providers[i]
		if p.Provider != x.Provider {
			continue
		}
		for j := range p.Shapes {
			if p.Shapes[j].ID == x.InstanceType {
				return &p.Shapes[j]
			}
		}
	}
	return nil
}

// hardwareView: the selected machine's GPU, CPU, RAM and disk as four cards. Sizes come from the
// catalog; while it runs, gauges show how much of each is in use right now.
func (m *model) hardwareView(x *Machine, w int) string {
	sh := m.shapeFor(x)
	var lt *Sample
	if t := m.tele[x.ID]; t != nil && x.Status == "running" {
		lt = t.Latest
	}
	gpu := tile{title: "GPU", compact: true, value: "—", sub: "size not in the catalog"}
	cpu := tile{title: "CPU", compact: true, value: "—"}
	ram := tile{title: "Memory", compact: true, value: "—"}
	disk := tile{title: "Disk", compact: true, value: "—"}
	if sh != nil {
		gpu.value, gpu.sub = "NVIDIA "+sh.GPUModel, "one GPU"
		cpu.value, cpu.sub = fmt.Sprintf("%d vCPU", sh.VCPUs), "virtual cores"
		ram.value, ram.sub = fmt.Sprintf("%.0f GB", sh.MemoryGb), "RAM"
	}
	if x.DiskSizeGb > 0 {
		disk.value, disk.sub = fmt.Sprintf("%.0f GB", x.DiskSizeGb), "billed even when stopped"
		if x.Standing != nil {
			disk.sub = fmt.Sprintf("%s/month, even when stopped", money(x.Standing.DiskMonthly))
		}
	}
	if lt != nil {
		if vt, ok := lt.gnum("vt"); ok && vt > 0 {
			vu, _ := lt.gnum("vu")
			gpu.sub = fmt.Sprintf("%.0f GB VRAM · %.1f used", vt/1024, vu/1024)
			gpu.gaugeVal, gpu.gaugeMax = vu, vt
		}
		if len(lt.CC) == 2 {
			cpu.value = fmt.Sprintf("%.0f vCPU", lt.CC[1])
			if sh != nil && sh.VCPUs == int(lt.CC[1]) {
				cpu.value = fmt.Sprintf("%d vCPU", sh.VCPUs)
			}
			cpu.sub = fmt.Sprintf("%.0f%% busy · core %.0f%%", derefF(lt.C), lt.CC[0])
		} else if lt.C != nil {
			cpu.sub = fmt.Sprintf("%.0f%% busy", *lt.C)
		}
		if lt.C != nil {
			cpu.gaugeVal, cpu.gaugeMax = *lt.C, 100
		}
		if len(lt.M) == 2 && lt.M[1] > 0 {
			if sh == nil { // the catalog's size is what you bought; the OS reports a little less
				ram.value = fmt.Sprintf("%.0f GB", lt.M[1])
			}
			ram.sub = fmt.Sprintf("%.1f GB in use", lt.M[0])
			ram.gaugeVal, ram.gaugeMax = lt.M[0], lt.M[1]
		}
		if len(lt.D) == 2 && lt.D[1] > 0 {
			if x.DiskSizeGb == 0 {
				disk.value = fmt.Sprintf("%.0f GB", lt.D[1])
			}
			disk.sub = fmt.Sprintf("%.0f GB used (%.0f%%)", lt.D[0], lt.D[0]/lt.D[1]*100)
			disk.gaugeVal, disk.gaugeMax = lt.D[0], lt.D[1]
		}
	} else if x.Status != "running" {
		gpu.sub = x.Status
	}
	cols := 4
	if w < 90 {
		cols = 2
	}
	out := grid([]tile{gpu, cpu, ram, disk}, w, cols)
	if sh != nil && sh.BestFor != "" && sh.BestFor != "Demo size" {
		out += "\n" + sDim.Render(truncate("Built for: "+sh.BestFor, w))
	}
	return out
}

func derefF(p *float64) float64 {
	if p == nil {
		return 0
	}
	return *p
}

func (m *model) detailView(s *Machine, w, h int) string {
	if s == nil {
		return ""
	}
	var head []string
	title := lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color("#ffffff")).Render(s.Name()) + "  " + statusPill(s.Status)
	if s.Status == "running" || s.Status == "starting" || s.Status == "stopped" {
		title += "  " + hostBadge(normHost(s.StreamHost))
	}
	if s.Busy() {
		title += " " + m.spin.View()
	}
	head = append(head, title)
	sub := fmt.Sprintf("%s · %s · %s", providerLabel(s.Provider), s.Region, s.InstanceType)
	if s.Spot {
		sub += " · spot"
	}
	if s.DisplayDriver == "grid" {
		sub += " · big screen"
	}
	head = append(head, sDim.Render(truncate(sub, w)))
	l3 := fmt.Sprintf("%s/h", money(s.CostPerHour))
	if s.IP != "" {
		l3 = "IP " + s.IP + " · " + l3
	}
	if s.DiskSizeGb > 0 {
		l3 += fmt.Sprintf(" · disk %.0f GB", s.DiskSizeGb)
	}
	if s.Status == "running" && s.LastStarted != "" {
		l3 += " · started " + ago(s.LastStarted)
	}
	if s.Status == "stopped" && s.StoppedAt != "" {
		l3 += " · stopped " + ago(s.StoppedAt)
	}
	if s.Status == "shelved" && s.ShelvedAt != "" {
		l3 += " · shelved " + ago(s.ShelvedAt)
	}
	head = append(head, sDim.Render(truncate(l3, w)))
	if c := m.conn[s.ID]; s.Status == "running" && c != nil && !c.Setup.Ready { // "running" is not "ready to stream"
		line := "Not ready to stream yet: " + setupLine(c)
		if c.Setup.Starting {
			line = "Not ready to stream yet: booting"
		}
		head = append(head, sWarn.Render(truncate("▲ "+line, w)))
	}
	if m.h >= 34 {
		head = append(head, m.hardwareView(s, w))
	}
	if t := s.ErrorTitle(); t != "" && (s.Status == "failed" || s.Status == "stopped" || s.Status == "running") {
		head = append(head, sBad.Render("✖ "+truncate(t, w-2)))
	}
	var tabs []string
	for i, n := range tabNames {
		if detailTab(i) == m.detail {
			tabs = append(tabs, pill(n, gCyan))
		} else {
			tabs = append(tabs, sDim.Render(" "+n+" "))
		}
	}
	head = append(head, strings.Join(tabs, ""))
	hh := len(head) + 1
	m.vp.Width, m.vp.Height = w, h-hh
	if m.vp.Height < 3 {
		m.vp.Height = 3
	}
	m.vp.SetContent(m.detailContent(s, w-1))
	return strings.Join(head, "\n") + "\n" + withMoreHint(m.vp)
}

func (m *model) sessBody(id string, w int) string {
	r := m.sess[id]
	return sessionsView(r.list, r.err, w)
}

func (m *model) detailContent(s *Machine, w int) string {
	if m.showSess {
		return m.sessBody(s.ID, w)
	}
	switch m.detail {
	case tabMonitor:
		switch s.Status {
		case "running":
			if m.teleErr[s.ID] != "" {
				return sWarn.Render("Couldn't read telemetry: " + m.teleErr[s.ID])
			}
			return renderMonitor(m.tele[s.ID], w, false, teleRanges[m.rangeIx].label)
		case "stopped":
			return sDim.Render("Stopped. Press s to start it. The disk is still billed.")
		case "shelved":
			return sDim.Render("Shelved: only the snapshot is billed. Press r to restore it with your games.")
		case "failed":
			return sBad.Render("This machine failed to start.") + "\n" + sDim.Render("See the Activity tab for what happened, then press D to delete it or y to refresh.")
		}
		if c := m.conn[s.ID]; c != nil {
			return m.setupView(c, w)
		}
		return m.spin.View() + sDim.Render(" "+s.Status+"…")
	case tabConnect:
		return m.connectView(s, w)
	case tabInfo:
		return m.infoView(s, w)
	default:
		return m.machineOpsView(s, w)
	}
}

func (m *model) setupView(c *Connection, w int) string {
	if len(c.Setup.Stages) == 0 {
		return sDim.Render("No setup progress yet.")
	}
	var b strings.Builder
	cur := c.Setup.Stages[len(c.Setup.Stages)-1]
	b.WriteString(sectionTitle("ON-MACHINE SETUP") + "  " + bar(cur.Percent, 100, 28, sWarn) + fmt.Sprintf(" %.0f%%\n", cur.Percent))
	b.WriteString(sText.Render(cur.Message) + "\n")
	if cur.Detail != "" {
		b.WriteString(sDim.Render(strings.Join(wrap(cur.Detail, w), "\n")) + "\n")
	}
	if c.Setup.Stale {
		b.WriteString(sWarn.Render("▲ last seen: the machine isn't answering right now") + "\n")
	}
	if c.Setup.Stuck {
		b.WriteString(sWarn.Render("▲ the setup looks stalled: press R to resume it") + "\n")
	}
	if c.Setup.StopReason != "" {
		b.WriteString(sWarn.Render("▲ "+c.Setup.StopReason) + "\n")
	}
	b.WriteString("\n" + sDim.Render("Stages:") + "\n")
	from := 0
	if len(c.Setup.Stages) > 10 {
		from = len(c.Setup.Stages) - 10
	}
	for _, st := range c.Setup.Stages[from:] {
		b.WriteString(sDim.Render(fmt.Sprintf("%3.0f%% ", st.Percent)) + truncate(st.Message, w-6) + "\n")
	}
	return b.String()
}

func (m *model) connectView(s *Machine, w int) string {
	c := m.conn[s.ID]
	if c == nil {
		if s.Status == "running" || s.Busy() {
			return m.spin.View() + sDim.Render(" reading connection details…")
		}
		return sDim.Render("Connection details appear while the machine is running.")
	}
	var b strings.Builder
	if c.Setup.Ready {
		b.WriteString(sGood.Render("✓ Ready to stream") + sDim.Render(": open Moonlight and add this machine's IP.") + "\n\n")
	}
	row := func(k, v string) { b.WriteString(sDim.Render(pad(k, 20)) + v + "\n") }
	if c.IP != "" {
		row("Moonlight host", sBold.Render(c.IP)+sDim.Render("   (C copies)"))
	}
	if c.Username != "" {
		row("Sunshine login", c.Username)
		pw := strings.Repeat("•", 10)
		if m.showPass {
			pw = c.Password
		}
		row("Password", pw+sDim.Render("   (v shows · c copies)"))
	}
	if c.SunshineURL != "" {
		row("Sunshine admin", c.SunshineURL+sDim.Render("   (o opens)"))
	}
	if c.Browser.Desktop.URL != "" {
		a := sDim.Render("not answering yet")
		if c.Browser.Desktop.Available {
			a = sGood.Render("available")
		}
		row("Desktop in browser", truncate(c.Browser.Desktop.URL, w-30)+" "+a)
	}
	if c.Browser.Play.URL != "" {
		a := sDim.Render("not answering yet")
		if c.Browser.Play.Available {
			a = sGood.Render("available")
		}
		row("Play in browser", truncate(c.Browser.Play.URL, w-30)+" "+a)
	}
	b.WriteString("\n" + sDim.Render("Press p to pair Moonlight (GGGH picks a PIN, types it into Sunshine and runs the pair command here), then m to stream.") + "\n\n")
	b.WriteString(m.setupView(c, w))
	return b.String()
}

func (m *model) infoView(s *Machine, w int) string {
	var b strings.Builder
	row := func(k, v string) {
		if v != "" {
			b.WriteString(sDim.Render(pad(k, 18)) + v + "\n")
		}
	}
	row("Cloud", providerLabel(s.Provider))
	row("Region", s.Region)
	row("Size", s.InstanceType)
	row("Pricing", map[bool]string{true: "spot", false: "on-demand"}[s.Spot]+sDim.Render("   ($ switches)"))
	row("Cost while running", money(s.CostPerHour)+"/hour")
	if s.Standing != nil {
		row("Disk", fmt.Sprintf("%.0f GB · %s/month, billed even when stopped", s.Standing.DiskGb, money(s.Standing.DiskMonthly)))
		if s.Standing.ShelfMonthly != nil {
			row("Shelved snapshot", money(*s.Standing.ShelfMonthly)+"/month")
		}
	}
	row("Quality", s.Quality)
	if s.AutoStopMin != nil {
		if *s.AutoStopMin == 0 {
			row("Auto-stop", "off")
		} else {
			row("Auto-stop", fmt.Sprintf("after %.0f idle minutes", *s.AutoStopMin))
		}
	}
	if s.AutoShelveDays != nil && *s.AutoShelveDays > 0 {
		row("Auto-shelve", fmt.Sprintf("after %.0f days stopped", *s.AutoShelveDays))
	}
	row("Game", s.GameTitle)
	row("Created", s.CreatedAt+sDim.Render("  ("+ago(s.CreatedAt)+")"))
	row("Machine id", s.ID)
	if len(s.Addons) > 0 {
		var ids []string
		for _, a := range s.Addons {
			ids = append(ids, a.ID)
		}
		row("Extra tools", strings.Join(ids, ", ")+sDim.Render("  (log on the machine: /var/log/cg-addons.log)"))
	}
	if t := s.ErrorTitle(); t != "" {
		row("Last error", sBad.Render(t))
	}
	return b.String()
}

func opGlyph(status string) (string, lipgloss.Style) {
	switch status {
	case "succeeded":
		return "✓", sGood
	case "failed":
		return "✖", sBad
	case "running":
		return "◐", sWarn
	}
	return "·", sDim
}

func opRow(o OpSummary, selected bool, w int) string {
	g, st := opGlyph(o.Status)
	line := st.Render(g) + " " + sDim.Render(pad(ago(o.CreatedAt), 14)) + truncate(o.Title, w-20)
	if selected {
		return sKey.Render("▸ ") + sBold.Render(line)
	}
	return "  " + line
}

func (m *model) machineOpsView(s *Machine, w int) string {
	ops := m.mops[s.ID]
	if ops == nil {
		return m.spin.View() + sDim.Render(" loading activity…")
	}
	if len(ops) == 0 {
		return sDim.Render("No activity for this machine yet.")
	}
	var b strings.Builder
	for _, o := range ops {
		b.WriteString(opRow(o, false, w) + "\n")
		if o.LastMessage != "" {
			b.WriteString("      " + sDim.Render(truncate(o.LastMessage, w-8)) + "\n")
		}
	}
	b.WriteString("\n" + sDim.Render("Open the Activity screen (4) for full logs."))
	return b.String()
}

// ---- activity ---------------------------------------------------------------------------------

func (m *model) activityView(w, h int) string {
	if m.opv != nil {
		return m.opViewView(w, h)
	}
	if len(m.ops) == 0 {
		return sDim.Render(strings.Join(wrap("No activity yet. Launching, starting and stopping machines shows up here, step by step.", w), "\n"))
	}
	var rows []string
	for i, o := range m.ops {
		row := opRow(o, i == m.opSel, w-2)
		if o.LastMessage != "" {
			row += "\n      " + sDim.Render(truncate(o.LastMessage, w-8))
		}
		rows = append(rows, row)
	}
	// keep the selection on screen
	per := 2
	visible := h / per
	if visible < 1 {
		visible = 1
	}
	start := 0
	if m.opSel >= visible {
		start = m.opSel - visible + 1
	}
	end := start + visible
	if end > len(rows) {
		end = len(rows)
	}
	return sectionTitle("ACTIVITY") + sDim.Render(fmt.Sprintf("  (%d)", len(m.ops))) + "\n" + strings.Join(rows[start:end], "\n")
}

func (m *model) opViewView(w, h int) string {
	o := m.opv
	g, st := opGlyph(o.status)
	head := st.Render(g+" "+o.status) + "  " + sBold.Render(o.title)
	if !o.done && o.status != "" {
		head += " " + m.spin.View()
	}
	var lines []string
	for _, e := range o.events {
		ts := ""
		if t, err := time.Parse(time.RFC3339, e.At); err == nil {
			ts = t.Local().Format("15:04:05")
		}
		lv := sDim
		glyph := "·"
		switch e.Level {
		case "success":
			lv, glyph = sGood, "✓"
		case "error":
			lv, glyph = sBad, "✖"
		case "warn", "warning":
			lv, glyph = sWarn, "▲"
		}
		msg := e.Message
		if e.Detail != "" {
			msg += " — " + e.Detail
		}
		wr := wrap(msg, w-14)
		for i, l := range wr {
			if i == 0 {
				lines = append(lines, sDim.Render(ts)+" "+lv.Render(glyph)+" "+l)
			} else {
				lines = append(lines, "           "+l)
			}
		}
	}
	if o.errText != "" {
		lines = append(lines, "", sBad.Render("✖ "+o.errText))
	}
	if len(lines) == 0 {
		lines = []string{sDim.Render("waiting for the first message…")}
	}
	atBottom := o.vp.AtBottom()
	o.vp.Width, o.vp.Height = w, h-2
	o.vp.SetContent(strings.Join(lines, "\n"))
	if atBottom {
		o.vp.GotoBottom()
	}
	return head + "\n" + sDim.Render(strings.Repeat("─", w)) + "\n" + o.vp.View()
}

// ---- prompts and help ------------------------------------------------------------------------------

func (m *model) promptView() string {
	p := m.prompt
	border := gCyan
	if p.danger {
		border = gRed
	}
	st := lipgloss.NewStyle().Border(lipgloss.RoundedBorder()).BorderForeground(border.color()).Padding(1, 3)
	var b strings.Builder
	title := lipgloss.NewStyle().Bold(true).Foreground(lipgloss.Color("#ffffff")).Render(p.title)
	if p.danger {
		title = pill("▲ CAREFUL", gRed) + "  " + title
	}
	b.WriteString(title + "\n\n")
	if p.body != "" {
		b.WriteString(sText.Render(strings.Join(wrap(p.body, 62), "\n")) + "\n\n")
	}
	switch p.kind {
	case pConfirm:
		b.WriteString(pill("y  YES", gGreen) + "   " + pill("n  NO", rgb{125, 135, 150}))
	case pInput:
		b.WriteString(p.ti.View() + "\n\n" + pill("enter  SAVE", gGreen) + "   " + pill("esc  CANCEL", rgb{125, 135, 150}))
	default:
		b.WriteString(pill("enter  CLOSE", gCyan))
	}
	return st.Render(b.String())
}

func (m *model) helpView() string {
	rows := [][2]string{
		{"1-6", "Dashboard · Machines · Performance · Activity · Costs & billing · Regions & quotas"},
		{"f", "show or hide failed machines (hidden by default)"},
		{"n", "launch a new machine (what is it for? → size → tools)"},
		{"P", "make THIS computer a local GGGH PC (adds it and installs the agent here)"},
		{"↑ ↓  j k", "choose a machine (cloud machines and your own PCs share one list)"},
		{"enter", "Performance: open that machine on Machines"},
		{"← →  tab", "Monitor · Connect · Info · Activity tabs"},
		{"w", "monitor window: 15 min · 1 h · 6 h · 24 h"},
		{"s / x", "start a stopped machine / stop a running one"},
		{"z", "shelve (snapshot, then delete the machine: cheap)"},
		{"r", "restore a shelved machine · otherwise refresh"},
		{"p", "pair Moonlight: picks a PIN and runs `moonlight pair` here"},
		{"m / M", "Moonlight launcher (app, quality, your screen, full screen) / copy the stream command"},
		{"S", "stream log: fps in the game, sent, received and shown, what limited each stream and how to fix it"},
		{"u / U", "update the on-machine script / and restart"},
		{"R", "resume an unfinished setup"},
		{"e", "rename"},
		{"$", "switch spot ⇄ on-demand"},
		{"D", "delete a machine (asks first)"},
		{"c / C / v / o", "copy password / copy IP / show password / open Sunshine"},
		{"J K  pgup pgdn", "scroll the detail pane"},
		{"ctrl+r", "refresh everything now"},
		{"L", "sign out"},
		{"q", "quit"},
	}
	var b strings.Builder
	b.WriteString(sTitle.Render("KEYS") + "\n\n")
	for _, r := range rows {
		b.WriteString(sKey.Render(pad(r[0], 16)) + r[1] + "\n")
	}
	b.WriteString("\n" + sDim.Render("any key closes"))
	return sBox.Padding(1, 3).Render(b.String())
}

// withMoreHint draws the viewport, replacing its last line with a hint while there is more below.
func withMoreHint(vp viewport.Model) string {
	v := vp.View()
	if vp.AtBottom() {
		return v
	}
	lines := strings.Split(v, "\n")
	if len(lines) > 0 {
		lines[len(lines)-1] = sDim.Render("▼ more below: J / K or pgdn / pgup to scroll")
	}
	return strings.Join(lines, "\n")
}

// agentVersion: the GGGH agent's version a local PC reports ("20"), whether the status carries it as text or a number.
func agentVersion(status map[string]any) string {
	switch v := status["agentVersion"].(type) {
	case string:
		return v
	case float64:
		return strconv.Itoa(int(v))
	}
	return ""
}
