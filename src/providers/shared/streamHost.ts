/**
 * src/providers/shared/streamHost.ts: THE STREAMING SOFTWARE CHOICES
 *
 * A machine streams through a HOST (the program on the machine) to a CLIENT
 * (the app you play on). GGGH supports two of each:
 *
 *   host    sunshine (default)   Sunshine, from LizardByte
 *           rubylight            Rubylight 8.x: a Sunshine-compatible host written in Rust. Same
 *                                ports, same admin page and API on :47990, same sunshine.conf,
 *                                apps.json and sunshine_state.json; its own service, folders and
 *                                log on Windows, and a few different pairing calls.
 *   client  moonlight (default)  Moonlight (and its ports)
 *           nightjar             Nightjar: a Moonlight fork by the Rubylight author. It works with
 *                                both hosts. No `pair --pin` command line: pairing is in the app.
 *
 * What was researched, and what is still unverified: docs/stream-hosts.md
 */

export type StreamHost = 'sunshine' | 'rubylight';
export type StreamClient = 'moonlight' | 'nightjar';

export const STREAM_HOSTS: StreamHost[] = ['sunshine', 'rubylight'];
export const STREAM_CLIENTS: StreamClient[] = ['moonlight', 'nightjar'];

export const HOST_LABEL: Record<StreamHost, string> = { sunshine: 'Sunshine', rubylight: 'Rubylight' };
export const CLIENT_LABEL: Record<StreamClient, string> = { moonlight: 'Moonlight', nightjar: 'Nightjar' };

/** Anything that isn't a known host/client means the default, so old rows and old agents keep working. */
export const asStreamHost = (v: unknown): StreamHost => (v === 'rubylight' ? 'rubylight' : 'sunshine');
export const asStreamClient = (v: unknown): StreamClient => (v === 'nightjar' ? 'nightjar' : 'moonlight');

/**
 * How well each host and client work together, and where (what was actually tried: docs/stream-hosts.md).
 *   recommended  the pairing to use
 *   works        expected to work; Sunshine with Moonlight is what GGGH has always done
 *   limited      works only in some places: read the note
 * "cloud" and "local" say whether it applies to a cloud machine / to your own PC.
 */
export type ComboStatus = 'recommended' | 'works' | 'limited';
export interface StreamCombo { host: StreamHost; client: StreamClient; status: ComboStatus; cloud: boolean; local: boolean; note: string }

export const COMBOS: StreamCombo[] = [
  { host: 'sunshine', client: 'moonlight', status: 'works', cloud: true, local: true,
    note: 'The standard setup: everything in GGGH works, including the browser player and stream stats.' },
  { host: 'sunshine', client: 'nightjar', status: 'works', cloud: true, local: true,
    note: 'Nightjar works with Sunshine. Pairing is in the app (it shows a PIN you give GGGH). Not yet tried here with a real stream.' },
  { host: 'rubylight', client: 'nightjar', status: 'recommended', cloud: true, local: true,
    note: 'The pairing Rubylight is built for, and the only one that pairs over the internet. On a cloud machine this is a preview: it starts and answers, but a real stream is not yet tried, the browser player is not set up for it and it shows no stream stats.' },
  { host: 'rubylight', client: 'moonlight', status: 'limited', cloud: false, local: true,
    note: 'Rubylight pairs Moonlight only from the PC\'s own network, so a cloud machine cannot be paired this way. On your own PC it works when you pair from the same network.' },
];

export const comboFor = (host: StreamHost, client: StreamClient): StreamCombo =>
  COMBOS.find((c) => c.host === host && c.client === client) as StreamCombo;

/**
 * Rubylight is pinned to one release, like the NVIDIA driver: GGGH installs exactly this file, and refuses it if
 * its SHA-256 differs (the Windows installer also checks the publisher's signature). The hashes are from the
 * release's own SHA256SUMS / SHA256SUMS-linux files and GitHub's asset digests. To move to a new release,
 * change all five values together.
 */
export const RUBYLIGHT = {
  version: '8.1.7',
  repo: 'RamazanKara/Rubylight',
  winUrl: 'https://github.com/RamazanKara/Rubylight/releases/download/v8.1.7/rubylight-setup-8.1.7.exe',
  winSha256: '7000e40029108d662c4c09c09b205b2dd1a7541c40bfcf8d16fb06d70ab9be0d',
  linuxDebUrl: 'https://github.com/RamazanKara/Rubylight/releases/download/v8.1.7/rubylight-8.1.7-linux-x86_64.deb',
  linuxDebSha256: '9fe8b0dee23178a37496967ca1bcc21c2a11a913e01d4ae72c331f49a6b236a0',
} as const;

/**
 * What GGGH installs right now. It starts as the pinned release above and moves to Rubylight's newest release once
 * rubylightLatest.ts has read it (checked against its published SHA256SUMS). If that never works, the pin stays.
 */
export type RubylightPins = { version: string; winUrl: string; winSha256: string; linuxDebUrl: string; linuxDebSha256: string };
let livePins: RubylightPins = { ...RUBYLIGHT };
export const rubylightPins = (): RubylightPins => livePins;
export function setRubylightPins(p: RubylightPins): void { livePins = { ...p }; }

/** Fill the current values into a script template (the placeholders are __RL_*__). */
export function withRubylightPins(script: string): string {
  const p = livePins;
  return script
    .split('__RL_VERSION__').join(p.version)
    .split('__RL_WIN_URL__').join(p.winUrl)
    .split('__RL_WIN_SHA256__').join(p.winSha256)
    .split('__RL_DEB_URL__').join(p.linuxDebUrl)
    .split('__RL_DEB_SHA256__').join(p.linuxDebSha256);
}
