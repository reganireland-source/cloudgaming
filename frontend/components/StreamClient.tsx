'use client';
/**
 * components/StreamClient.tsx: THE "WHICH APP DO YOU PLAY ON" CHOICE, AND NIGHTJAR'S PAIR AND LAUNCH STEPS
 *
 *   useStreamClient()      your saved choice (Moonlight until you pick Nightjar), shared by every card
 *   <StreamClientPicker/>  the two-way switch, with the install command for this computer
 *   <NightjarPair/>        Nightjar shows the PIN, you type it here, GGGH enters it on the machine's streaming host
 *   <NightjarLaunch/>      `nightjar --host <name> --app <app>`
 */

import { useCallback, useEffect, useState } from 'react';
import {
  CLIENT_LABEL, getStreamSettings, installCommand, isPin, nightjarLaunch, setStreamClient, type ClientOS, type StreamClient,
} from '@/lib/streamClient';

let shared: StreamClient | null = null;
const listeners = new Set<(c: StreamClient) => void>();

export function useStreamClient(): { client: StreamClient; ready: boolean; choose: (c: StreamClient) => Promise<void>; error: string | null } {
  const [client, setClient] = useState<StreamClient>(shared || 'moonlight');
  const [ready, setReady] = useState(shared !== null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const on = (c: StreamClient) => setClient(c);
    listeners.add(on);
    if (shared === null) {
      getStreamSettings().then((s) => { shared = s.client; setClient(s.client); setReady(true); listeners.forEach((l) => l(s.client)); })
        .catch(() => setReady(true));   // an older backend has no setting yet: Moonlight
    }
    return () => { listeners.delete(on); };
  }, []);
  const choose = useCallback(async (c: StreamClient) => {
    setError(null);
    const before = shared || 'moonlight';
    shared = c; listeners.forEach((l) => l(c));
    try { await setStreamClient(c); } catch (e) {
      shared = before; listeners.forEach((l) => l(before));
      setError(e instanceof Error ? e.message : 'Could not save that choice');
    }
  }, []);
  return { client, ready, choose, error };
}

export function StreamClientPicker({ os }: { os: ClientOS }) {
  const { client, choose, error } = useStreamClient();
  return (
    <div className="rounded border border-white/10 px-3 py-2 text-xs space-y-1.5" aria-label="The app you play on">
      <div className="flex flex-wrap items-center gap-2">
        <span className="label">You play on</span>
        <div className="flex gap-1" role="radiogroup" aria-label="The app you play on">
          {(['moonlight', 'nightjar'] as StreamClient[]).map((c) => (
            <button key={c} type="button" role="radio" aria-checked={client === c} onClick={() => choose(c)}
              className={`px-3 py-1 rounded border ${client === c ? 'border-neon-cyan text-neon-cyan' : 'border-white/10 text-slate-400 hover:text-slate-200'}`}>{CLIENT_LABEL[c]}</button>
          ))}
        </div>
        <span className="text-slate-500">
          {client === 'nightjar'
            ? 'Works with Sunshine and Rubylight. You pair inside the app and set the quality there.'
            : 'The classic app. GGGH builds the full stream command for you.'}
        </span>
      </div>
      <p className="text-slate-500">Install on this computer: <code className="font-mono text-slate-300 break-all">{installCommand(client, os)}</code></p>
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
