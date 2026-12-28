package main

import (
	"fmt"
	"sort"
	"strings"
	"time"

	tea "github.com/charmbracelet/bubbletea"
	"github.com/charmbracelet/lipgloss"
)

// Page 7, the Infrastructure Map: the web app's /map in a terminal. Everything you've deployed on an
// ASCII world map (a letter per cloud, a glyph per status), the cost strip, and the list of what is
// in each region. Data: GET /inventory (live from each cloud, every 10 s) and GET /status/catalog
// (where every region is; public).

// ---- data ----------------------------------------------------------------------------------

type CatalogRegion struct {
	ID   string  `json:"id"`
	Name string  `json:"name"`
	Lat  float64 `json:"lat"`
	Lng  float64 `json:"lng"`
}

type Catalog struct {
	Providers []struct {
		Provider string          `json:"provider"`
		Label    string          `json:"label"`
		Regions  []CatalogRegion `json:"regions"`
	} `json:"providers"`
	BackendRegion string `json:"backendRegion"`
}

func (h *HTTPBackend) Catalog() (*Catalog, error) {
	var out Catalog
	err := h.call("GET", "/status/catalog", nil, &out)
	return &out, err
}

type catalogMsg struct {
	c   *Catalog
	err error
}

func (m *model) cmdCatalog() tea.Cmd {
	be := m.be
	return func() tea.Msg {
		c, err := be.Catalog()
		return catalogMsg{c, err}
	}
}

// ---- the picture ------------------------------------------------------------------------------

var infraClouds = []string{"gcp", "aws", "azure", "oracle"}

var cloudLetter = map[string]string{"gcp": "G", "aws": "A", "azure": "Z", "oracle": "O"}
var cloudName = map[string]string{"gcp": "Google Cloud", "aws": "AWS", "azure": "Azure", "oracle": "Oracle"}
var cloudRGB = map[string]rgb{"gcp": {57, 135, 229}, "aws": {201, 133, 0}, "azure": {25, 158, 112}, "oracle": {213, 81, 129}}

func cloudStyle(p string) lipgloss.Style {
	c, ok := cloudRGB[p]
	if !ok {
		return sText
	}
	return lipgloss.NewStyle().Bold(true).Foreground(c.color())
}

// Where our own servers (Railway) run, from the backend's region code.
var railwayRegions = []struct {
	prefix, label string
	lat, lng      float64
}{
	{"us-west", "US West (California)", 37.4, -122.0},
	{"us-east", "US East (Virginia)", 39.0, -77.5},
	{"europe-west", "EU West (Amsterdam)", 52.4, 4.9},
	{"asia-southeast", "Southeast Asia (Singapore)", 1.35, 103.8},
}

// Machine status words (they vary by cloud) → one of five map states.
func vmState(status string) string {
	s := strings.ToLower(status)
	switch {
	case s == "running":
		return "running"
	case containsAny(s, "fail", "missing", "unknown", "error"):
		return "problem"
	case containsAny(s, "still billed", "creat", "starting", "stopping", "delet", "provision", "staging", "deallocating", "pending", "repair", "suspending"):
		return "changing"
	case containsAny(s, "stopped", "deallocated", "terminated", "suspended") || s == "shelved":
		return "stopped"
	}
	return "changing"
}

func containsAny(s string, subs ...string) bool {
	for _, x := range subs {
		if strings.Contains(s, x) {
			return true
		}
	}
	return false
}

var stateOrder = []string{"problem", "changing", "running", "stopped", "resources"}

// glyph + word for each state: plain ASCII, so the status is never carried by colour alone.
func stateGlyph(st string) (string, lipgloss.Style) {
	switch st {
	case "running":
		return "*", sGood
	case "changing":
		return "~", sWarn
	case "stopped":
		return "o", sDim
	case "problem":
		return "x", sBad
	}
	return "-", sDim
}

func stateLabel(st string) string {
	if st == "resources" {
		return "resources only"
	}
	return st
}

type infraGroup struct {
	key, provider, region, name string
	lat, lng                    float64
	items                       []InvItem
	machines, orphans           int
	status                      string
	hourly, monthly             float64
}

// infraGroups: one per cloud + region that has something deployed (the clouds you've left switched on),
// the items that can't be placed (global resources), and the regions you could deploy to.
func (m *model) infraGroups() (groups []*infraGroup, unmapped []InvItem, avail []infraGroup) {
	if m.inv == nil || m.catalog == nil {
		return
	}
	where := map[string]CatalogRegion{}
	for _, p := range m.catalog.Providers {
		for _, r := range p.Regions {
			where[p.Provider+":"+r.ID] = r
		}
	}
	byKey := map[string]*infraGroup{}
	for _, it := range m.inv.Items {
		if !m.infraOn(it.Provider) {
			continue
		}
		r, ok := where[it.Provider+":"+it.Region]
		if !ok {
			unmapped = append(unmapped, it)
			continue
		}
		g := byKey[it.Provider+":"+it.Region]
		if g == nil {
			g = &infraGroup{key: it.Provider + ":" + it.Region, provider: it.Provider, region: it.Region, name: r.Name, lat: r.Lat, lng: r.Lng}
			byKey[g.key] = g
			groups = append(groups, g)
		}
		g.items = append(g.items, it)
		g.monthly += it.MonthlyCost
		if it.Orphan {
			g.orphans++
		}
		if it.Type == "vm" {
			g.machines++
			if vmState(it.Status) == "running" && strings.EqualFold(it.Status, "running") {
				g.hourly += it.HourlyCost
			}
		}
	}
	for _, g := range groups {
		g.status = "resources"
		have := map[string]bool{}
		for _, it := range g.items {
			if it.Type == "vm" {
				have[vmState(it.Status)] = true
			}
		}
		for _, s := range stateOrder {
			if have[s] {
				g.status = s
				break
			}
		}
	}
	order := func(p string) int {
		for i, c := range infraClouds {
			if c == p {
				return i
			}
		}
		return len(infraClouds)
	}
	sort.SliceStable(groups, func(a, b int) bool {
		if order(groups[a].provider) != order(groups[b].provider) {
			return order(groups[a].provider) < order(groups[b].provider)
		}
		return groups[a].name < groups[b].name
	})
	for _, p := range m.catalog.Providers {
		if !m.infraOn(p.Provider) {
			continue
		}
		for _, r := range p.Regions {
			if byKey[p.Provider+":"+r.ID] == nil {
				avail = append(avail, infraGroup{provider: p.Provider, region: r.ID, name: r.Name, lat: r.Lat, lng: r.Lng})
			}
		}
	}
	return
}

// infraOn: is this cloud shown? (c cycles: all clouds, then each one alone)
func (m *model) infraOn(p string) bool {
	return m.infraCloud == 0 || infraClouds[m.infraCloud-1] == p
}

type mapCell struct {
	ch    string
	style lipgloss.Style
}

// asciiMap draws the world: land shaded with : and . (from the same outlines the web map uses), markers on top.
func asciiMap(cols, rows int, groups []*infraGroup, avail []infraGroup, selKey string, backend *struct{ lat, lng float64 }, showAvail bool) []string {
	bottom := landTop - landStep*landRows // the mask's last latitude
	cell := make([][]mapCell, rows)
	for r := range cell {
		cell[r] = make([]mapCell, cols)
		for c := range cell[r] {
			// how much of this cell is land: look at the mask cells it covers
			c0, c1 := c*landCols/cols, (c+1)*landCols/cols
			r0, r1 := r*landRows/rows, (r+1)*landRows/rows
			if c1 <= c0 {
				c1 = c0 + 1
			}
			if r1 <= r0 {
				r1 = r0 + 1
			}
			land, n := 0, 0
			for rr := r0; rr < r1 && rr < landRows; rr++ {
				for cc := c0; cc < c1 && cc < landCols; cc++ {
					n++
					if landMask[rr][cc] == '#' {
						land++
					}
				}
			}
			switch f := float64(land) / float64(maxInt(n, 1)); {
			case f > 0.6:
				cell[r][c] = mapCell{":", sDim}
			case f > 0.25:
				cell[r][c] = mapCell{".", sDim}
			default:
				cell[r][c] = mapCell{" ", sDim}
			}
		}
	}
	at := func(lat, lng float64) (int, int) {
		c := int((lng + 180) / 360 * float64(cols))
		r := int((landTop - lat) / (landTop - bottom) * float64(rows))
		return maxInt(0, minInt(rows-1, r)), maxInt(0, minInt(cols-2, c))
	}
	put := func(r, c int, s string, st lipgloss.Style) {
		if r >= 0 && r < rows && c >= 0 && c < cols {
			cell[r][c] = mapCell{s, st}
		}
	}
	if showAvail {
		for _, a := range avail {
			r, c := at(a.lat, a.lng)
			put(r, c, "+", lipgloss.NewStyle().Foreground(cCyan))
		}
	}
	if backend != nil {
		r, c := at(backend.lat, backend.lng)
		put(r, c, "R", sMag.Bold(true))
	}
	// worst states last, so a problem is never hidden under a calm marker nearby; the selected one on top
	rank := func(g *infraGroup) int {
		if g.key == selKey {
			return 99
		}
		for i := len(stateOrder) - 1; i >= 0; i-- {
			if stateOrder[i] == g.status {
				return i
			}
		}
		return 0
	}
	ordered := append([]*infraGroup(nil), groups...)
	sort.SliceStable(ordered, func(a, b int) bool { return rank(ordered[a]) > rank(ordered[b]) })
	if len(ordered) > 0 && ordered[0].key == selKey { // keep the selected one last
		ordered = append(ordered[1:], ordered[0])
	}
	for _, g := range ordered {
		r, c := at(g.lat, g.lng)
		glyph, gs := stateGlyph(g.status)
		ls := cloudStyle(g.provider)
		if g.key == selKey {
			ls = ls.Reverse(true)
			put(r, c-1, ">", sAccent.Bold(true))
		} else if g.orphans > 0 {
			put(r, c-1, "!", sBad.Bold(true))
		}
		put(r, c, cloudLetter[g.provider], ls)
		put(r, c+1, glyph, gs.Bold(true))
	}
	out := make([]string, rows)
	for r := range cell {
		var b strings.Builder
		for _, x := range cell[r] {
			b.WriteString(x.style.Render(x.ch))
		}
		out[r] = b.String()
	}
	return out
}

// ---- the page ------------------------------------------------------------------------------

func (m *model) infraView(w, h int) string {
	if m.catalog == nil || m.inv == nil {
		if m.infraErr != "" {
			return sBad.Render("✖ Couldn't load the map: " + m.infraErr)
		}
		return m.spin.View() + sDim.Render(" reading what you've deployed on each cloud…")
	}
	groups, unmapped, avail := m.infraGroups()
	rowsOut := len(groups)
	if len(unmapped) > 0 {
		rowsOut++
	}
	if m.infraSel >= rowsOut {
		m.infraSel = maxInt(0, rowsOut-1)
	}
	var sel *infraGroup
	selKey := ""
	if m.infraSel < len(groups) {
		sel = groups[m.infraSel]
		selKey = sel.key
	}

	// cost strip: what is running now, what bills while stopped, what is leftover
	t := m.inv.Totals
	orph := sGood.Render("none")
	if t.Orphans > 0 {
		orph = sBad.Render(fmt.Sprintf("%d  %s/mo", t.Orphans, money(t.OrphanMonthly)))
	}
	strip1 := sDim.Render("RUNNING NOW ") + sBold.Render(fmt.Sprintf("%s/hr", money(t.Hourly))) + sDim.Render(fmt.Sprintf(" (%d machines)", t.RunningMachines)) +
		sDim.Render("   STANDING ") + sBold.Render(money(t.MonthlyStanding)+"/mo") + sDim.Render("   ORPHANS ") + orph
	var per []string
	for _, p := range infraClouds {
		bc, ok := m.inv.ByCloud[p]
		if !ok || !m.infraOn(p) {
			continue
		}
		per = append(per, cloudStyle(p).Render(cloudLetter[p])+sText.Render(fmt.Sprintf(" %s %d machines · %s/mo", bc.Label, bc.Machines, money(bc.Monthly))))
	}
	strip2 := strings.Join(per, sDim.Render("  │  "))
	if strip2 == "" {
		strip2 = sDim.Render("no cloud connected: add keys in the web app (Config) and what you deploy appears here")
	}
	filter := "all clouds"
	if m.infraCloud > 0 {
		filter = cloudName[infraClouds[m.infraCloud-1]] + " only"
	}

	legend := sDim.Render("clouds ") + cloudStyle("gcp").Render("G") + sDim.Render(" Google ") + cloudStyle("aws").Render("A") + sDim.Render(" AWS ") +
		cloudStyle("azure").Render("Z") + sDim.Render(" Azure ") + cloudStyle("oracle").Render("O") + sDim.Render(" Oracle   status ") +
		sGood.Render("*") + sDim.Render(" running ") + sWarn.Render("~") + sDim.Render(" changing ") + sDim.Render("o stopped ") + sBad.Render("x") + sDim.Render(" problem - resources only   ") +
		sBad.Render("!") + sDim.Render(" orphan ") + sAccent.Render("+") + sDim.Render(" could deploy ") + sMag.Render("R") + sDim.Render(" our servers")

	// the map: as wide as fits, 2:1 cells, shrunk to leave room for the list under it
	const fixed = 6 // two strips, frame top and bottom, legend, blank
	cols := minInt(w-2, 150)
	mapRows := cols * 140 / 360 / 2
	if room := h - fixed - 9; mapRows > room {
		mapRows = room
		cols = minInt(cols, mapRows*360*2/140)
	}
	var b strings.Builder
	b.WriteString(strip1 + "\n" + strip2 + "\n")
	lowerH := h - fixed
	if mapRows >= 8 {
		var backend *struct{ lat, lng float64 }
		for _, r := range railwayRegions {
			if m.catalog.BackendRegion != "" && strings.HasPrefix(m.catalog.BackendRegion, r.prefix) {
				backend = &struct{ lat, lng float64 }{r.lat, r.lng}
			}
		}
		lines := asciiMap(cols, mapRows, groups, avail, selKey, backend, m.infraAvail)
		title := " INFRASTRUCTURE MAP · " + filter + " "
		b.WriteString(sDim.Render("┌─") + sTitle.Render(title) + sDim.Render(strings.Repeat("─", maxInt(0, cols-lipgloss.Width(title)-1))+"┐") + "\n")
		for _, l := range lines {
			b.WriteString(sDim.Render("│") + l + sDim.Render("│") + "\n")
		}
		b.WriteString(sDim.Render("└"+strings.Repeat("─", cols)+"┘") + "\n")
		b.WriteString(ansiTrunc(legend, w) + "\n")
		lowerH = h - fixed - mapRows
	} else {
		b.WriteString(ansiTrunc(legend, w) + "\n")
		lowerH = h - 3
	}
	lowerH = maxInt(lowerH, 5)

	// list of regions (left) and what is in the chosen one (right)
	listW := 50
	if w < 120 {
		listW = 44
	}
	var l strings.Builder
	l.WriteString(sectionTitle(fmt.Sprintf("WHERE YOUR THINGS ARE (%d)", rowsOut)) + "\n")
	vis := maxInt(1, lowerH-3)
	start := 0
	if m.infraSel >= vis {
		start = m.infraSel - vis + 1
	}
	for i := start; i < rowsOut && i < start+vis; i++ {
		bar := "  "
		if i == m.infraSel {
			bar = sAccent.Render("▌ ")
		}
		if i >= len(groups) {
			l.WriteString(bar + sDim.Render(fmt.Sprintf("  no place on the map (%d)", len(unmapped))) + "\n")
			continue
		}
		g := groups[i]
		glyph, gs := stateGlyph(g.status)
		name := pad(truncate(g.name, 15), 16)
		if i == m.infraSel {
			name = sBold.Render(name)
		} else {
			name = sText.Render(name)
		}
		extra := ""
		if g.orphans > 0 {
			extra = sBad.Render(fmt.Sprintf(" !%d", g.orphans))
		}
		l.WriteString(bar + cloudStyle(g.provider).Render(cloudLetter[g.provider]) + " " + name + gs.Render(glyph) + " " + sDim.Render(pad(stateLabel(g.status), 14)) +
			sText.Render(fmt.Sprintf("%2d", len(g.items))) + extra + "\n")
	}
	if rowsOut == 0 {
		l.WriteString(sDim.Render("Nothing deployed on the clouds shown.") + "\n")
	}
	left := panel.Width(listW - 2).Height(lowerH - 2).Render(strings.TrimRight(l.String(), "\n"))
	if w < 100 {
		b.WriteString(left)
		return b.String()
	}
	m.ivp.Width, m.ivp.Height = w-listW-4, lowerH-2
	m.ivp.SetContent(m.infraDetail(sel, unmapped, w-listW-6))
	right := panel.Width(w - listW - 4).Height(lowerH - 2).Render(withMoreHint(m.ivp))
	b.WriteString(lipgloss.JoinHorizontal(lipgloss.Top, left, " ", right))
	return b.String()
}

func ansiTrunc(s string, w int) string { return lipgloss.NewStyle().MaxWidth(w).Render(s) }

var itemTypeLabel = map[string]string{
	"vm": "Machine", "disk": "Disk", "snapshot": "Snapshot", "network": "Network", "subnet": "Subnet", "firewall": "Firewall",
	"public-ip": "Public IP", "nic": "Network card", "gateway": "Internet gateway", "route-table": "Route table", "resource-group": "Resource group",
}

func (m *model) infraDetail(g *infraGroup, unmapped []InvItem, w int) string {
	items := unmapped
	var b strings.Builder
	if g != nil {
		items = g.items
		glyph, gs := stateGlyph(g.status)
		b.WriteString(cloudStyle(g.provider).Render(cloudLetter[g.provider]+" "+cloudName[g.provider]) + sBold.Render("  "+g.name) + sDim.Render("  "+g.region) + "\n")
		b.WriteString(gs.Render(glyph+" "+stateLabel(g.status)) + sDim.Render(fmt.Sprintf("   %d things · %d machines", len(g.items), g.machines)) + "\n")
		b.WriteString(sDim.Render("running ") + sText.Render(money(g.hourly)+"/hr") + sDim.Render("   standing ") + sText.Render(money(g.monthly)+"/mo") + "\n")
	} else {
		b.WriteString(sBold.Render("No place on the map") + "\n" + sDim.Render("Global things (and regions the app doesn't launch in) are listed, not mapped.") + "\n")
	}
	if len(items) == 0 {
		return strings.TrimRight(b.String(), "\n")
	}
	b.WriteString("\n" + sDim.Render(pad("TYPE", 15)+pad("NAME", maxInt(14, w-52))+pad("STATUS", 15)+pad("SIZE", 7)+"COST") + "\n")
	sorted := append([]InvItem(nil), items...)
	sort.SliceStable(sorted, func(a, b int) bool {
		if (sorted[a].Type == "vm") != (sorted[b].Type == "vm") {
			return sorted[a].Type == "vm"
		}
		return sorted[a].Orphan && !sorted[b].Orphan
	})
	nameW := maxInt(14, w-52)
	for _, it := range sorted {
		tl := itemTypeLabel[it.Type]
		if tl == "" {
			tl = it.Type
		}
		st := sDim
		if it.Type == "vm" {
			_, st = stateGlyph(vmState(it.Status))
		}
		cost := ""
		switch {
		case it.Type == "vm" && it.HourlyCost > 0:
			cost = money(it.HourlyCost) + "/hr"
		case it.MonthlyCost > 0:
			cost = money(it.MonthlyCost) + "/mo"
		}
		size := ""
		if it.SizeGb > 0 {
			size = f0(it.SizeGb) + "GB"
		}
		name := pad(truncate(it.Name, nameW-1), nameW)
		if it.Orphan {
			name = sBad.Render(name)
		} else {
			name = sText.Render(name)
		}
		b.WriteString(sText.Render(pad(tl, 15)) + name + st.Render(pad(truncate(it.Status, 14), 15)) + sDim.Render(pad(size, 7)) + sText.Render(cost) + "\n")
		if it.Orphan {
			why := it.OrphanReason
			if why == "" {
				why = "billing but attached to nothing"
			}
			b.WriteString(sBad.Render("  ! orphan: ") + sDim.Render(truncate(why, w-14)) + "\n")
		}
	}
	return strings.TrimRight(b.String(), "\n")
}

func (m *model) infraKey(k tea.KeyMsg) (tea.Model, tea.Cmd) {
	groups, unmapped, _ := m.infraGroups()
	n := len(groups)
	if len(unmapped) > 0 {
		n++
	}
	switch k.String() {
	case "up", "k":
		if m.infraSel > 0 {
			m.infraSel--
			m.ivp.GotoTop()
		}
	case "down", "j":
		if m.infraSel < n-1 {
			m.infraSel++
			m.ivp.GotoTop()
		}
	case "c":
		m.infraCloud = (m.infraCloud + 1) % (len(infraClouds) + 1)
		m.infraSel = 0
		m.ivp.GotoTop()
	case "a":
		m.infraAvail = !m.infraAvail
		m.setNotice(map[bool]string{true: "Showing regions you could deploy to (+).", false: "Hiding regions you could deploy to."}[m.infraAvail], false)
	case "pgdown", "ctrl+d", "J":
		m.ivp.HalfViewDown()
	case "pgup", "ctrl+u", "K":
		m.ivp.HalfViewUp()
	case "enter":
		if m.infraSel < len(groups) && groups[m.infraSel].machines > 0 {
			m.screen = scrMachines
		}
	case "r":
		m.last["inv"] = time.Time{}
		m.infraErr = ""
		m.setNotice("Asking each cloud what you have deployed…", false)
		return m, m.cmdInvFresh()
	}
	return m, nil
}

func (m *model) cmdInvFresh() tea.Cmd {
	be := m.be
	return func() tea.Msg {
		i, err := be.Inventory(true)
		return invMsg{i, err}
	}
}

// ---- demo: a few places (kept next to the screen so the map has something to show) ------------

func (d *DemoBackend) Catalog() (*Catalog, error) {
	mk := func(id, name string, lat, lng float64) CatalogRegion { return CatalogRegion{id, name, lat, lng} }
	c := &Catalog{BackendRegion: "us-west2"}
	add := func(p string, rs ...CatalogRegion) {
		c.Providers = append(c.Providers, struct {
			Provider string          `json:"provider"`
			Label    string          `json:"label"`
			Regions  []CatalogRegion `json:"regions"`
		}{p, cloudName[p], rs})
	}
	add("gcp", mk("us-central1", "Iowa", 41.3, -95.9), mk("europe-west4", "Netherlands", 53.4, 6.8), mk("asia-northeast1", "Tokyo", 35.7, 139.7), mk("australia-southeast1", "Sydney", -33.9, 151.2))
	add("aws", mk("us-east-1", "N. Virginia", 38.9, -77.4), mk("ap-south-1", "Mumbai", 19.1, 72.9), mk("eu-west-1", "Ireland", 53.3, -6.3), mk("ap-southeast-1", "Singapore", 1.35, 103.8))
	add("azure", mk("southcentralus", "Texas", 29.4, -98.5), mk("westeurope", "Netherlands", 52.4, 4.9))
	add("oracle", mk("us-ashburn-1", "Ashburn", 39.0, -77.5))
	return c, nil
}
