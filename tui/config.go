package main

import (
	"encoding/json"
	"os"
	"path/filepath"
)

// The one place the app writes to: a small JSON file with the API address and
// your sign-in token (permissions 600). Sign out (L) deletes the token.
type config struct {
	API       string  `json:"api"`
	Token     string  `json:"token"`
	Moonlight mlPrefs `json:"moonlight"`
	Client    string  `json:"client,omitempty"` // the app you play on: "moonlight" (default) or "nightjar"
	Away      bool    `json:"away,omitempty"`   // reach your own PCs at their internet address (when you are not on their network)
	Host      string  `json:"host,omitempty"`   // the software you prefer on NEW machines: "sunshine" (default) or "rubylight"

	NoAutoUpdate    bool  `json:"noAutoUpdate,omitempty"`    // true: do not update Nightjar by itself
	NightjarChecked int64 `json:"nightjarChecked,omitempty"` // when Nightjar was last checked for a newer release (unix seconds)
}

// mlPrefs: what the Moonlight launcher remembers (the web app keeps the screen in the browser).
type mlPrefs struct {
	Screen    string `json:"screen"`
	App       string `json:"app"`
	Windowed  bool   `json:"windowed"`
	Conn      string `json:"conn"`      // local PCs: "" = best, else a connection id
	NoWake    bool   `json:"noWake"`    // local PCs: don't wake the PC first
	NoMute    bool   `json:"noMute"`    // local PCs, Mirror on a Mac: don't mute this computer
	NoOverlay bool   `json:"noOverlay"` // local PCs: don't show Moonlight's performance overlay
	NoHDR     bool   `json:"noHdr"`     // local PCs: HDR is on unless you turned it off
	CloudHDR  bool   `json:"cloudHdr"`  // cloud machines: HDR is off unless you turned it on (they can't make it)
}

const defaultAPI = "https://cloudgaming-production.up.railway.app/api"

func configPath() string {
	dir, err := os.UserConfigDir()
	if err != nil {
		dir = "."
	}
	return filepath.Join(dir, "gggh", "tui.json")
}

func loadConfig() config {
	c := config{API: defaultAPI}
	if b, err := os.ReadFile(configPath()); err == nil {
		_ = json.Unmarshal(b, &c)
	}
	if c.API == "" {
		c.API = defaultAPI
	}
	return c
}

func saveConfig(c config) error {
	p := configPath()
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return err
	}
	b, _ := json.MarshalIndent(c, "", "  ")
	return os.WriteFile(p, b, 0o600)
}
