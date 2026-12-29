/**
 * Rubylight as the cloud machine's streaming host (preview). Only used when a machine is launched with
 * streamHost "rubylight"; the default Sunshine setup script is not touched (a test pins its exact text).
 *
 * How it fits the existing container (everything below was run on a real GCP L4 machine, 2026-12-29):
 *  - the pinned .deb is installed into the apps image (checksum-checked, Ubuntu 24.04 satisfies its libc 2.39);
 *  - its launcher REPLACES start-sunshine.sh, so supervisord's "sunshine" program, the container health check
 *    (/api/configLocale on 47990), the log file and the compose file all keep working unchanged;
 *  - it starts PipeWire + WirePlumber beside the desktop's PulseAudio (it does not replace it);
 *  - settings, pairings and the app list live in /cloudy/data/rubylight, on the machine's disk.
 * NOT verified: a real client streaming from it (the pairing and stream steps need a Nightjar client; classic
 * Moonlight cannot pair with Rubylight from outside its own network). See docs/stream-hosts.md.
 */
import { RUBYLIGHT, withRubylightPins } from './streamHost';

export const RUBYLIGHT_START_SH = String.raw`#!/usr/bin/env bash
# Rubylight in place of Sunshine (GGGH "stream host" preview). Runs under supervisord as the desktop user, as
# program "sunshine" so every other part of the machine (health check, logs, telemetry) finds it where it expects.
wait-x-availability.sh

CFG="$CLOUDYPAD_DATA_DIR/rubylight"          # on the machine's disk: pairings and settings survive a restart
mkdir -p "$CFG" "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR" 2>/dev/null || true

# Settings. Same file name and keys as Sunshine's. The admin page must be reachable from GGGH (it enters pairing PINs).
cat > "$CFG/sunshine.conf" <<CONF
sunshine_name = $SUNSHINE_SERVER_NAME
origin_web_ui_allowed = wan
min_log_level = info
lan_encryption_mode = 2
wan_encryption_mode = 2
CONF

# GGGH's app list (Steam, Chrome, Battle.net...) once, on the first start. Rubylight reads Sunshine's apps.json format;
# after that the list is the person's own to edit in the console.
if [[ ! -e "$CFG/.gggh-apps-seeded" && -f "$CLOUDYPAD_CONF_DIR/sunshine/apps.json" ]]; then
    # Rubylight wants "cmd" as text; GGGH's list writes an empty list for Desktop.
    python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));[a.__setitem__("cmd"," ".join(a["cmd"])) for a in d["apps"] if isinstance(a.get("cmd"),list)];json.dump(d,open(sys.argv[2],"w"),indent=2)' \
        "$CLOUDYPAD_CONF_DIR/sunshine/apps.json" "$CFG/apps.json" && touch "$CFG/.gggh-apps-seeded"
fi

# Rubylight takes game and desktop sound from PipeWire (the desktop's own audio, PulseAudio, keeps running beside it).
start_once() { pgrep -u "$(id -u)" -x "$1" >/dev/null 2>&1 || nohup "$@" >> "$CLOUDYPAD_LOG_DIR/$1.log" 2>&1 & }
start_once pipewire
sleep 1
start_once wireplumber
sleep 1

# The login GGGH enters pairing PINs with (Rubylight takes it up without a restart).
if [[ -n "$SUNSHINE_WEB_PASSWORD_BASE64" && -n "$SUNSHINE_WEB_USERNAME" ]]; then
    SUNSHINE_WEB_PASSWORD=$(echo "$SUNSHINE_WEB_PASSWORD_BASE64" | base64 -d)
    /usr/lib/rubylight/butterpollo --config-dir "$CFG" --creds "$SUNSHINE_WEB_USERNAME" "$SUNSHINE_WEB_PASSWORD"
fi

exec /usr/lib/rubylight/butterpollo --config-dir "$CFG"
`;

/** The Dockerfile lines that install Rubylight and swap the launcher (written by an unquoted heredoc: no dollar signs). */
const DOCKERFILE_ADD = String.raw`
# Rubylight stream host (preview): a pinned release, checked against its published checksum, replaces Sunshine's launcher.
RUN curl -fsSL --retry 3 -o /tmp/rubylight.deb __RL_DEB_URL__ \
 && echo "__RL_DEB_SHA256__  /tmp/rubylight.deb" | sha256sum -c - \
 && apt-get update && apt-get install -y --no-install-recommends /tmp/rubylight.deb \
 && rm -f /tmp/rubylight.deb && rm -rf /var/lib/apt/lists/*
COPY start-rubylight.sh /cloudy/bin/start-sunshine.sh
RUN chmod 755 /cloudy/bin/start-sunshine.sh && chown cloudy:cloudy /cloudy/bin/start-sunshine.sh && test -x /usr/lib/rubylight/butterpollo`;

const FILE_ANCHOR = 'cat > "$SUN_DIR/project/Dockerfile" <<DOCKERFILE';
const DOCKERFILE_END = String.raw`&& grep -q '^rm -f .*; envsubst <' /cloudy/bin/start-sunshine.sh
DOCKERFILE`;
const FALLBACK_LINE = `    say "WARNING: couldn't add Chrome, Discord and Battle.net - using the standard container"`;

/** Turn the Sunshine setup script into the Rubylight one. Throws if the script changed shape (so it can't half-apply). */
export function applyRubylightOverlay(script: string): string {
  const once = (text: string, what: string) => {
    const n = script.split(text).length - 1;
    if (n !== 1) throw new Error(`Rubylight overlay: expected one "${what}" in the setup script, found ${n}`);
  };
  once(FILE_ANCHOR, 'Dockerfile heredoc');
  once(DOCKERFILE_END, 'Dockerfile end');
  once(FALLBACK_LINE, 'build fallback');
  let out = script
    // the launcher file sits next to the Dockerfile in the build folder
    .replace(FILE_ANCHOR, () => `cat > "$SUN_DIR/project/start-rubylight.sh" <<'RLSTART'\n${RUBYLIGHT_START_SH}RLSTART\n${FILE_ANCHOR}`)
    // the install lines go at the end of the Dockerfile
    .replace(DOCKERFILE_END, () => `&& grep -q '^rm -f .*; envsubst <' /cloudy/bin/start-sunshine.sh${DOCKERFILE_ADD}\nDOCKERFILE`)
    // this machine is a Rubylight machine: a failed build must not quietly turn it into a Sunshine one
    .replace(FALLBACK_LINE, () => `    fail 70 "could not build the Rubylight container (see the build log above)"`);
  out = withRubylightPins(out);
  if (/__RL_/.test(out)) throw new Error('Rubylight overlay: an unfilled placeholder is left');
  return out;
}

export { RUBYLIGHT };
