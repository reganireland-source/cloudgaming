'use client';

/**
 * ============================================================================
 * components/QuotaRequestButton.tsx — ASK A CLOUD FOR MORE QUOTA, FROM HERE
 * ============================================================================
 *
 * A small "Ask for more" button for one quota. It opens a panel that shows
 * exactly what will be sent and whether your saved key may send it, lets you
 * set the amount (the new total) and, for Google, the reason, then sends it.
 * GGGH keeps the request, so it shows (with who sent it, the reason and its
 * timeline) on the Quota request status page and in the TUI.
 *
 * Oracle has no API for this, so it isn't offered there (use the console link).
 * ============================================================================
 */

import { useState } from 'react';
import { previewQuotaRequest, sendQuotaRequest, type QuotaPreview, type QuotaRequestRecord } from '@/lib/regionAccess';
import type { ApiError } from '@/lib/auth';

export default function QuotaRequestButton({ provider, region, quotaKey, label, onSent }: {
  provider: string; region: string; quotaKey: string; label?: string; onSent?: (r: QuotaRequestRecord) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pv, setPv] = useState<QuotaPreview | null>(null);
  const [want, setWant] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fix, setFix] = useState<string[] | null>(null);
  const [sent, setSent] = useState<QuotaRequestRecord | null>(null);

  if (provider === 'oracle') return null;

  const start = async () => {
    setOpen(true); setError(null); setFix(null); setSent(null); setBusy(true);
    try {
      const p = await previewQuotaRequest(provider, region, quotaKey);
      setPv(p); setWant(String(p.suggested)); setReason(p.defaultReason);
    } catch (e) { setError((e as ApiError).message || 'Couldn’t prepare the request.'); }
    finally { setBusy(false); }
  };
  // Re-ask the cloud with the typed amount, so "exactly what is sent" and the permission check stay true.
  const refresh = async (n: number) => {
    if (!Number.isInteger(n) || n < 1) return;
    try { setPv(await previewQuotaRequest(provider, region, quotaKey, n)); setError(null); } catch (e) { setError((e as ApiError).message); }
  };
  const send = async () => {
    if (!pv) return;
    setBusy(true); setError(null); setFix(null);
    try {
      const r = await sendQuotaRequest(provider, region, quotaKey, Number(want), pv.needsReason ? reason : undefined);
      setSent(r); onSent?.(r);
    } catch (e) {
      const err = e as ApiError;
      setError(err.message || 'The request wasn’t sent.');
      setFix(err.body?.permission?.fix || null);
    } finally { setBusy(false); }
  };

  if (!open) {
    return <button type="button" onClick={start} className="text-neon-cyan border border-neon-cyan/40 rounded px-1.5 py-0.5 text-[0.7rem] hover:bg-neon-cyan/10">{label || 'Ask for more'}</button>;
  }
  const n = Number(want);
  const valid = Number.isInteger(n) && pv != null && n > pv.limit && n <= 10000;
  return (
    <div className="mt-1 rounded border border-neon-cyan/30 bg-neon-cyan/[0.04] p-2 space-y-2 text-xs text-slate-300 max-w-2xl">
      {sent ? (
        <>
          <p className="text-neon-lime">✓ Sent to {provider === 'gcp' ? 'Google' : provider === 'aws' ? 'AWS' : 'Azure'}: {sent.label} → {sent.requested} <span className="text-slate-500">({sent.status})</span></p>
          <p className="text-slate-500">Track it on the <a href="/quotas" className="text-neon-cyan hover:underline">Quota request status</a> page or in the terminal app. Approval can take minutes to a couple of days.</p>
          <button type="button" onClick={() => setOpen(false)} className="text-slate-400 hover:text-slate-200">Close</button>
        </>
      ) : !pv ? (
        error ? <p className="text-neon-amber">⚠ {error}</p> : <p className="animate-pulse text-slate-500">Checking what {provider.toUpperCase()} would accept…</p>
      ) : (
        <>
          <p><span className="text-slate-100">{pv.label}</span>: you have {pv.used == null ? '' : `${pv.used} used of `}{pv.limit} {pv.unit}.</p>
          {pv.waiting && <p className="text-neon-amber">⏳ A request for {pv.waiting.requested} is already waiting ({pv.waiting.status}). Sending another changes or is refused by the cloud.</p>}
          <label className="flex items-center gap-2">New total {pv.unit}
            <input type="number" min={pv.limit + 1} value={want} onChange={(e) => setWant(e.target.value)} onBlur={() => refresh(Number(want))} className="input-neon px-2 py-1 w-24" />
            <span className="text-slate-500">(suggested {pv.suggested})</span>
          </label>
          {pv.needsReason && (
            <label className="block">Reason <span className="text-slate-500">(sent to Google with {pv.email || 'your email'})</span>
              <textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} maxLength={1000} className="input-neon px-2 py-1 w-full mt-1" />
            </label>
          )}
          <details>
            <summary className="cursor-pointer text-slate-400">What will be sent</summary>
            <pre className="mt-1 overflow-x-auto rounded bg-black/40 border border-white/10 p-2 text-[0.68rem] whitespace-pre-wrap break-all">{pv.call.api}{'\n'}{JSON.stringify(pv.call.body, null, 2)}</pre>
          </details>
          <p className={pv.permission.can === false ? 'text-neon-pink' : pv.permission.can ? 'text-neon-lime' : 'text-slate-400'}>
            {pv.permission.can === false ? '✗' : pv.permission.can ? '✓' : '?'} {pv.permission.why}
          </p>
          {(fix || pv.permission.fix)?.map((f) => <pre key={f} className="overflow-x-auto rounded bg-black/40 border border-white/10 p-2 text-[0.68rem] whitespace-pre-wrap break-all">{f}</pre>)}
          {error && <p className="text-neon-amber">⚠ {error}</p>}
          <div className="flex gap-2">
            <button type="button" onClick={send} disabled={busy || !valid || pv.permission.can === false} className="btn-neon text-xs disabled:opacity-40">{busy ? 'Sending…' : `Send request for ${valid ? n : '…'}`}</button>
            <button type="button" onClick={() => setOpen(false)} className="text-slate-400 hover:text-slate-200">Cancel</button>
          </div>
        </>
      )}
    </div>
  );
}
