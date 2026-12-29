'use client';
/**
 * Switch a Google Cloud machine that was built with BOTH Sunshine and Rubylight between them. The app tells the machine
 * (an instance metadata item); a watcher on it follows within about 15 seconds, restarts its streaming container and
 * puts the old host back if the new one does not answer. Pairings are kept per host, so switching back finds them again.
 */
import { useState } from 'react';
import { apiFetch, type ApiError } from '@/lib/auth';
import { HOST_LABEL, type StreamHost } from '@/lib/streamClient';

export default function StreamHostSwitch({ machineId, host, status, onChanged }: { machineId: string; host: StreamHost; status: string; onChanged: () => void }) {
  const [busy, setBusy] = useState<StreamHost | null>(null);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [shown, setShown] = useState<StreamHost>(host);
  const choose = async (h: StreamHost) => {
    if (h === shown || busy) return;
    if (status === 'running' && !window.confirm(`Switch this machine to ${HOST_LABEL[h]}? Its streaming container restarts (about a minute) and any stream ends.`)) return;
    setBusy(h); setNote(null);
    try {
      const r = await apiFetch<{ streamHost: StreamHost; applies: 'soon' | 'at the next start' }>(`/machines/${machineId}/stream-host`, { method: 'POST', body: { host: h } });
      setShown(r.streamHost);
      setNote({ ok: true, text: r.applies === 'soon'
        ? `${HOST_LABEL[h]} starts within about a minute. If it doesn’t answer, the machine goes back to ${HOST_LABEL[h === 'rubylight' ? 'sunshine' : 'rubylight']} by itself.`
        : `${HOST_LABEL[h]} will be used when the machine next starts.` });
      onChanged();
    } catch (e) {
      setNote({ ok: false, text: (e as ApiError)?.message || 'That didn’t work.' });
    } finally { setBusy(null); }
  };
  return (
    <div className="rounded border border-white/10 px-3 py-2 text-xs space-y-1.5 mb-3" aria-label="Streaming software on this machine">
      <p className="label">Streaming software on this machine</p>
      <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Streaming software">
        {(['sunshine', 'rubylight'] as StreamHost[]).map((h) => (
          <button key={h} type="button" role="radio" aria-checked={shown === h} disabled={!!busy}
            className={`px-3 py-1 rounded border disabled:opacity-50 ${shown === h ? 'border-neon-cyan text-neon-cyan' : 'border-white/10 text-slate-400 hover:text-slate-200'}`}
            onClick={() => choose(h)}>{busy === h ? 'Switching…' : HOST_LABEL[h]}{h === 'rubylight' ? ' (preview)' : ''}</button>
        ))}
      </div>
      <p className="text-slate-500">
        Both are installed on this machine and use the same address and ports; only one runs at a time, and each keeps its own pairings.
        {shown === 'rubylight' ? ' Rubylight pairs with Nightjar (not Moonlight) from outside the machine’s network, and the browser player isn’t set up for it.' : ''}
      </p>
      {note && <p role={note.ok ? 'status' : 'alert'} className={note.ok ? 'text-neon-lime' : 'text-neon-amber'}>{note.ok ? '' : '⚠ '}{note.text}</p>}
    </div>
  );
}
