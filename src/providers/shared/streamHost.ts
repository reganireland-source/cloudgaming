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

/** Fill the pinned values into a script template (the placeholders are __RL_*__). */
export function withRubylightPins(script: string): string {
  return script
    .split('__RL_VERSION__').join(RUBYLIGHT.version)
    .split('__RL_WIN_URL__').join(RUBYLIGHT.winUrl)
    .split('__RL_WIN_SHA256__').join(RUBYLIGHT.winSha256)
    .split('__RL_DEB_URL__').join(RUBYLIGHT.linuxDebUrl)
    .split('__RL_DEB_SHA256__').join(RUBYLIGHT.linuxDebSha256);
}
