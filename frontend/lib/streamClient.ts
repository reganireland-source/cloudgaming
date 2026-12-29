/**
 * lib/streamClient.ts: WHICH APP YOU PLAY ON (Moonlight or Nightjar)
 *
 * Both talk to both hosts (Sunshine and Rubylight). They differ in what you type:
 *   Moonlight  has a command line: `moonlight pair <ip> --pin <PIN>` and `moonlight stream ...` (lib/localCommand.ts)
 *   Nightjar   pairs inside the app (it shows the PIN; you give it to GGGH, which enters it on the host),
 *              and starts a stream from a saved, paired PC: `nightjar --host <name> --app <app>`.
 *              Quality is set in its own settings, not on the command line.
 * More in docs/stream-hosts.md.
 */

import { apiFetch } from '@/lib/auth';

export type StreamClient = 'moonlight' | 'nightjar';
export type StreamHost = 'sunshine' | 'rubylight';
export type ClientOS = 'macos' | 'linux' | 'windows';

export const CLIENT_LABEL: Record<StreamClient, string> = { moonlight: 'Moonlight', nightjar: 'Nightjar' };
export const HOST_LABEL: Record<StreamHost, string> = { sunshine: 'Sunshine', rubylight: 'Rubylight' };

export interface StreamCombo { host: StreamHost; client: StreamClient; status: 'recommended' | 'works' | 'limited'; cloud: boolean; local: boolean; note: string }
export interface StreamSettings {
  client: StreamClient;
  /** The software you prefer on a NEW machine or PC (it only pre-fills the add-PC and launch forms). */
  host?: StreamHost;
  combos?: StreamCombo[];
  /** How well your current host and app work together, and where. */
  current?: StreamCombo;
  rubylight: { version: string };
}

export const getStreamSettings = () => apiFetch<StreamSettings>('/stream-settings');
export const setStreamChoice = (choice: { client?: StreamClient; host?: StreamHost }) =>
  apiFetch<StreamSettings>('/stream-settings', { method: 'PUT', body: choice });
export const setStreamClient = (client: StreamClient) => setStreamChoice({ client });

/** Single-quote for sh. */
const sq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

/** The command that installs the app (macOS: Homebrew; Windows: the signed installer, silently; Linux: Flatpak). */
export function installCommand(client: StreamClient, os: ClientOS): string {
  if (client === 'moonlight') {
    return os === 'macos' ? 'brew install --cask moonlight'
      : os === 'linux' ? 'flatpak install flathub com.moonlight_stream.Moonlight'
        : 'winget install --id MoonlightGameStreamingProject.Moonlight -e';
  }
  return os === 'macos' ? 'brew install --cask ramazankara/tap/nightjar'
    : os === 'linux' ? 'flatpak install --user --from https://ramazankara.github.io/nightjar/flatpak/nightjar.flatpakref'
      : 'Download nightjar-desktop-<version>-windows-x86_64-setup.exe from github.com/RamazanKara/nightjar/releases/latest and run it';
}

/** Start a stream from a PC that is saved and paired in Nightjar. */
export function nightjarLaunch(os: ClientOS, pcName: string, app: string): string {
  const exe = os === 'macos' ? 'open -a Nightjar --args' : os === 'windows' ? '"%ProgramFiles%\\Nightjar\\nightjar.exe"' : 'nightjar';
  const q = (v: string) => (os === 'windows' ? `"${v.replace(/"/g, '')}"` : sq(v));
  return `${exe} --host ${q(pcName)} --app ${q(app)} --quit-on-exit`;
}

export const isPin = (v: string) => /^\d{4}$/.test(v);
