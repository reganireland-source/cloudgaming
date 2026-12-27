'use client';

/**
 * components/StreamLog.tsx — THE FRAME RATE, STEP BY STEP
 *
 * "fps" is several numbers: what the game draws, what the machine sends, what reaches you and what your device
 * shows. The backend (src/services/StreamSessions.ts) works out which step is the limit and what to change; this
 * only draws it, so the web app and the terminal app always say the same.
 *   FramePath   one stream: live (in TelemetryPanel) or finished
 *   StreamLog   a machine's past streams, newest first; loads when opened
 */

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/auth';

interface Step { key: string; label: string; fps: number | null; note: string }
export interface Frames {
  path: Step[]; targetFps: number | null;
  verdict: { limit: string; ok: boolean; title: string; why: string; fixes: string[] };
  delay: { ms: number; bad: boolean; text: string } | null;
}
interface Session extends Frames {
  id: string; startedAt: string; live: boolean; seconds: number;
  summary: Record<string, number | null> | null;
}

const duration = (s: number) => (s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`);

export function FramePath({ frames }: { frames: Frames }) {
  const { path, verdict, delay, targetFps } = frames;
  const top = Math.max(targetFps || 0, ...path.map((p) => p.fps || 0)) || 1;
  return (
    <div className="space-y-2 text-xs">
      <ol className="grid gap-2 grid-cols-2 md:grid-cols-4">
        {path.map((p, i) => (
          <li key={p.key} className="min-w-0 rounded border border-white/10 px-2.5 py-2">
            <p className="text-[0.66rem] text-slate-500">{i + 1} · {p.label}</p>
            <p className="text-base font-semibold text-slate-100 tabular-nums">{p.fps == null ? '?' : Math.round(p.fps)} <span className="text-[0.68rem] font-normal text-slate-400">fps</span></p>
            <div className="h-1 my-1 rounded bg-white/5 overflow-hidden" aria-hidden><div className="h-full bg-neon-cyan" style={{ width: `${Math.min(100, ((p.fps || 0) / top) * 100)}%` }} /></div>
            <p className="text-[0.66rem] text-slate-500 break-words">{p.note}</p>
          </li>
        ))}
      </ol>
      <div className={`rounded border px-2.5 py-2 ${verdict.ok ? 'border-neon-lime/40 bg-neon-lime/[0.04]' : 'border-neon-amber/50 bg-neon-amber/[0.05]'}`}>
        <p className={`font-semibold ${verdict.ok ? 'text-neon-lime' : 'text-neon-amber'}`}>{verdict.ok ? '✓ ' : '▲ Limit: '}{verdict.title}</p>
        <p className="text-slate-300 mt-0.5">{verdict.why}</p>
        {!!verdict.fixes.length && <ul className="mt-1 list-disc pl-4 text-slate-300 space-y-0.5">{verdict.fixes.map((f) => <li key={f}>{f}</li>)}</ul>}
      </div>
      {delay && <p className={delay.bad ? 'text-neon-amber' : 'text-slate-400'}><span className="text-slate-500">Delay (not frame rate):</span> {delay.text}</p>}
    </div>
  );
}

const READINGS: Array<[string, string, string]> = [
  ['gpu', 'GPU', '%'], ['gpuPeak', 'peak', '%'], ['gpuTemp', 'up to', ' °C'], ['vramPct', 'video memory', '%'], ['topCore', 'busiest CPU core', '%'],
  ['ramPct', 'RAM', '%'], ['mbps', 'sent', ' Mbit/s'], ['pingMs', 'ping', ' ms'], ['lossPct', 'ping loss', '%'],
];

export default function StreamLog({ basePath }: { basePath: string }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<Session[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => apiFetch<Session[]>(`${basePath}/sessions`).then((l) => { setList(l); setError(null); }).catch((e) => setError(e?.message || 'Couldn’t read the stream log.')), [basePath]);
  useEffect(() => {
    if (!open) return;
    load();
    const t = setInterval(() => { if (document.visibilityState === 'visible') load(); }, 30_000);
    return () => clearInterval(t);
  }, [open, load]);
  return (
    <details onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)} className="rounded border border-white/10 px-2.5 py-2 text-xs">
      <summary className="cursor-pointer text-slate-300">Stream log: frame rate at each step, and what limited it</summary>
      <div className="mt-2 space-y-3">
        <p className="text-[0.7rem] text-slate-500">
          Each step can only pass on what the one before delivers, so the first big drop is the limit. Steps 3 and 4 are measured on the device you play on:
          they are recorded for streams started from the GGGH terminal app, or with the generated Mac / Linux command for your own PC.
        </p>
        {error && <p className="text-neon-amber">⚠ {error}</p>}
        {!list && !error && <p className="text-slate-500 animate-pulse">Reading…</p>}
        {list && !list.length && <p className="text-slate-500">No streams recorded yet.</p>}
        {list?.map((s, i) => {
          const head = `${new Date(s.startedAt).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} · ${duration(s.seconds)}${s.live ? ' · live' : ''}`;
          return (
            <details key={s.id} open={i === 0} className="border-t border-white/5 pt-2">
              <summary className="cursor-pointer tabular-nums text-slate-300">
                {head} <span className="text-slate-500">· {s.path.map((p) => (p.fps == null ? '?' : Math.round(p.fps))).join(' → ')}{s.targetFps ? ` of ${s.targetFps}` : ''} fps</span>{' '}
                <span className={s.verdict.ok ? 'text-neon-lime' : 'text-neon-amber'}>{s.verdict.ok ? '✓' : `▲ ${s.verdict.title}`}</span>
              </summary>
              <div className="mt-2 space-y-2">
                <FramePath frames={s} />
                <p className="text-slate-500 tabular-nums">Machine: {READINGS.filter(([k]) => s.summary?.[k] != null).map(([k, name, unit]) => `${name} ${Math.round(s.summary![k]!)}${unit}`).join(' · ') || 'no readings for this stream'}</p>
              </div>
            </details>
          );
        })}
      </div>
    </details>
  );
}
