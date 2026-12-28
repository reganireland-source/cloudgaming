package main

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/charmbracelet/bubbles/textinput"
	tea "github.com/charmbracelet/bubbletea"
)

// Asking a cloud for more quota, and following the request: the same server routes as the web app
// (POST /regions/quota-requests[/preview], GET /regions/quota-requests), so a request sent from either
// shows in both.

type QuotaEvent struct {
	At    string `json:"at"`
	State string `json:"state"`
	Note  string `json:"note"`
}

type QuotaReq struct {
	ID            string       `json:"id"`
	Region        string       `json:"region"`
	Key           string       `json:"key"`
	Label         string       `json:"label"`
	Requested     float64      `json:"requested"`
	Granted       *float64     `json:"granted"`
	State         string       `json:"state"` // sending | open | approved | partial | denied | cancelled | failed
	Status        string       `json:"status"`
	Created       string       `json:"created"`
	Updated       string       `json:"updated"`
	Tracked       bool         `json:"tracked"`
	SentFrom      string       `json:"sentFrom"`
	Reason        string       `json:"reason"`
	PreviousLimit *float64     `json:"previousLimit"`
	Events        []QuotaEvent `json:"events"`
}

type QuotaReqs struct {
	Provider string     `json:"provider"`
	Readable bool       `json:"readable"`
	Note     string     `json:"note"`
	Requests []QuotaReq `json:"requests"`
}

type QuotaPreview struct {
	Label         string   `json:"label"`
	Unit          string   `json:"unit"`
	Limit         float64  `json:"limit"`
	Used          *float64 `json:"used"`
	Suggested     float64  `json:"suggested"`
	NeedsReason   bool     `json:"needsReason"`
	DefaultReason string   `json:"defaultReason"`
	Email         string   `json:"email"`
	Call          struct {
		API  string         `json:"api"`
		Body map[string]any `json:"body"`
	} `json:"call"`
	Permission struct {
		Can *bool    `json:"can"`
		Why string   `json:"why"`
		Fix []string `json:"fix"`
	} `json:"permission"`
	Waiting *struct {
		Requested float64 `json:"requested"`
		Status    string  `json:"status"`
	} `json:"waiting"`
}

func (h *HTTPBackend) QuotaRequests(provider string) (*QuotaReqs, error) {
	var out QuotaReqs
	err := h.call("GET", "/regions/quota-requests?provider="+url.QueryEscape(provider), nil, &out)
	return &out, err
}

func (h *HTTPBackend) QuotaPreview(provider, region, key string, want int) (*QuotaPreview, error) {
	var out QuotaPreview
	body := map[string]any{"provider": provider, "region": region, "key": key}
	if want > 0 {
		body["want"] = want
	}
	err := h.call("POST", "/regions/quota-requests/preview", body, &out)
	return &out, err
}

func (h *HTTPBackend) QuotaSend(provider, region, key string, want int, reason string) (*QuotaReq, error) {
	var out QuotaReq
	err := h.call("POST", "/regions/quota-requests", map[string]any{"provider": provider, "region": region, "key": key, "want": want, "reason": reason, "from": "tui"}, &out)
	return &out, err
}

// ---- messages ---------------------------------------------------------------------------

type quotaReqsMsg struct {
	provider string
	r        *QuotaReqs
	err      error
}

type quotaAsk struct{ provider, region, key string }

type quotaPreviewMsg struct {
	ask   quotaAsk
	want  int // 0 = the first look (suggests an amount); else the check of this amount
	p     *QuotaPreview
	err   error
	label string
}

type quotaSentMsg struct {
	provider string
	rec      *QuotaReq
	err      error
}

func (m *model) cmdQuotaReqs(provider string) tea.Cmd {
	be := m.be
	return func() tea.Msg {
		r, err := be.QuotaRequests(provider)
		return quotaReqsMsg{provider, r, err}
	}
}

func (m *model) cmdQuotaPreview(a quotaAsk, want int) tea.Cmd {
	be := m.be
	return func() tea.Msg {
		p, err := be.QuotaPreview(a.provider, a.region, a.key, want)
		return quotaPreviewMsg{ask: a, want: want, p: p, err: err}
	}
}

func (m *model) cmdQuotaSend(a quotaAsk, want int, reason string) tea.Cmd {
	be := m.be
	return func() tea.Msg {
		r, err := be.QuotaSend(a.provider, a.region, a.key, want, reason)
		return quotaSentMsg{a.provider, r, err}
	}
}

// ---- keys -------------------------------------------------------------------------------

// selectedQuota: the quota the [ ] keys have chosen in the selected region (default: the first one that is short).
func (m *model) selectedQuota(r *RegionAccess) (*QuotaDetail, int) {
	if r == nil || len(r.QuotaDetail) == 0 {
		return nil, 0
	}
	i := m.quotaSel
	if i < 0 || i >= len(r.QuotaDetail) {
		i = 0
		for n, q := range r.QuotaDetail {
			if q.Short {
				i = n
				break
			}
		}
	}
	return &r.QuotaDetail[i], i
}

func (m *model) quotaKey(k string, r *RegionAccess) tea.Cmd {
	q, i := m.selectedQuota(r)
	switch k {
	case "[", "]":
		if r == nil || len(r.QuotaDetail) == 0 {
			return nil
		}
		n := len(r.QuotaDetail)
		if k == "[" {
			m.quotaSel = (i + n - 1) % n
		} else {
			m.quotaSel = (i + 1) % n
		}
		m.rvp.GotoTop()
	case "a":
		c := m.cloud()
		switch {
		case c == nil || r == nil || q == nil:
			m.setNotice("This region has no quota to ask for.", true)
		case c.Provider == "oracle":
			m.setNotice("Oracle limit increases are support requests, so GGGH can't send them. Press o to open the console.", true)
		case len(q.Pending) > 0:
			m.setNotice("A request for "+q.Label+" is already waiting for the cloud.", true)
		default:
			a := quotaAsk{c.Provider, r.Region, q.Key}
			m.setNotice("Asking "+c.Label+" what it would accept…", false)
			return m.cmdQuotaPreview(a, 0)
		}
	}
	return nil
}

func (m *model) onQuotaPreview(msg quotaPreviewMsg) tea.Cmd {
	if msg.err != nil {
		m.setNotice("Quota request: "+msg.err.Error(), true)
		return nil
	}
	p := msg.p
	if msg.want == 0 { // first look: ask how many
		ti := textinput.New()
		ti.SetValue(strconv.Itoa(int(p.Suggested)))
		ti.CharLimit = 6
		ti.Focus()
		title := fmt.Sprintf("%s: new total %s (you have %.0f)", p.Label, p.Unit, p.Limit)
		m.prompt = &prompt{kind: pInput, title: title, ti: ti, run: func(m *model, v string) tea.Cmd {
			n, err := strconv.Atoi(strings.TrimSpace(v))
			if err != nil || n < 1 || float64(n) <= p.Limit {
				m.setNotice(fmt.Sprintf("Type a whole number above %.0f: the new total, not the extra.", p.Limit), true)
				return nil
			}
			return m.cmdQuotaPreview(msg.ask, n)
		}}
		return nil
	}
	// the exact request, and whether the saved key may send it
	if p.Permission.Can != nil && !*p.Permission.Can {
		body := p.Permission.Why
		if len(p.Permission.Fix) > 0 {
			body += "\n\n" + strings.Join(p.Permission.Fix, "\n") + "\n\n(c copies the command once you close this)"
			m.quotaFix = strings.Join(p.Permission.Fix, "\n")
		}
		m.prompt = &prompt{kind: pInfo, title: "Your saved key can't send this yet", body: body}
		return nil
	}
	call, _ := json.Marshal(p.Call.Body)
	body := fmt.Sprintf("%s: %.0f → %d %s\n\nSends: %s\n%s\n", p.Label, p.Limit, msg.want, p.Unit, p.Call.API, truncate(string(call), 300))
	reason := ""
	if p.NeedsReason {
		reason = p.DefaultReason
		body += fmt.Sprintf("\nReason: %s\nContact: %s\n", reason, p.Email)
	}
	if p.Permission.Why != "" {
		body += "\n" + p.Permission.Why
	}
	if p.Waiting != nil {
		body += fmt.Sprintf("\nA request for %.0f is already waiting (%s).", p.Waiting.Requested, p.Waiting.Status)
	}
	ask, want := msg.ask, msg.want
	m.confirm("Send this request?", body, false, func(m *model, _ string) tea.Cmd {
		m.setNotice("Sending the request…", false)
		return m.cmdQuotaSend(ask, want, reason)
	})
	return nil
}

func (m *model) onQuotaSent(msg quotaSentMsg) tea.Cmd {
	if msg.err != nil {
		m.setNotice("Not sent: "+msg.err.Error(), true)
		return m.cmdQuotaReqs(msg.provider)
	}
	m.setNotice(fmt.Sprintf("Sent: %s → %.0f (%s). It shows under YOUR REQUESTS and on the web app.", msg.rec.Label, msg.rec.Requested, msg.rec.Status), false)
	m.last["regions"] = time.Time{}
	return m.cmdQuotaReqs(msg.provider)
}

// ---- display ----------------------------------------------------------------------------

func quotaStatePill(state string) string {
	switch state {
	case "approved":
		return pill("APPROVED", gGreen)
	case "partial":
		return pill("PARTLY GRANTED", gAmber)
	case "denied":
		return pill("DENIED", gRed)
	case "failed":
		return pill("NOT SENT", gRed)
	case "cancelled":
		return pill("CANCELLED", rgb{125, 135, 150})
	case "sending":
		return pill("SENDING", gCyan)
	}
	return pill("OPEN", gCyan)
}

// requestsFor: the requests that concern one region (project-wide ones concern all of them), newest first.
func (m *model) requestsFor(provider string, r *RegionAccess) []QuotaReq {
	qr := m.quotaReqs[provider]
	if qr == nil || r == nil {
		return nil
	}
	var out []QuotaReq
	for _, q := range qr.Requests {
		if q.Region == r.Region || q.Region == "" {
			out = append(out, q)
		}
	}
	return out
}

func (m *model) requestsSection(r *RegionAccess, w int) string {
	c := m.cloud()
	if c == nil || r == nil {
		return ""
	}
	var b strings.Builder
	b.WriteString("\n" + sectionTitle("YOUR REQUESTS (sent here, on the web, or in the cloud's console)") + "\n")
	qr := m.quotaReqs[c.Provider]
	switch {
	case qr == nil:
		b.WriteString(sDim.Render("reading…") + "\n")
		return b.String()
	case !qr.Readable && qr.Note != "":
		b.WriteString(sDim.Render(strings.Join(wrap(qr.Note, w), "\n")) + "\n")
		return b.String()
	}
	list := m.requestsFor(c.Provider, r)
	if len(list) == 0 {
		b.WriteString(sDim.Render("None yet. [ ] choose a quota, a asks for more.") + "\n")
		return b.String()
	}
	if len(list) > 6 {
		list = list[:6]
	}
	for _, q := range list {
		from := "cloud console"
		if q.Tracked {
			from = map[string]string{"tui": "sent here", "web": "sent on the web"}[q.SentFrom]
		}
		line := quotaStatePill(q.State) + " " + sText.Render(truncate(q.Label, 26)) + sText.Render(fmt.Sprintf(" → %.0f", q.Requested))
		if q.Granted != nil {
			line += sDim.Render(fmt.Sprintf(" (granted %.0f)", *q.Granted))
		}
		b.WriteString(line + "\n")
		b.WriteString(sDim.Render("   "+from+" · "+ago(firstNonEmpty(q.Updated, q.Created))+" · "+truncate(q.Status, maxInt(10, w-34))) + "\n")
	}
	if len(list) > 0 && list[0].Tracked && len(list[0].Events) > 1 {
		b.WriteString(sDim.Render("   latest request, step by step:") + "\n")
		for _, e := range list[0].Events {
			b.WriteString(sDim.Render("   "+ago(e.At)+" · "+e.State+" · "+truncate(e.Note, maxInt(10, w-30))) + "\n")
		}
	}
	return b.String()
}

func firstNonEmpty(a ...string) string {
	for _, s := range a {
		if s != "" {
			return s
		}
	}
	return ""
}
