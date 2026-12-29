/**
 * A big badge that says which streaming software is running on a machine (Sunshine or Rubylight), with a simple logo
 * of its own, so it can be told at a glance. The logos are plain shapes drawn here, not the products' artwork.
 */
import { HOST_LABEL, type StreamHost } from '@/lib/streamClient';

export type HostState = 'live' | 'starting' | 'stopped' | 'down' | 'offline';

const LOOK: Record<StreamHost, { color: string; glow: string }> = {
  sunshine: { color: '#fbbf24', glow: 'rgba(251,191,36,0.22)' },
  rubylight: { color: '#fb3a63', glow: 'rgba(251,58,99,0.22)' },
};
const STATE_TEXT: Record<HostState, string> = {
  live: 'running now', starting: 'starting…', stopped: 'machine is stopped', down: 'not running', offline: 'PC is offline',
};

function Logo({ host, color }: { host: StreamHost; color: string }) {
  if (host === 'rubylight') {
    return (
      <svg viewBox="0 0 48 48" className="w-10 h-10" aria-hidden="true">
        <path d="M24 5 38 15 43 21 24 43 5 21 10 15Z" fill={color} fillOpacity="0.18" stroke={color} strokeWidth="2.2" strokeLinejoin="round" />
        <path d="M5 21H43M17 21 24 5 31 21 24 43 17 21M10 15 17 21M38 15 31 21" fill="none" stroke={color} strokeWidth="1.8" strokeLinejoin="round" />
      </svg>
    );
  }
  const rays = Array.from({ length: 8 }, (_, i) => i * 45);
  return (
    <svg viewBox="0 0 48 48" className="w-10 h-10" aria-hidden="true">
      <circle cx="24" cy="24" r="9" fill={color} fillOpacity="0.25" stroke={color} strokeWidth="2.4" />
      {rays.map((a) => <line key={a} x1="24" y1="6.5" x2="24" y2="12" stroke={color} strokeWidth="2.6" strokeLinecap="round" transform={`rotate(${a} 24 24)`} />)}
    </svg>
  );
}

export default function StreamHostBadge({ host, state, note }: { host: StreamHost; state: HostState; note?: string }) {
  const look = LOOK[host] || LOOK.sunshine;
  const h: StreamHost = host === 'rubylight' ? 'rubylight' : 'sunshine';
  const live = state === 'live' || state === 'starting';
  return (
    <div className="inline-flex items-center gap-3 rounded-xl border px-4 py-2.5 min-w-0"
      style={{ borderColor: look.color + (live ? 'aa' : '44'), background: `linear-gradient(135deg, ${look.glow}, transparent 70%)`, opacity: state === 'offline' ? 0.7 : 1 }}
      title={`${HOST_LABEL[h]} is the streaming software on this machine`}>
      <Logo host={h} color={look.color} />
      <div className="leading-tight">
        <div className="text-[0.62rem] uppercase tracking-label text-slate-400">Streaming software</div>
        <div className="text-xl font-extrabold tracking-wide" style={{ color: look.color }}>{HOST_LABEL[h].toUpperCase()}{h === 'rubylight' && <span className="ml-2 align-middle text-[0.6rem] font-semibold border rounded px-1.5 py-0.5" style={{ borderColor: look.color + '88' }}>PREVIEW</span>}</div>
        <div className="text-[0.7rem] text-slate-300 flex items-center gap-1.5">
          <span className={`inline-block w-2 h-2 rounded-full ${state === 'live' ? 'bg-neon-lime' : state === 'starting' ? 'bg-neon-amber animate-pulse' : 'bg-slate-500'}`} />
          {STATE_TEXT[state]}{note ? <span className="text-slate-500"> · {note}</span> : null}
        </div>
      </div>
    </div>
  );
}
