package main

import (
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// ---------------------------------------------------------------------------
// The shapes the GGGH backend (src/api/routes/*.ts) sends. Only the fields the
// TUI shows are listed; everything is optional so an older or newer backend
// never breaks decoding.
// ---------------------------------------------------------------------------

type User struct {
	ID          string `json:"id"`
	Email       string `json:"email"`
	DisplayName string `json:"displayName"`
}

type Svc struct {
	Name      string   `json:"name"`
	Connected bool     `json:"connected"`
	LatencyMs *float64 `json:"latencyMs"`
	Detail    string   `json:"detail"`
}

type SystemStatus struct {
	Backend   Svc            `json:"backend"`
	Database  Svc            `json:"database"`
	Providers map[string]Svc `json:"providers"`
}

type SpendPart struct {
	Usd       float64 `json:"usd"`
	BilledUsd float64 `json:"billedUsd"`
}

type Spend struct {
	Today             SpendPart `json:"today"`
	WeekToDate        SpendPart `json:"weekToDate"`
	MonthToDate       SpendPart `json:"monthToDate"`
	ProjectedMonthUsd float64   `json:"projectedMonthUsd"`
}

type Standing struct {
	DiskGb       float64  `json:"diskGb"`
	DiskMonthly  float64  `json:"diskMonthly"`
	ShelfMonthly *float64 `json:"shelfMonthly"`
}

type Machine struct {
	ID              string                `json:"id"`
	Nickname        string                `json:"nickname"`
	Provider        string                `json:"provider"`
	Region          string                `json:"region"`
	InstanceType    string                `json:"instance_type"`
	Status          string                `json:"status"`
	CostPerHour     float64               `json:"cost_per_hour"`
	Quality         string                `json:"streaming_quality"`
	GameTitle       string                `json:"game_title"`
	Spot            bool                  `json:"spot"`
	DiskSizeGb      float64               `json:"disk_size_gb"`
	IP              string                `json:"ip_address"`
	LastError       map[string]any        `json:"last_error"`
	CreatedAt       string                `json:"created_at"`
	LastStarted     string                `json:"last_started"`
	StoppedAt       string                `json:"stopped_at"`
	ShelvedAt       string                `json:"shelved_at"`
	AutoStopMin     *float64              `json:"auto_stop_minutes"`
	AutoShelveDays  *float64              `json:"auto_shelve_days"`
	DisplayDriver   string                `json:"display_driver"`
	StreamHost      string                `json:"stream_host"`       // the software on the machine: "sunshine" (or empty) or "rubylight"
	StreamHostsBoth bool                  `json:"stream_hosts_both"` // built with both, so it can be switched (Google Cloud)
	Addons          []struct{ ID string } `json:"addons"`
	Standing        *Standing             `json:"standing"`
}

func (m Machine) Name() string {
	if m.Nickname != "" {
		return m.Nickname
	}
	return m.InstanceType
}

// Busy: the status is changing by itself, so poll faster and offer no actions.
func (m Machine) Busy() bool {
	switch m.Status {
	case "creating", "starting", "stopping", "deleting", "shelving", "restoring":
		return true
	}
	return false
}

func (m Machine) ErrorTitle() string {
	if m.LastError == nil {
		return ""
	}
	for _, k := range []string{"title", "message", "error"} {
		if s, ok := m.LastError[k].(string); ok && s != "" {
			return s
		}
	}
	return "an error (see the web app for details)"
}

// ---- launch options --------------------------------------------------------

type Region struct {
	ID   string   `json:"id"`
	Name string   `json:"name"`
	GPUs []string `json:"gpus"`
}

type Price struct {
	OnDemand float64  `json:"onDemand"`
	Spot     *float64 `json:"spot"`
}

type Shape struct {
	ID            string           `json:"id"`
	Label         string           `json:"label"`
	GPUModel      string           `json:"gpuModel"`
	VCPUs         int              `json:"vcpus"`
	MemoryGb      float64          `json:"memoryGb"`
	BestFor       string           `json:"bestFor"`
	Dev           bool             `json:"dev"`
	AlsoDev       bool             `json:"alsoDev"`
	DefaultDiskGb float64          `json:"defaultDiskGb"`
	Prices        map[string]Price `json:"prices"`
}

type ProviderOpt struct {
	Provider      string   `json:"provider"`
	Label         string   `json:"label"`
	Configured    bool     `json:"configured"`
	Available     bool     `json:"available"`
	SupportsSpot  bool     `json:"supportsSpot"`
	DefaultRegion string   `json:"defaultRegion"`
	DefaultDiskGb float64  `json:"defaultDiskGb"`
	MinDiskGb     float64  `json:"minDiskGb"`
	DiskPerGbMo   float64  `json:"diskPerGbMonth"`
	Regions       []Region `json:"regions"`
	Shapes        []Shape  `json:"shapes"`
}

type AddonOption struct {
	Key, Label, Default string
}

type AddonInfo struct {
	ID           string   `json:"id"`
	Name         string   `json:"name"`
	Description  string   `json:"description"`
	DiskGb       float64  `json:"diskGb"`
	Requires     []string `json:"requires"`
	Experimental bool     `json:"experimental"`
}

type PurposeToggle struct {
	ID      string   `json:"id"`
	Label   string   `json:"label"`
	Default bool     `json:"default"`
	Addons  []string `json:"addons"`
}

type Purpose struct {
	ID    string `json:"id"`
	Name  string `json:"name"`
	Blurb string `json:"blurb"`
	Size  struct {
		MinVcpus    int     `json:"minVcpus"`
		MinMemoryGb float64 `json:"minMemoryGb"`
		DevTier     bool    `json:"devTier"`
	} `json:"size"`
	DiskGb  float64         `json:"diskGb"`
	Addons  []string        `json:"addons"`
	Toggles []PurposeToggle `json:"toggles"`
	Quality string          `json:"quality"`
}

type Options struct {
	Providers    []ProviderOpt `json:"providers"`
	Qualities    []string      `json:"qualities"`
	Purposes     []Purpose     `json:"purposes"`
	AddonCatalog struct {
		Addons []AddonInfo `json:"addons"`
	} `json:"addonCatalog"`
}

type LaunchReq struct {
	Provider        string         `json:"provider"`
	Region          string         `json:"region"`
	ShapeID         string         `json:"shapeId"`
	DiskSizeGb      int            `json:"diskSizeGb"`
	Spot            bool           `json:"spot"`
	Quality         string         `json:"quality,omitempty"`
	AutoStopMinutes int            `json:"autoStopMinutes"`
	AutoShelveDays  *int           `json:"autoShelveDays"`
	Nickname        string         `json:"nickname,omitempty"`
	Addons          []AddonRequest `json:"addons"`
	StreamHost      string         `json:"streamHost,omitempty"` // the host to start with: "rubylight" = preview (Google Cloud only); empty = Sunshine
	BothHosts       bool           `json:"bothHosts,omitempty"`  // build both hosts in, with a switch (Google Cloud only)
}

type AddonRequest struct {
	ID string `json:"id"`
}

// ---- telemetry (the shared sample, see src/providers/shared/setupScript.ts) -

type Sample struct {
	T  int64          `json:"t"`
	C  *float64       `json:"c"`
	CM *float64       `json:"cm"`
	L  *float64       `json:"l"`
	M  []float64      `json:"m"`
	Sw *float64       `json:"sw"`
	D  []float64      `json:"d"`
	DR *float64       `json:"dr"`
	DW *float64       `json:"dw"`
	NI *float64       `json:"ni"`
	NO *float64       `json:"no"`
	G  map[string]any `json:"g"`
	GF *struct {
		N  string   `json:"n"`
		F  *float64 `json:"f"`
		Lo *float64 `json:"lo"`
		Ft *float64 `json:"ft"`
		P1 *float64 `json:"p1"`
		Sc *float64 `json:"sc"`
	} `json:"gf"`
	CT *float64   `json:"ct"`
	UP *float64   `json:"up"`
	X  int        `json:"x"`
	XL string     `json:"xl"`
	O  int        `json:"o"`
	F  []string   `json:"f"`
	K  []string   `json:"k"`
	P  [][]string `json:"p"`
	CC []float64  `json:"cc"`
	CS *float64   `json:"cs"`
	CW *float64   `json:"cw"`
	PR []*float64 `json:"pr"`
	DL []*float64 `json:"dl"`
	NE []float64  `json:"ne"`
	TX *float64   `json:"tx"`
	RT *struct {
		R *float64 `json:"r"`
		J *float64 `json:"j"`
		L *float64 `json:"l"`
		O int      `json:"o"`
	} `json:"rt"`
	GP [][]any `json:"gp"`
	SS *struct {
		B *float64 `json:"b"`
		E string   `json:"e"`
		D string   `json:"d"`
		R string   `json:"r"`
		F *float64 `json:"f"`
	} `json:"ss"`
	SP string `json:"sp"`
	SN *struct {
		E []string `json:"e"`
		X int      `json:"x"`
	} `json:"sn"`
}

// gnum / gstr read the GPU map's mixed number-and-text values.
func (s *Sample) gnum(k string) (float64, bool) {
	if s == nil || s.G == nil {
		return 0, false
	}
	v, ok := s.G[k].(float64)
	return v, ok
}

func (s *Sample) gstr(k string) string {
	if s == nil || s.G == nil {
		return ""
	}
	v, _ := s.G[k].(string)
	return v
}

type Alert struct {
	Level string `json:"level"`
	Key   string `json:"key"`
	Text  string `json:"text"`
}

type Usage struct {
	RunningMin   float64  `json:"runningMin"`
	StreamingMin float64  `json:"streamingMin"`
	IdleMin      float64  `json:"idleMin"`
	EverStreamed bool     `json:"everStreamed"`
	AutoStopMin  *float64 `json:"autoStopMin"`
	CostPerHour  *float64 `json:"costPerHour"`
}

type Telemetry struct {
	Samples     []Sample `json:"samples"`
	Latest      *Sample  `json:"latest"`
	Alerts      []Alert  `json:"alerts"`
	Note        string   `json:"note"`
	Frames      *Frames  `json:"frames"` // the stream running now: fps at each step (nil when nobody streams)
	Usage       *Usage   `json:"usage"`
	EgressPerGb *float64 `json:"egressPerGb"`
	DiskFullDay *float64 `json:"diskFullDays"`
}

// ---- connection / setup progress ------------------------------------------

type Stage struct {
	Percent float64 `json:"percent"`
	Key     string  `json:"key"`
	Message string  `json:"message"`
	Detail  string  `json:"detail"`
}

type Connection struct {
	Status      string `json:"status"`
	IP          string `json:"ipAddress"`
	SunshineURL string `json:"sunshineUrl"`
	Username    string `json:"username"`
	Password    string `json:"password"`
	Browser     struct {
		Desktop struct {
			URL       string `json:"url"`
			Available bool   `json:"available"`
		} `json:"desktop"`
		Play struct {
			URL       string `json:"url"`
			Available bool   `json:"available"`
		} `json:"play"`
	} `json:"browser"`
	Setup struct {
		Stages      []Stage `json:"stages"`
		Current     *Stage  `json:"current"`
		Ready       bool    `json:"ready"`
		Failed      bool    `json:"failed"`
		Stale       bool    `json:"stale"`
		Starting    bool    `json:"starting"` // set up earlier, only just booting: Sunshine isn't answering yet
		Interrupted bool    `json:"interrupted"`
		Stuck       bool    `json:"stuck"`
		StopReason  string  `json:"stopReason"`
	} `json:"setup"`
}

// ---- operations (the Activity log) ----------------------------------------

type OpSummary struct {
	ID          string `json:"id"`
	MachineID   string `json:"machine_id"`
	Provider    string `json:"provider"`
	Action      string `json:"action"`
	Title       string `json:"title"`
	Status      string `json:"status"`
	Error       any    `json:"error"`
	CreatedAt   string `json:"created_at"`
	FinishedAt  string `json:"finished_at"`
	LastMessage string `json:"last_message"`
}

type OpEvent struct {
	ID      int    `json:"id"`
	Level   string `json:"level"`
	Message string `json:"message"`
	Detail  string `json:"detail"`
	At      string `json:"created_at"`
}

type Operation struct {
	OpSummary
	Events []OpEvent `json:"events"`
}

// ---- your own PCs ----------------------------------------------------------

type LocalMachine struct {
	ID          string         `json:"id"`
	Name        string         `json:"name"`
	LanIP       string         `json:"lanIp"`
	Online      bool           `json:"online"`
	LastSeenAt  string         `json:"lastSeenAt"`
	Mac         string         `json:"mac"`
	AwayOK      bool           `json:"awayOk"`      // GGGH has tested this PC's internet address: it can be streamed from away from home
	DisplayMode string         `json:"displayMode"` // "mirror" or "headless": the PC's default for streaming
	StreamHost  string         `json:"streamHost"`  // the software on the PC: "sunshine" or "rubylight"
	Status      map[string]any `json:"status"`
}

// ---- the backend ------------------------------------------------------------

type Backend interface {
	Login(email, password string) (string, error)
	Me() (*User, error)
	Status() (*SystemStatus, error)
	Spend() (*Spend, error)
	Machines() ([]Machine, error)
	Options() (*Options, error)
	Telemetry(local bool, id string, minutes int) (*Telemetry, error)
	Connection(id string) (*Connection, error)
	// the log of streams (see sessions.go)
	Sessions(local bool, id string) ([]StreamSession, error)
	StartSession(local bool, id string, launch map[string]any) (string, error)
	EndSession(local bool, id, sessionID, stats string) error
	// Act runs a machine action (start, stop, shelve, restore, sync, update-script,
	// resume-setup, pair, nickname, pricing, quality) and returns the answer's fields.
	Act(id, action string, body map[string]any) (map[string]any, error)
	Delete(id string) (map[string]any, error)
	Launch(req LaunchReq) (machineID, opID string, err error)
	Operations(limit int, machineID string) ([]OpSummary, error)
	Operation(id string, after int) (*Operation, error)
	LocalMachines() ([]LocalMachine, error)
	// AddLocalMachine registers this computer as a local PC; the result carries the install command (macOS / Linux).
	AddLocalMachine(name string) (*NewLocalPC, error)
	// LocalCommand asks the PC's agent to do something (display-headless, display-set, display-restore...) and
	// waits up to waitSec seconds for the answer.
	LocalCommand(id, kind string, args map[string]any, waitSec int) (ok bool, message string, err error)
	// LocalAway returns the PC's internet address (for streaming away from home), or "" when GGGH has none.
	LocalAway(id string) (string, error)
	// SetLocalMode remembers "mirror" or "headless" as the PC's default.
	SetLocalMode(id, mode string) error
	// SwitchStreamHost turns a cloud machine built with both hosts over to "sunshine" or "rubylight".
	SwitchStreamHost(id, host string) (applies string, err error)
	// costs, billing and quotas
	Inventory(refresh bool) (*Inventory, error)
	CostsDaily(days int) ([]CostDay, error)
	CostsMonthly() (*CostsMonthly, error)
	CostsActuals(refresh bool) (*Recon, error)
	Invoices(refresh bool) ([]CloudInvoices, error)
	RegionAccess(refresh bool) (*RegionAccessResp, error)
	// asking a cloud for more quota, and following the request (see quota.go)
	StreamSettings() (*StreamSettings, error)
	SetStreamChoice(choice map[string]any) (*StreamSettings, error)
	QuotaRequests(provider string) (*QuotaReqs, error)
	QuotaPreview(provider, region, key string, want int) (*QuotaPreview, error)
	QuotaSend(provider, region, key string, want int, reason string) (*QuotaReq, error)
	// where every region is (the Infrastructure Map; public)
	Catalog() (*Catalog, error)
}

// APIError is a failed call, with the backend's own words and advice.
type APIError struct {
	Status int
	Msg    string
	Tip    string
}

func (e *APIError) Error() string {
	if e.Tip != "" {
		return fmt.Sprintf("%s %s", strings.TrimRight(e.Msg, ". "), e.Tip)
	}
	return e.Msg
}

var ErrUnauthorized = errors.New("signed out: your token is no longer valid")

func opIDOf(res map[string]any) string {
	if s, ok := res["operationId"].(string); ok {
		return s
	}
	return ""
}

// ---- costs and billing -----------------------------------------------------------

// flex reads a number that the backend sends as either a number or a string (Postgres decimals).
type flex float64

func (f *flex) UnmarshalJSON(b []byte) error {
	t := strings.Trim(string(b), "\" ")
	v, err := strconv.ParseFloat(t, 64)
	if err != nil {
		*f = 0
		return nil
	}
	*f = flex(v)
	return nil
}

type CostDay struct {
	Date    string `json:"date"`
	Compute flex   `json:"compute"`
	Egress  flex   `json:"egress"`
	Storage flex   `json:"storage"`
	Total   flex   `json:"total"`
}

type CostsMonthly struct {
	Total     flex `json:"total"`
	Breakdown []struct {
		Provider string `json:"provider"`
		Compute  flex   `json:"compute"`
		Egress   flex   `json:"egress"`
		Storage  flex   `json:"storage"`
	} `json:"breakdown"`
}

type InvItem struct {
	Provider     string  `json:"provider"`
	Type         string  `json:"type"`
	Name         string  `json:"name"`
	Region       string  `json:"region"`
	Status       string  `json:"status"`
	SizeGb       float64 `json:"sizeGb"`
	HourlyCost   float64 `json:"hourlyCost"`
	MonthlyCost  float64 `json:"monthlyCost"`
	Orphan       bool    `json:"orphan"`
	OrphanReason string  `json:"orphanReason"`
}

type Inventory struct {
	Totals struct {
		RunningMachines int     `json:"runningMachines"`
		Hourly          float64 `json:"hourly"`
		MonthlyStanding float64 `json:"monthlyStanding"`
		Orphans         int     `json:"orphans"`
		OrphanMonthly   float64 `json:"orphanMonthly"`
		OrphanHourly    float64 `json:"orphanHourly"`
	} `json:"totals"`
	ByCloud map[string]struct {
		Label    string  `json:"label"`
		Machines int     `json:"machines"`
		Running  int     `json:"running"`
		Hourly   float64 `json:"hourly"`
		Monthly  float64 `json:"monthly"`
	} `json:"byCloud"`
	Items []InvItem `json:"items"`
}

type ReconCloud struct {
	Provider string `json:"provider"`
	Label    string `json:"label"`
	Status   string `json:"status"` // ok | needs-setup | error | not-connected
	Error    *struct {
		Title string `json:"title"`
	} `json:"error"`
	DataThrough string `json:"dataThrough"`
	Actual      *struct {
		Amount   float64  `json:"amount"`
		Currency string   `json:"currency"`
		Usd      *float64 `json:"usd"`
	} `json:"actual"`
	EstimateMonthUsd float64  `json:"estimateMonthUsd"`
	DifferenceUsd    *float64 `json:"differenceUsd"`
	DifferencePct    *float64 `json:"differencePct"`
	Notes            []string `json:"notes"`
}

type Recon struct {
	Month    string       `json:"month"`
	Clouds   []ReconCloud `json:"clouds"`
	Forecast struct {
		SoFarUsd     float64 `json:"soFarUsd"`
		DailyRateUsd float64 `json:"dailyRateUsd"`
		ProjectedUsd float64 `json:"projectedUsd"`
		DaysElapsed  float64 `json:"daysElapsed"`
		DaysInMonth  float64 `json:"daysInMonth"`
		Basis        string  `json:"basis"`
	} `json:"forecast"`
}

type Invoice struct {
	ID       string   `json:"id"`
	Period   string   `json:"period"`
	Due      string   `json:"due"`
	Amount   *float64 `json:"amount"`
	Currency string   `json:"currency"`
	Status   string   `json:"status"`
}

type CloudInvoices struct {
	Provider string    `json:"provider"`
	Label    string    `json:"label"`
	Status   string    `json:"status"`
	Invoices []Invoice `json:"invoices"`
	Notes    []string  `json:"notes"`
}

// ---- regions and quotas ------------------------------------------------------------

type QuotaLine struct {
	Label string  `json:"label"`
	Limit float64 `json:"limit"`
	Used  float64 `json:"used"`
	Unit  string  `json:"unit"`
}

type PendingReq struct {
	Requested float64 `json:"requested"`
	Status    string  `json:"status"`
}

type QuotaDetail struct {
	Key     string       `json:"key"`
	Label   string       `json:"label"`
	Used    *float64     `json:"used"`
	Limit   float64      `json:"limit"`
	Unit    string       `json:"unit"`
	Unlocks []string     `json:"unlocks"`
	Pending []PendingReq `json:"pending"`
	Denied  []PendingReq `json:"denied"`
	Short   bool         `json:"short"`
	Request *struct {
		ConsoleURL   string `json:"consoleUrl"`
		ConsoleLabel string `json:"consoleLabel"`
		CLI          string `json:"cli"`
		Note         string `json:"note"`
	} `json:"request"`
}

type RunCell struct {
	OK    *bool  `json:"ok"`
	NA    bool   `json:"na"`
	InUse bool   `json:"inUse"`
	Why   string `json:"why"`
}

type RunRow struct {
	Label string             `json:"label"`
	Shape string             `json:"shape"`
	Cells map[string]RunCell `json:"cells"`
}

type RegionAccess struct {
	Region      string      `json:"region"`
	Name        string      `json:"name"`
	Status      string      `json:"status"`
	Summary     string      `json:"summary"`
	Quotas      []QuotaLine `json:"quotas"`
	Spot        *QuotaLine  `json:"spot"`
	SpotReady   *bool       `json:"spotReady"`
	MissingGPUs []string    `json:"missingGpus"`
	NotSold     []string    `json:"notSold"`
	Fix         *struct {
		Steps        []string `json:"steps"`
		ConsoleURL   string   `json:"consoleUrl"`
		ConsoleLabel string   `json:"consoleLabel"`
		CLI          string   `json:"cli"`
	} `json:"fix"`
	Run         []RunRow      `json:"run"`
	QuotaDetail []QuotaDetail `json:"quotaDetail"`
	PendingNote string        `json:"pendingNote"`
}

type CloudAccess struct {
	Provider  string `json:"provider"`
	Label     string `json:"label"`
	Connected bool   `json:"connected"`
	Error     *struct {
		Title string `json:"title"`
	} `json:"error"`
	Regions   []RegionAccess `json:"regions"`
	CheckedAt string         `json:"checkedAt"`
}

type RegionAccessResp struct {
	GeneratedAt string        `json:"generatedAt"`
	Clouds      []CloudAccess `json:"clouds"`
}
