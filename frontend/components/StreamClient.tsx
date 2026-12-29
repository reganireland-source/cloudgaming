'use client';
/**
 * components/StreamClient.tsx: THE "WHICH APP DO YOU PLAY ON" CHOICE, AND NIGHTJAR'S PAIR AND LAUNCH STEPS
 *
 *   useStreamSettings()   your saved choices: the software on the machine (default Sunshine) and the app you play on (default Moonlight)
 *   useStreamClient()     just the app you play on, shared by every card
 *   <StreamClientPicker/> Stream settings: both choices, any pairing, what to expect, and the install command
 *   <NightjarPair/>        Nightjar shows the PIN, you type it here, GGGH enters it on the machine's streaming host
 *   <NightjarLaunch/>      `nightjar --host <name> --app <app>`
 */

import { useCallback, useEffect, useState } from 'react';
import {
  CLIENT_LABEL, HOST_LABEL, getStreamSettings, installCommand, isPin, nightjarLaunch, setStreamChoice, type ClientOS, type StreamClient, type StreamHost, type StreamSettings,
} from '@/lib/streamClient';

// One copy of the settings for the whole page: every card, form and picker reads and changes the same one.
let shared: StreamSettings | null = null;
const listeners = new Set<(s: StreamSettings) => void>();
const publish = (s: StreamSettings) => { shared = s; listeners.forEach((l) => l(s)); };
const FALLBACK: StreamSettings = { client: 'moonlight', host: 'sunshine', rubylight: { version: '' } }; // an older backend has no setting: the standard pair

export function useStreamSettings() {
  const [settings, setSettings] = useState<StreamSettings>(shared || FALLBACK);
  const [ready, setReady] = useState(shared !== null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    listeners.add(setSettings);
    if (shared === null) getStreamSettings().then((s) => { publish(s); setReady(true); }).catch(() => setReady(true));
    return () => { listeners.delete(setSettings); };
  }, []);
  const choose = useCallback(async (choice: { client?: StreamClient; host?: StreamHost }) => {
    setError(null);
    const before = shared || FALLBACK;
    publish({ ...before, ...choice, current: undefined }); // show the change at once; the server's answer follows
    try { publish(await setStreamChoice(choice)); } catch (e) {
      publish(before);
      setError(e instanceof Error ? e.message : 'Could not save that choice');
    }
  }, []);
  return {
    client: settings.client, host: settings.host || 'sunshine', current: settings.current, combos: settings.combos, rubylight: settings.rubylight,
    ready, error, chooseClient: (c: StreamClient) => choose({ client: c }), chooseHost: (h: StreamHost) => choose({ host: h }),
  };
}

/** Just the app you play on (what most cards need). */
export function useStreamClient(): { client: StreamClient; ready: boolean; choose: (c: StreamClient) => Promise<void>; error: string | null } {
  const { client, ready, error, chooseClient } = useStreamSettings();
  return { client, ready, choose: chooseClient, error };
}

const STATUS_STYLE: Record<string, string> = { recommended: 'text-neon-lime', works: 'text-slate-400', limited: 'text-neon-amber' };
const STATUS_WORD: Record<string, string> = { recommended: 'recommended pairing', works: 'works', limited: 'limited' };

/** Stream settings: the software on the machine (host) and the app you play on (client), any pairing, with what to expect. */
export function StreamClientPicker({ os }: { os: ClientOS }) {
  const { client, host, current, combos, rubylight, error, chooseClient, chooseHost } = useStreamSettings();
  const choice = <T extends string>(label: string, value: T, options: T[], names: Record<T, string>, onPick: (v: T) => void) => (
    <div className="flex flex-wrap items-center gap-2">
      <span className="label w-32">{label}</span>
      <div className="flex gap-1" role="radiogroup" aria-label={label}>
        {options.map((o) => (
          <button key={o} type="button" role="radio" aria-checked={value === o} onClick={() => onPick(o)}
            className={`px-3 py-1 rounded border ${value === o ? 'border-neon-cyan text-neon-cyan' : 'border-white/10 text-slate-400 hover:text-slate-200'}`}>{names[o]}</button>
        ))}
      </div>
    </div>
  );
  return (
    <div className="rounded border border-white/10 px-3 py-2 text-xs space-y-1.5" aria-label="Stream settings">
      <p className="label">Stream settings</p>
      {choice('Streaming software', host, ['sunshine', 'rubylight'] as StreamHost[], HOST_LABEL, chooseHost)}
      <p className="text-slate-500 pl-0 sm:pl-[8.5rem]">For machines and PCs you add or launch from now on (each one keeps the software it was set up with). You can still pick per machine.</p>
      {choice('You play on', client, ['moonlight', 'nightjar'] as StreamClient[], CLIENT_LABEL, chooseClient)}
      {current && (
        <p className="pl-0 sm:pl-[8.5rem]">
          <span className={STATUS_STYLE[current.status]}>{HOST_LABEL[current.host]} + {CLIENT_LABEL[current.client]}: {STATUS_WORD[current.status]}.</span>{' '}
          <span className="text-slate-500">{current.note}</span>
        </p>
      )}
      {combos && (
        <details className="pl-0 sm:pl-[8.5rem] text-slate-500">
          <summary className="cursor-pointer">All four pairings</summary>
          <ul className="mt-1 space-y-1">
            {combos.map((c) => (
              <li key={`${c.host}-${c.client}`}><span className={STATUS_STYLE[c.status]}>{HOST_LABEL[c.host]} + {CLIENT_LABEL[c.client]}</span>{' '}
                ({c.cloud ? 'cloud' : 'no cloud'}, {c.local ? 'your PCs' : 'not your PCs'}): {c.note}</li>
            ))}
          </ul>
        </details>
      )}
      {host === 'rubylight' && (
        <p className="text-slate-500">Rubylight goes on the <strong>streaming PC</strong>, not on this computer: open that PC&rsquo;s <strong>Settings</strong> under Local PCs and choose <em>Install Rubylight on this PC</em>, or pick Rubylight when you add a PC. Download page: <a className="text-neon-cyan hover:underline" href={`https://github.com/RamazanKara/Rubylight/releases/tag/v${rubylight?.version || ""}`} target="_blank" rel="noreferrer">Rubylight {rubylight?.version}</a>.</p>
      )}
      <p className="text-slate-500">Install {CLIENT_LABEL[client]} on this computer: <code className="font-mono text-slate-300 break-all">{installCommand(client, os)}</code></p>
      {error && <p role="alert" className="text-neon-amber">⚠ {error}</p>}
    </div>
  );
}

/** Nightjar shows a PIN while it waits; the person types that PIN here and GGGH enters it on the machine. */
export function NightjarPair({ address, hostLabel, busy, onSend }: { address: string; hostLabel: string; busy: boolean; onSend: (pin: string) => void }) {
  const [pin, setPin] = useState('');
  return (
    <div className="space-y-2 text-xs">
      <ol className="list-decimal pl-5 space-y-1 text-slate-300">
        <li>Open Nightjar, choose <strong>Add PC</strong> and enter <code className="font-mono text-neon-cyan">{address || 'the machine’s address'}</code>, then <strong>Pair</strong>.</li>
        <li>Nightjar shows a 4-digit PIN. Type it here: GGGH enters it into {hostLabel} for you (it keeps trying for 3 minutes).</li>
      </ol>
      <div className="flex items-center gap-2">
        <input className="input-neon px-2 py-1 w-24 font-mono tracking-widest text-center" inputMode="numeric" maxLength={4} placeholder="1234" aria-label="The PIN Nightjar shows"
          value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))} />
        <button type="button" className="btn-neon text-xs disabled:opacity-40" disabled={busy || !isPin(pin)} onClick={() => onSend(pin)}>{busy ? 'Sending…' : 'Send PIN'}</button>
      </div>
    </div>
  );
}

export function NightjarLaunch({ os, pcName, app, apps, onApp, copyBox }: {
  os: ClientOS; pcName: string; app: string; apps: string[]; onApp: (a: string) => void; copyBox: (text: string) => React.ReactNode;
}) {
  return (
    <div className="space-y-2 text-xs">
      <label className="block text-slate-400 space-y-1">
        <span className="block">What to open</span>
        <select className="input-neon px-2 py-1" value={app} aria-label="What to open" onChange={(e) => onApp(e.target.value)}>
          {apps.map((a) => <option key={a} value={a}>{a}</option>)}
        </select>
      </label>
      {copyBox(nightjarLaunch(os, pcName, app))}
      <p className="text-[0.7rem] text-slate-500 leading-relaxed">
        The PC must be saved and paired in Nightjar first; the name has to match the one Nightjar shows. It wakes a sleeping PC and resumes a running game.
        Resolution, frame rate, bitrate and HDR are set in Nightjar&apos;s own settings, not here.
        {os === 'macos' && <> On a Mac the first start needs <em>Open Anyway</em> under System Settings → Privacy &amp; Security. If Nightjar is already open, start the stream from its window.</>}
      </p>
    </div>
  );
}
