/**
 * Keep GGGH pointed at Rubylight's newest release.
 *
 * The newest release is read from github.com's own "latest" download links (no API key, no API rate limit):
 * SHA256SUMS names the Windows installer and its hash, SHA256SUMS-linux the .deb. Every machine installer GGGH hands out
 * (cloud setup scripts, the Windows and Linux agent installers) then installs exactly that file and refuses it if the
 * hash differs; the Windows installer also checks the publisher's signature. Nothing here ever throws: if GitHub cannot
 * be reached or the files look wrong, the last good value (at first the pinned release in streamHost.ts) stays.
 * Set RUBYLIGHT_PIN=1 to freeze GGGH on the pinned release.
 */
import { RUBYLIGHT, rubylightPins, setRubylightPins, type RubylightPins } from './streamHost';

const BASE = `https://github.com/${RUBYLIGHT.repo}/releases`;
const FRESH_MS = 60 * 60 * 1000;      // a good answer is used for an hour
const RETRY_MS = 5 * 60 * 1000;       // after a failure, try again in five minutes
const TIMEOUT_MS = 6000;

export const parseSums = (text: string): Map<string, string> => {
  const m = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const x = /^([0-9a-fA-F]{64})\s+\*?(\S+)\s*$/.exec(line.trim());
    if (x) m.set(x[2], x[1].toLowerCase());
  }
  return m;
};

const verParts = (v: string): number[] | null => {
  const x = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  return x ? [Number(x[1]), Number(x[2]), Number(x[3])] : null;
};
/** true when a is a newer release number than b */
export const isNewer = (a: string, b: string): boolean => {
  const x = verParts(a), y = verParts(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

/** Work out the pins from the two checksum files' text. Returns null when anything is missing or odd. */
export function pinsFromSums(windowsSums: string, linuxSumsFor: (version: string) => Promise<string>): Promise<RubylightPins | null> {
  return (async () => {
    const win = parseSums(windowsSums);
    let version = '';
    for (const name of win.keys()) {
      const x = /^rubylight-setup-(\d+\.\d+\.\d+)\.exe$/.exec(name);
      if (x && (!version || isNewer(x[1], version))) version = x[1];
    }
    if (!version) return null;
    const winSha = win.get(`rubylight-setup-${version}.exe`);
    const lin = parseSums(await linuxSumsFor(version));
    const debName = `rubylight-${version}-linux-x86_64.deb`;
    const debSha = lin.get(debName);
    if (!winSha || !debSha) return null;
    return {
      version,
      winUrl: `${BASE}/download/v${version}/rubylight-setup-${version}.exe`,
      winSha256: winSha,
      linuxDebUrl: `${BASE}/download/v${version}/${debName}`,
      linuxDebSha256: debSha,
    };
  })();
}

async function get(url: string): Promise<string> {
  const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS), headers: { 'user-agent': 'gggh' } });
  if (!r.ok) throw new Error(`${url} answered ${r.status}`);
  return r.text();
}

let checkedAt = 0;
let retryAt = 0;
let inflight: Promise<void> | null = null;

export async function refreshRubylightLatest(): Promise<void> {
  if (process.env.RUBYLIGHT_PIN === '1') return;
  try {
    // "latest" gives the Windows list (and so the version); the Linux list is then read from that exact release
    const winText = await get(`${BASE}/latest/download/SHA256SUMS`);
    const pins = await pinsFromSums(winText, (v) => get(`${BASE}/download/v${v}/SHA256SUMS-linux`));
    if (!pins) throw new Error('the release lists did not hold the installer and the .deb');
    // never go back below what GGGH was built and tested with
    if (!isNewer(pins.version, RUBYLIGHT.version) && pins.version !== RUBYLIGHT.version) throw new Error(`latest ${pins.version} is older than the pinned ${RUBYLIGHT.version}`);
    if (pins.version !== rubylightPins().version) console.log(`[rubylight] latest release is ${pins.version} (was ${rubylightPins().version})`);
    setRubylightPins(pins);
    checkedAt = Date.now();
  } catch (e) {
    retryAt = Date.now() + RETRY_MS;
    console.warn(`[rubylight] could not read the latest release, keeping ${rubylightPins().version}: ${(e as Error).message}`);
  }
}

/** Call before handing out a Rubylight installer. Cheap when the answer is fresh; never throws. */
export async function ensureRubylightFresh(): Promise<void> {
  if (process.env.RUBYLIGHT_PIN === '1') return;
  const now = Date.now();
  if (now - checkedAt < FRESH_MS || now < retryAt) return;
  inflight ??= refreshRubylightLatest().finally(() => { inflight = null; });
  await inflight;
}
