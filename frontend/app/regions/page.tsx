'use client';

/**
 * ============================================================================
 * app/regions/page.tsx — YOUR CLOUD REGIONS & PERMISSIONS
 * ============================================================================
 *
 * One view of "where can I actually launch?" across every cloud. The backend
 * asks each connected cloud directly (quota and region APIs — the same thing
 * the CLI commands on Config do) and returns, for every region the app
 * supports: Ready / No GPU quota / Region not enabled / Couldn't check /
 * Cloud not connected, plus the exact fix (steps, console link, CLI).
 *
 * Layout: rows are places (nearby regions from different clouds grouped,
 * e.g. "Singapore" = GCP + AWS + Azure Southeast Asia + Oracle), columns are
 * the four clouds. Tap a cell for its detail. If you picked a place on
 * Recon, places are sorted by estimated ping from there.
 * ============================================================================
 */

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import CloudLogo from '@/components/CloudLogo';
import MegaQuotaCommand from '@/components/MegaQuotaCommand';
import QuotaRequestButton from '@/components/QuotaRequestButton';
import { useAuth } from '@/components/AuthProvider';
import { fillCommand, useCommandContext } from '@/lib/commandContext';
import { ACCESS_STYLE, RUN_MODES, quotaInUse, runRegionCheck, type AccessReport, type AccessStatus, type RegionAccess, type RunCell, type CheckLine } from '@/lib/regionAccess';

const CLOUDS = [
  { id: 'gcp', short: 'GCP', color: '#3987e5' },
  { id: 'aws', short: 'AWS', color: '#c98500' },
  { id: 'azure', short: 'Azure', color: '#199e70' },
  { id: 'oracle', short: 'Oracle', color: '#d55181' },
];
// Best-first, for a cell holding several regions of one cloud.
const ORDER: AccessStatus[] = ['ready', 'no-quota', 'unknown', 'not-enabled', 'not-offered', 'not-connected'];
const CLUSTER_KM = 300;

function km(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const r = Math.PI / 180;
  const x = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lng - a.lng) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(x)));
}
const pingMs = (d: number) => Math.round(5 + d * 0.015); // same estimate as Recon and the map
/** Rough world region of a place, for grouping (not political). */
const area = ({ lat, lng }: { lat: number; lng: number }) =>
  lng < -30 ? 'Americas'
  : lng > 110 && lat < -10 ? 'Oceania'
  : lat > 12 && lat < 42 && lng > 34 && lng < 62 ? 'Middle East'
  : lat < 35 && lng > -20 && lng < 52 ? 'Africa'
  : lng > 60 ? 'Asia'
  : 'Europe';

type SortBy = 'distance' | 'city' | 'region';
const SORTS: Array<{ id: SortBy; label: string }> = [
  { id: 'distance', label: 'Distance' }, { id: 'city', label: 'City A–Z' }, { id: 'region', label: 'Region' },
];
const cityOf = (name: string) => name.replace(/\s*\(.*\)$/, '').replace(/^Ashburn$/, 'N. Virginia');

interface Cell { provider: string; regions: RegionAccess[] }
interface Place { key: string; label: string; area: string; lat: number; lng: number; cells: Record<string, Cell> }

/** Group nearby regions from all clouds into places. */
function buildPlaces(report: AccessReport): Place[] {
  const places: Place[] = [];
  for (const cloud of report.clouds) {
    for (const r of cloud.regions) {
      let p = places.find((x) => km(x, r) <= CLUSTER_KM);
      if (!p) { p = { key: r.region, label: cityOf(r.name), area: area(r), lat: r.lat, lng: r.lng, cells: {} }; places.push(p); }
      (p.cells[cloud.provider] ||= { provider: cloud.provider, regions: [] }).regions.push(r);
    }
  }
  return places;
}
const best = (c?: Cell): AccessStatus | null =>
  c ? [...c.regions].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status))[0].status : null;

export default function RegionsPage() {
  const { user, loading: authLoading } = useAuth();
  const [report, setReport] = useState<AccessReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<{ place: string; provider: string } | null>(null);
  const [me, setMe] = useState<{ lat: number; lng: number; label: string } | null>(null);
  const [sortBy, setSortBy] = useState<SortBy>('distance');
  const [locating, setLocating] = useState(false);
  const [locateNote, setLocateNote] = useState<string | null>(null);
  const pickSort = (v: SortBy) => { setSortBy(v); try { localStorage.setItem('regions.sort', v); } catch { /* ignore */ } };
  // Same saved place as Recon ("recon.place"), so both pages agree.
  const savePlace = useCallback((p: { lat: number; lng: number; label: string; source: string }) => {
    setMe(p);
    try { localStorage.setItem('recon.place', JSON.stringify(p)); } catch { /* ignore */ }
  }, []);
  /** Where am I? quiet: only the no-prompt guess from the internet connection. */
  const locate = useCallback(async (quiet: boolean) => {
    setLocating(true); setLocateNote(null);
    try {
      const geo = await fetch('/api/geo').then((res) => res.json()).catch(() => ({ available: false }));
      if (geo.available) {
        savePlace({ label: [geo.city, geo.region, geo.country].filter(Boolean).join(', ') || 'Your connection', lat: geo.lat, lng: geo.lng, source: 'ip' });
        return;
      }
      if (quiet) return;
      if (!navigator.geolocation) throw new Error('This browser can’t share its location.');
      const pos = await new Promise<GeolocationPosition>((ok, fail) => navigator.geolocation.getCurrentPosition(ok, fail, { timeout: 10000, maximumAge: 600000 }));
      savePlace({ label: 'Your location', lat: pos.coords.latitude, lng: pos.coords.longitude, source: 'gps' });
    } catch (e: any) {
      if (!quiet) setLocateNote(e?.code === 1 ? 'Location permission was refused — set your place on Recon instead.' : (e?.message || 'Couldn’t find your location.'));
    } finally { setLocating(false); }
  }, [savePlace]);

  // Live log of the check: every cloud API call as it happens.
  const [lines, setLines] = useState<CheckLine[]>([]);
  const { ctx } = useCommandContext(!!user);
  const [showLog, setShowLog] = useState(false);
  const load = useCallback(async (refresh = false) => {
    setBusy(true);
    setLines([]);
    try { setReport(await runRegionCheck(refresh, (l) => setLines((prev) => [...prev, ...l]))); setError(null); }
    catch (e: any) { setError(e?.message || 'Couldn’t check your clouds.'); }
    finally { setBusy(false); }
  }, []);
  useEffect(() => { if (user) load(); }, [user, load]);
  useEffect(() => {
    let known = false;
    try {
      const s = localStorage.getItem('recon.place');
      if (s) { const p = JSON.parse(s); setMe({ lat: p.lat, lng: p.lng, label: p.label }); known = true; }
      const saved = localStorage.getItem('regions.sort') as SortBy | null;
      if (saved && SORTS.some((x) => x.id === saved)) setSortBy(saved);
    } catch { /* ignore */ }
    // Distance is the default sort: find a location without prompting if none is saved.
    if (!known) locate(true);
  }, [locate]);

  const places = useMemo(() => {
    if (!report) return [];
    const list = buildPlaces(report);
    const byCity = (a: Place, b: Place) => a.label.localeCompare(b.label);
    if (sortBy === 'distance' && me) return list.sort((a, b) => km(me, a) - km(me, b));
    if (sortBy === 'region') {
      // Regions ordered by their nearest place when we know where you are, else A–Z.
      const regionKey = (x: string) => (me ? Math.min(...list.filter((p) => p.area === x).map((p) => km(me, p))) : 0);
      const order = Array.from(new Set(list.map((p) => p.area))).sort((a, b) => regionKey(a) - regionKey(b) || a.localeCompare(b));
      return list.sort((a, b) => order.indexOf(a.area) - order.indexOf(b.area) || (me ? km(me, a) - km(me, b) : byCity(a, b)));
    }
    return list.sort(byCity);
  }, [report, me, sortBy]);

  if (authLoading) return <p className="font-mono text-sm text-neon-cyan animate-pulse">&gt; LOADING…</p>;
  if (!user) {
    return (
      <div className="space-y-3">
        <h1 className="text-xl font-bold neon-text font-mono">[ REGIONS ]</h1>
        <p className="text-sm text-slate-400"><Link href="/login?next=/regions" className="text-neon-cyan hover:underline">Sign in</Link> to see where your clouds let you launch.</p>
      </div>
    );
  }

  const counts = (provider: string) => {
    const c = report?.clouds.find((x) => x.provider === provider);
    const n: Partial<Record<AccessStatus, number>> = {};
    for (const r of c?.regions || []) n[r.status] = (n[r.status] || 0) + 1;
    return { cloud: c, n };
  };
  const openCell = open && places.find((p) => p.key === open.place)?.cells[open.provider];

  return (
    <div className="space-y-4 sm:space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold neon-text mb-1 font-mono">[ REGIONS ]</h1>
          <p className="text-sm text-slate-400 max-w-2xl short:hidden">Where each of your clouds will let you launch a GPU machine: quota, region switched on, keys connected. Checked live with each cloud; tap a cell for what to do.</p>
        </div>
        <button type="button" onClick={() => load(true)} disabled={busy} className="btn-neon text-xs">{busy ? 'Checking…' : '↻ Re-check'}</button>
      </div>

      {error && <p className="text-sm text-neon-amber">⚠ {error}</p>}

      {report && (busy || lines.length > 0) && (
        busy ? <CheckLog lines={lines} running /> : (
          <div>
            <button type="button" onClick={() => setShowLog((v) => !v)} className="text-[0.7rem] font-mono text-slate-500 hover:text-neon-cyan">
              {showLog ? '▾' : '▸'} check log · {lines.filter((l) => l.level === 'call').length} API calls · {((lines[lines.length - 1]?.ms || 0) / 1000).toFixed(1)} s
            </button>
            {showLog && <div className="mt-2"><CheckLog lines={lines} running={false} /></div>}
          </div>
        )
      )}

      {!report ? (
        <CheckLog lines={lines} running={busy} />
      ) : (
        <>
          {/* ---- Per-cloud summary ---- */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
            {CLOUDS.map((c) => {
              const { cloud, n } = counts(c.id);
              return (
                <div key={c.id} className="rounded border border-white/10 bg-white/[0.02] px-3 py-2 min-w-0">
                  <p className="flex items-center gap-1.5 text-sm text-slate-100"><CloudLogo provider={c.id} size={18} />{cloud?.label || c.short}</p>
                  {!cloud?.connected ? (
                    <p className="text-[0.7rem] text-slate-500 mt-0.5">Not connected · <Link href="/settings" className="text-neon-cyan hover:underline">add keys</Link></p>
                  ) : cloud.error ? (
                    <p className="text-[0.7rem] text-neon-amber mt-0.5">Couldn’t check: {cloud.error.title}</p>
                  ) : (
                    <p className="text-[0.7rem] text-slate-400 mt-0.5 tabular-nums">
                      <span className="text-neon-lime">{n.ready || 0} ready</span>
                      {n['no-quota'] ? <> · <span className="text-neon-amber">{n['no-quota']} no quota</span></> : null}
                      {n['not-enabled'] ? <> · <span className="text-neon-pink">{n['not-enabled']} off</span></> : null}
                      {n.unknown ? <> · {n.unknown} unchecked</> : null}
                      {n['not-offered'] ? <> · <span className="text-slate-500">{n['not-offered']} not sold</span></> : null}
                    </p>
                  )}
                </div>
              );
            })}
          </div>

          <MegaQuotaCommand report={report} ctx={ctx} me={me} />

          {/* ---- Legend ---- */}
          <ul className="grid grid-cols-2 gap-x-3 gap-y-1.5 sm:flex sm:flex-wrap text-[0.7rem] text-slate-400" aria-label="Legend">
            {(Object.keys(ACCESS_STYLE) as AccessStatus[]).map((s) => (
              <li key={s} className="inline-flex items-center gap-1"><Chip status={s} mode="icon" /> {ACCESS_STYLE[s].label}</li>
            ))}
            <li className="inline-flex items-center gap-1"><Chip status="no-quota" mode="icon" inUse /> {IN_USE_STYLE.label}</li>
            <li className="inline-flex items-center gap-1"><span className="inline-block w-6 text-center text-slate-600">·</span> Cloud has no region here</li>
            <li className="col-span-2 sm:hidden text-slate-500">Tap a symbol in the table for the details and the fix.</li>
          </ul>

          {/* ---- Sort ---- */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span className="text-[0.7rem] uppercase tracking-label text-slate-500">Sort</span>
            <div role="radiogroup" aria-label="Sort places" className="inline-flex rounded border border-white/10 overflow-hidden">
              {SORTS.map((o) => (
                <button key={o.id} type="button" role="radio" aria-checked={sortBy === o.id} onClick={() => pickSort(o.id)}
                  className={`px-2.5 py-1 text-xs border-l first:border-l-0 border-white/10 ${sortBy === o.id ? 'bg-neon-cyan/10 text-neon-cyan' : 'text-slate-400 hover:text-slate-200'}`}>
                  {o.label}
                </button>
              ))}
            </div>
            {me ? (
              <span className="text-[0.7rem] text-slate-500">📍 {me.label} · <button type="button" onClick={() => locate(false)} className="text-neon-cyan hover:underline">{locating ? 'locating…' : 'update'}</button></span>
            ) : (
              <button type="button" onClick={() => locate(false)} className="text-[0.7rem] text-neon-cyan hover:underline">{locating ? 'Locating…' : '📍 Use my location for distance'}</button>
            )}
            {!me && sortBy === 'distance' && !locating && <span className="text-[0.7rem] text-slate-500">(showing A–Z until your location is known)</span>}
            {locateNote && <span className="text-[0.7rem] text-neon-amber">{locateNote}</span>}
          </div>

          {/* ---- Places × clouds ---- */}
          <div className="rounded-lg border border-white/10 overflow-hidden">
            <table className="w-full text-sm table-fixed">
              <thead>
                <tr className="text-left text-[0.7rem] uppercase tracking-label text-slate-500 bg-white/[0.03]">
                  <th className="py-2 pl-2.5 pr-1 font-normal">{sortBy === 'distance' && me ? <>Nearest to {me.label.split(',')[0]}</> : sortBy === 'region' ? 'Place by region' : 'Place'}</th>
                  {CLOUDS.map((c) => <th key={c.id} className="py-2 px-0.5 font-normal text-center w-10 sm:w-28"><span className="inline-flex flex-col sm:flex-row items-center gap-1"><CloudLogo provider={c.id} size={18} /><span className="hidden sm:inline">{c.short}</span></span></th>)}
                </tr>
              </thead>
              <tbody>
                {places.map((p, i) => {
                  const isOpen = open?.place === p.key && openCell;
                  const newRegion = sortBy === 'region' && (i === 0 || places[i - 1].area !== p.area);
                  return (
                    <Fragment key={p.key}>
                      {newRegion && (
                        <tr className="bg-white/[0.04]">
                          <td colSpan={5} className="py-1 pl-2.5 text-[0.7rem] uppercase tracking-label text-neon-cyan/80">
                            {p.area} <span className="text-slate-500 normal-case tracking-normal">· {places.filter((x) => x.area === p.area).length} places</span>
                          </td>
                        </tr>
                      )}
                      <tr className="border-t border-white/5">
                        <td className="py-1.5 pl-2.5 pr-1 min-w-0">
                          <p className="text-slate-100 truncate leading-tight">{p.label}</p>
                          <p className="text-[0.68rem] text-slate-500 tabular-nums">{me ? `~${pingMs(km(me, p))} ms` : ''}{me && sortBy !== 'region' ? ' · ' : ''}{sortBy !== 'region' || !me ? p.area : ''}</p>
                        </td>
                        {CLOUDS.map((c) => {
                          const cell = p.cells[c.id];
                          const st = best(cell);
                          const full = st === 'no-quota' && !!cell && cell.regions.filter((r) => r.status === 'no-quota').every(quotaInUse);
                          const sel = open?.place === p.key && open.provider === c.id;
                          return (
                            <td key={c.id} className="py-1.5 px-0.5 text-center">
                              {st ? (
                                <button type="button" onClick={() => setOpen(sel ? null : { place: p.key, provider: c.id })}
                                  aria-expanded={sel} aria-label={`${c.short} ${p.label}: ${full ? IN_USE_STYLE.label : ACCESS_STYLE[st].label}`}
                                  className={`rounded ${sel ? 'ring-1 ring-neon-cyan' : ''}`}>
                                  <Chip status={st} inUse={full} />
                                </button>
                              ) : <span className="text-slate-600" title={`${c.short} has no region here`}>·</span>}
                            </td>
                          );
                        })}
                      </tr>
                      {isOpen && (
                        <tr className="bg-white/[0.02]">
                          <td colSpan={5} className="px-2.5 py-3">
                            <Detail cell={openCell!} onSent={() => load(false)} cloudLabel={report.clouds.find((x) => x.provider === open!.provider)?.label || open!.provider} onClose={() => setOpen(null)} />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          <p className="text-[0.72rem] text-slate-500">
            Checked {new Date(report.generatedAt).toLocaleTimeString()} (results are kept 10 minutes; Re-check asks again).
            Quota is what your account is <em>allowed</em>; a region can still be temporarily out of GPUs, which only shows up when you launch.
            New to quotas? The <Link href="/settings" className="text-neon-cyan hover:underline">Config</Link> page has step-by-step guides for each cloud.
          </p>
        </>
      )}
    </div>
  );
}

/**
 * Status chip. "icon" = the symbol only (legend); "auto" = symbol only on
 * phones, where four columns of words don't fit, and symbol + word from
 * 640px; "full" = always both (detail panel).
 */
/** Quota exists but your own running machines are using all of it. */
const IN_USE_STYLE = { icon: '◐', label: 'Quota in use by your machines', short: 'In use', className: ACCESS_STYLE['no-quota'].className };

function Chip({ status, mode = 'auto', inUse = false }: { status: AccessStatus; mode?: 'icon' | 'auto' | 'full'; inUse?: boolean }) {
  const s = inUse && status === 'no-quota' ? IN_USE_STYLE : ACCESS_STYLE[status];
  const size = mode === 'icon' ? 'w-6' : mode === 'auto' ? 'w-7 h-6 sm:w-auto sm:h-auto sm:min-w-[1.5rem]' : 'min-w-[1.5rem]';
  return (
    <span className={`inline-flex items-center justify-center gap-1 rounded border px-1 py-0.5 text-[0.66rem] uppercase tracking-label whitespace-nowrap ${s.className} ${size}`}>
      <span aria-hidden className="font-bold">{s.icon}</span>
      {mode !== 'icon' && <span className={mode === 'auto' ? 'hidden sm:inline' : ''}>{s.short}</span>}
    </span>
  );
}

function Detail({ cell, cloudLabel, onClose, onSent }: { cell: { provider?: string; regions: RegionAccess[] }; cloudLabel: string; onClose: () => void; onSent: () => void }) {
  const { user } = useAuth();
  const { ctx } = useCommandContext(!!user); // fills the email etc. into commands
  return (
    <div className="space-y-3">
      {cell.regions.map((r) => (
        <div key={r.region} className="space-y-1.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="text-sm text-slate-100">{cloudLabel} · {r.name}</p>
              <p className="text-[0.7rem] text-slate-500 font-mono break-all">{r.region}</p>
            </div>
            <Chip status={r.status} mode="full" inUse={quotaInUse(r)} />
          </div>
          <p className="text-xs text-slate-300">{r.summary}</p>
          {!!r.notSold?.length && r.status !== 'not-offered' && (
            <p className="text-[0.7rem] text-slate-400">⊘ {r.notSold.join(' and ')} machines aren’t sold in this region — only the other GPU{r.notSold.length > 1 ? 's' : ''} can launch here.</p>
          )}
          {r.run && <RunGrid r={r} />}
          {r.quotaDetail && <QuotaList r={r} provider={cell.provider || ''} onSent={onSent} />}
          {!r.quotaDetail && (r.quotas.length > 0 || r.spot) && (
            <ul className="text-[0.7rem] text-slate-400 tabular-nums space-y-0.5">
              {r.quotas.map((q) => <QuotaRow key={q.label} q={q} />)}
              {r.spot && <QuotaRow q={r.spot} suffix={r.spotReady === false ? ' — too low for a spot machine' : r.spotReady ? ' — spot OK' : ''} />}
            </ul>
          )}
          {r.fix && (
            <div className="rounded border border-white/10 p-2 space-y-1.5">
              <p className="label">What to do</p>
              <ol className="list-decimal pl-4 text-xs text-slate-300 space-y-0.5">
                {r.fix.steps.map((s, i) => <li key={i}>{s}</li>)}
              </ol>
              {r.fix.consoleUrl && (
                <a href={r.fix.consoleUrl} target="_blank" rel="noreferrer" className="inline-block text-xs text-neon-cyan hover:underline">{r.fix.consoleLabel || 'Open the console'} ↗</a>
              )}
              {r.fix.cli && <Cli text={fillCommand(r.fix.cli, ctx)} />}
            </div>
          )}
        </div>
      ))}
      <button type="button" onClick={onClose} className="text-[0.7rem] text-slate-500 hover:text-slate-300">Close</button>
    </div>
  );
}

const offeredCells = (rows: NonNullable<RegionAccess['run']>) => rows.reduce((n, row) => n + RUN_MODES.filter((m) => !row.cells[m.id].na).length, 0);

/** "What can I run here": tiers × Normal / Spot / Big screen, then why the ✗s are ✗. */
function RunGrid({ r }: { r: RegionAccess }) {
  const rows = r.run!;
  // Group the reasons for every "no" so each blocker is listed once.
  const blockers = new Map<string, string[]>();
  const inUseWhy = new Set<string>();
  for (const row of rows) for (const m of RUN_MODES) {
    const c = row.cells[m.id];
    if (c.ok === false) blockers.set(c.why, [...(blockers.get(c.why) || []), `${row.label} ${m.label.toLowerCase()}`]);
    if (c.ok === false && c.inUse) inUseWhy.add(c.why);
  }
  const mark = (c: RunCell) => c.na ? { t: '—', cls: 'text-slate-600' } : c.ok === true ? { t: '✓', cls: 'text-neon-lime' }
    : c.ok === false ? (c.inUse ? { t: '◐', cls: 'text-neon-amber' } : { t: '✗', cls: 'text-neon-pink' }) : { t: '?', cls: 'text-slate-400' };
  return (
    <div className="rounded border border-white/10 p-2 space-y-2">
      <p className="label">What you can run here</p>
      <div className="overflow-x-auto">
        <table className="w-full text-xs tabular-nums">
          <thead>
            <tr className="text-[0.66rem] uppercase tracking-label text-slate-500">
              <th className="text-left font-normal pb-1">Tier</th>
              {RUN_MODES.map((m) => <th key={m.id} className="font-normal pb-1 px-1.5 text-center"><span className="hidden sm:inline">{m.label}</span><span className="sm:hidden">{m.short}</span></th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.tier} className="border-t border-white/5">
                <td className="py-1 pr-2 whitespace-nowrap"><span className="text-slate-100 font-semibold">{row.label}</span> <span className="text-slate-500">{row.shape}</span></td>
                {RUN_MODES.map((m) => {
                  const c = row.cells[m.id];
                  const k = mark(c);
                  return <td key={m.id} className={`text-center px-1.5 font-bold ${k.cls}`} title={c.why} aria-label={`${row.label} ${m.label}: ${c.na ? 'not offered' : c.ok ? 'yes' : c.ok === false ? 'no' : 'unknown'} — ${c.why}`}>{k.t}</td>;
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {blockers.size > 0 && (
        <ul className="text-[0.7rem] text-slate-400 space-y-0.5">
          {[...blockers.entries()].map(([why, what]) => (
            <li key={why}>{inUseWhy.has(why) ? <span className="text-neon-amber">◐</span> : <span className="text-neon-pink">✗</span>} <span className="text-slate-300">{what.length >= offeredCells(rows) ? 'Everything' : what.join(', ')}</span> — {why}</li>
          ))}
        </ul>
      )}
      <p className="text-[0.66rem] text-slate-500">✓ can launch now · ◐ quota full — your machines are using it (stop one to launch another) · ✗ needs quota (why, above) · — not offered. Big screen = the experimental 4096×2160 option.</p>
    </div>
  );
}

/** Each quota: how much, what it unlocks, and any open increase request. */
function QuotaList({ r, provider, onSent }: { r: RegionAccess; provider: string; onSent: () => void }) {
  // Google's request command needs a contact email: Config's quota email, else the sign-in one.
  const { user } = useAuth();
  const { ctx } = useCommandContext(!!user);
  const fill = (cli: string) => fillCommand(cli, ctx);
  const offered = (r.run || []).reduce((n, row) => n + RUN_MODES.filter((m) => !row.cells[m.id].na).length, 0);
  const ago = (iso?: string) => (iso ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) : '');
  const pending = (r.quotaDetail || []).filter((q) => q.pending?.length);
  const denied = (r.quotaDetail || []).filter((q) => q.denied?.length);
  return (
    <div className="space-y-1.5">
      {pending.length > 0 && (
        <div className="rounded border border-neon-cyan/30 bg-neon-cyan/[0.05] p-2 text-xs text-slate-300 space-y-0.5">
          {pending.flatMap((q) => q.pending!.map((p, i) => (
            <p key={`${q.key}-${i}`}>⏳ <span className="text-neon-cyan">Waiting on Google:</span> {q.label} → {p.requested} <span className="text-slate-500">({p.status}{p.created ? `, since ${ago(p.created)}` : ''})</span></p>
          )))}
        </div>
      )}
      {denied.length > 0 && (
        <div className="rounded border border-neon-pink/30 bg-neon-pink/[0.04] p-2 text-xs text-slate-300 space-y-0.5">
          {denied.flatMap((q) => q.denied!.map((p, i) => (
            <p key={`${q.key}-d${i}`}>✗ <span className="text-neon-pink">Denied:</span> {q.label} → {p.requested} <span className="text-slate-500">({p.status}{p.created ? `, ${ago(p.created)}` : ''})</span>
              {' '}— you keep {q.limit}. Ask again with a fuller reason, or a smaller number.</p>
          )))}
        </div>
      )}
      <p className="label">Quotas</p>
      <ul className="text-[0.7rem] text-slate-400 tabular-nums space-y-1">
        {(r.quotaDetail || []).map((q) => {
          const free = q.used == null ? q.limit : q.limit - q.used;
          const enough = q.short === undefined ? free > 0 : !q.short;
          return (
            <li key={q.key}>
              <span className="text-slate-200">{q.label}</span>{' '}
              <span className={enough ? 'text-neon-lime' : 'text-neon-amber'}>{q.used == null ? `limit ${q.limit}` : `${q.used} used of ${q.limit}`} {q.unit}</span>
              {q.pending?.length ? <span className="ml-1 text-neon-cyan">⏳ {q.pending[0].requested} requested</span> : null}
              {q.denied?.length ? <span className="ml-1 text-neon-pink">✗ {q.denied[0].requested} denied</span> : null}
              <span className="block text-slate-500">
                unlocks: {q.unlocks.length && q.unlocks.length >= offered ? 'every machine on this cloud (a project-wide cap)' : q.unlocks.join(', ') || 'nothing we launch here'}
              </span>
              {q.request && !q.pending?.length && q.unlocks.length > 0 && (
                <div className="mt-1 ml-3 pl-2 border-l border-neon-amber/30 space-y-1">
                  {provider !== 'oracle' && <QuotaRequestButton provider={provider} region={r.region} quotaKey={q.key} onSent={onSent} />}
                  {q.request.consoleUrl && (
                    <a href={q.request.consoleUrl} target="_blank" rel="noreferrer" className="inline-block text-neon-cyan hover:underline">{q.request.consoleLabel || 'Request more'} ↗</a>
                  )}
                  {q.request.cli && <Cli text={fill(q.request.cli)} wrap />}
                  {q.request.note && <p className="text-slate-500">{q.request.note}</p>}
                </div>
              )}
              {q.devRequest && !q.pending?.length && q.unlocks.some((u) => u.startsWith('Dev')) && (
                <div className="mt-1 ml-3 pl-2 border-l border-neon-purple/40 space-y-1">
                  <p className="text-neon-purple">Not enough for a Dev machine.</p>
                  {q.devRequest.cli && <Cli text={fill(q.devRequest.cli)} wrap />}
                  {q.devRequest.note && <p className="text-slate-500">{q.devRequest.note}</p>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {r.pendingNote && <p className="text-[0.66rem] text-slate-500">{r.pendingNote}</p>}
    </div>
  );
}

function QuotaRow({ q, suffix = '' }: { q: { label: string; limit: number; used: number; unit: string }; suffix?: string }) {
  return (
    <li>
      <span className="text-slate-300">{q.label}:</span> {q.used} used of {q.limit} {q.unit}
      {q.limit - q.used <= 0 && q.limit > 0 ? ' (all in use)' : ''}{suffix}
    </li>
  );
}

function Cli({ text, wrap = false }: { text: string; wrap?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative">
      <pre className={`overflow-x-auto rounded bg-black/40 border border-white/10 p-2 pr-14 text-[0.7rem] text-slate-300 ${wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'}`}><code className="!bg-transparent !border-0 !p-0">{text}</code></pre>
      <button type="button" className="absolute top-1 right-1 text-[0.66rem] text-neon-cyan border border-neon-cyan/40 rounded px-1.5 py-0.5 bg-cyber-darker"
        onClick={() => navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => undefined)}>
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

const LINE_CLS: Record<CheckLine['level'], string> = {
  info: 'text-slate-300', call: 'text-slate-500', ok: 'text-neon-lime', warn: 'text-neon-amber', err: 'text-[#ff6b6b]',
};

/** Terminal-style live log of the region check. */
function CheckLog({ lines, running }: { lines: CheckLine[]; running: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => { const el = box.current; if (el && stick.current) el.scrollTop = el.scrollHeight; }, [lines]);
  const calls = lines.filter((l) => l.level === 'call').length;
  const answered = lines.filter((l) => l.level === 'ok' && l.text.includes(' ← ')).length + lines.filter((l) => l.level === 'err' && l.text.includes(' ✗ ')).length;
  return (
    <div className="rounded-lg border border-neon-cyan/20 bg-black/60 overflow-hidden">
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 border-b border-white/10 text-[0.7rem] font-mono uppercase tracking-label text-slate-500">
        <span>{running ? <span className="text-neon-cyan animate-pulse">● asking your clouds</span> : 'check log'}</span>
        <span className="tabular-nums">{answered}/{calls} API calls answered · {((lines[lines.length - 1]?.ms || 0) / 1000).toFixed(1)} s</span>
      </div>
      <div ref={box} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}
        className="h-72 overflow-auto px-3 py-2 font-mono text-[0.7rem] leading-relaxed" role="log" aria-live="polite">
        {lines.length === 0 && <p className="text-neon-cyan animate-pulse">&gt; connecting…</p>}
        {lines.map((l) => (
          <p key={l.i} className={`whitespace-pre ${LINE_CLS[l.level]}`}>
            <span className="text-slate-600 tabular-nums">{(l.ms / 1000).toFixed(2).padStart(6, ' ')}s </span>{l.text}
          </p>
        ))}
        {running && lines.length > 0 && <p className="text-neon-cyan animate-pulse">&gt; _</p>}
      </div>
    </div>
  );
}
