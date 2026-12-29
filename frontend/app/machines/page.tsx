'use client';

/**
 * ============================================================================
 * frontend/app/machines/page.tsx — YOUR GAMING MACHINES (/machines)
 * ============================================================================
 *
 * The main working page. Everything here is REAL: it reads your machines
 * from the backend and every button performs a real cloud action in your
 * own cloud account (billed to you by that cloud).
 *
 * WHAT'S ON IT
 * ------------
 *  - [ LAUNCH_MACHINE ] opens the launch form (components/LaunchMachineModal).
 *  - One card per machine: status, price, IP, and buttons that change with
 *    its state (Start / Stop / Sync / Delete). Destructive actions ask to
 *    confirm first.
 *  - Each card expands into three tabs:
 *      Connect       IP, Sunshine login, setup progress, Moonlight steps
 *      Architecture  a live diagram of everything deployed for it, from
 *                    Vercel and Railway down to the GPU, with explanations
 *      Activity      every action taken on it, with full logs
 *  - Pressing an action shows its live log right under the card
 *    (components/OperationConsole), so you see exactly what the cloud is
 *    doing and — if it fails — why, and how to fix it.
 *  - An Activity panel lists your recent actions across all machines.
 *
 * DATA FLOW
 * ---------
 * GET /api/machines (refreshed every 8 s while anything is changing, every
 * 30 s otherwise) → cards. Actions POST to /api/machines/:id/<action>, get
 * back an operation id (HTTP 202), and the console follows it.
 *
 * The page needs you signed in: <RequireAuth> sends you to /login otherwise.
 * ============================================================================
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { usd, usdRange } from '@/lib/money';
import { RequireAuth } from '@/components/AuthProvider';
import { apiFetch, ApiError, type FriendlyError } from '@/lib/auth';
import LaunchMachineModal from '@/components/LaunchMachineModal';
import OperationConsole from '@/components/OperationConsole';
import DiskMeter, { type DiskInfo } from '@/components/DiskMeter';
import DevAccess from '@/components/DevAccess';
import LocalMachines from '@/components/LocalMachines';
import TelemetryPanel from '@/components/TelemetryPanel';
import { byMachineOrder, isDeadStatus } from '@/lib/machineOrder';
import FriendlyErrorCard from '@/components/FriendlyErrorCard';
import MachineConnectionPanel, { type ConnectionInfo } from '@/components/MachineConnectionPanel';
import StreamHostSwitch from '@/components/StreamHostSwitch';
import StreamHostBadge from '@/components/StreamHostBadge';
import ArchitectureDiagram from '@/components/ArchitectureDiagram';
import ThemedSelect from '@/components/ThemedSelect';
import { byDistance, useMyPlace } from '@/lib/myPlace';

interface Machine {
  id: string;
  /** Editable name, e.g. GOOGLE-SINGAPORE-L4-BEST-S-BS; also what Moonlight lists. */
  nickname: string | null;
  provider: string;
  region: string;
  instance_type: string;
  instance_id: string;
  status: string;
  cost_per_hour: number;
  streaming_quality: string;
  game_title: string | null;
  spot: boolean;
  disk_size_gb: number | null;
  ip_address: string | null;
  last_error: FriendlyError | null;
  created_at: string;
  last_started: string | null;
  last_synced_at: string | null;
  shelved_at: string | null;
  stopped_at: string | null;
  auto_shelve_days: number | null;
  standing: Standing | null;
  display_driver?: 'standard' | 'grid';
  addons?: Array<{ id: string }>;
  /** The streaming software on it, and whether it was built with both (a switch). */
  stream_host?: 'sunshine' | 'rubylight';
  stream_hosts_both?: boolean;
}

/** Monthly cost while not playing (see standingFor in src/api/routes/machines.ts). */
interface Standing {
  diskGb: number;
  diskMonthly: number;                     // the disk, billed while it exists (stopped too)
  shelfMonthly: number | null;             // a shelved machine's snapshot
  shelfExact: boolean;                     // shelfMonthly from the GB actually stored
  storedGb: number | null;
  shelfEstimate: { low: number; high: number }; // if shelved now: fresh install … full disk
  restoreAnyRegion: boolean;
}
type Region = { id: string; name: string; gpus: string[]; lat?: number; lng?: number };
type Action = 'start' | 'stop' | 'stop-shelve' | 'shelve' | 'restore' | 'sync' | 'delete' | 'resume-setup' | 'pricing' | 'disk' | 'update-script' | 'size' | 'big-screen';
/** Clouds that switch an existing (stopped) machine between spot and on-demand in place; others do it via Shelve → Restore. */
const PRICING_IN_PLACE = new Set(['gcp']);
// Clouds that change a stopped machine's size in place (same disk) — within a
// GPU family: Google G2 (g2-standard-4…32, one L4) or N1 + T4.
const RESIZE_IN_PLACE = new Set(['gcp']);
// Clouds that switch big screen (GRID driver) on a stopped machine in place; elsewhere it's applied at Restore.
const BIG_IN_PLACE = new Set(['gcp']);
const sizeFamily = (id: string) => id.split('-')[0];
const AUTO_SHELVE = [1, 3, 7, 14, 30];
const money = (n: number) => usd(n);
const daysSince = (iso: string | null) => (iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000) : null);

interface OperationSummary {
  id: string;
  machine_id: string | null;
  provider: string;
  action: string;
  title: string;
  status: 'running' | 'succeeded' | 'failed';
  error: FriendlyError | null;
  created_at: string;
  finished_at: string | null;
  last_message: string | null;
}

const PROVIDER_LABEL: Record<string, string> = { gcp: 'Google Cloud', aws: 'AWS', azure: 'Azure', oracle: 'Oracle' };
const BUSY = ['creating', 'starting', 'stopping', 'deleting', 'shelving', 'restoring'];

/** Colour + wording for each machine state. */
function statusStyle(status: string): { text: string; cls: string; hint: string } {
  switch (status) {
    case 'running': return { text: 'running', cls: 'border-neon-lime/60 text-neon-lime', hint: 'Billing by the hour.' };
    case 'stopped': return { text: 'stopped', cls: 'border-white/20 text-slate-400', hint: 'No compute charge; the disk is still billed monthly.' };
    case 'creating': return { text: 'creating', cls: 'border-neon-amber/60 text-neon-amber', hint: 'Being created at the cloud…' };
    case 'starting': return { text: 'starting', cls: 'border-neon-amber/60 text-neon-amber', hint: 'Powering on…' };
    case 'stopping': return { text: 'stopping', cls: 'border-neon-amber/60 text-neon-amber', hint: 'Powering off…' };
    case 'deleting': return { text: 'deleting', cls: 'border-neon-amber/60 text-neon-amber', hint: 'Being destroyed…' };
    case 'shelved': return { text: 'shelved', cls: 'border-neon-purple/60 text-neon-purple', hint: 'Machine and disk deleted; your games are kept in a snapshot. Restore to play.' };
    case 'shelving': return { text: 'shelving', cls: 'border-neon-amber/60 text-neon-amber', hint: 'Snapshotting the disk, then deleting the machine…' };
    case 'restoring': return { text: 'restoring', cls: 'border-neon-amber/60 text-neon-amber', hint: 'Rebuilding the machine from its snapshot…' };
    case 'failed': return { text: 'failed', cls: 'border-neon-pink/60 text-neon-pink', hint: 'The last action failed — see below.' };
    case 'missing': return { text: 'missing', cls: 'border-neon-pink/60 text-neon-pink', hint: 'The cloud says it no longer exists.' };
    default: return { text: status, cls: 'border-white/20 text-slate-400', hint: 'State unknown — press Sync.' };
  }
}

function timeAgo(iso: string | null): string {
  if (!iso) return '—';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

/**
 * Mid-change (starting/stopping…) with no action running here, and not
 * confirmed with the cloud for 10+ minutes: something was lost (a redeploy,
 * or the cloud is still finishing). The page re-checks such machines itself.
 */
function isStuck(m: Machine, activeOp: string | null): boolean {
  if (activeOp || !['starting', 'stopping', 'deleting', 'shelving', 'restoring', 'unknown'].includes(m.status)) return false;
  if (/^(pending|shelved):/.test(m.instance_id)) return false;
  const last = new Date(m.last_synced_at || m.created_at).getTime();
  return Date.now() - last > 10 * 60_000;
}

/** "Auto-shelve after N days stopped" — off by default for existing machines. */
function AutoShelvePicker({ value, saving, onChange, inline, bare }: { value: number | null; saving: boolean; onChange: (d: number | null) => void; inline?: boolean; bare?: boolean }) {
  return (
    <label className={`${inline || bare ? 'inline-flex' : 'flex'} flex-wrap items-center gap-1.5 text-slate-400`}>
      {!bare && <span>Auto-shelve after</span>}
      <ThemedSelect compact value={String(value ?? 0)} disabled={saving} onChange={(v) => onChange(Number(v) || null)} ariaLabel="Auto-shelve after"
        className="inline-block min-w-[9rem]"
        options={[{ value: '0', label: 'off' }, ...AUTO_SHELVE.map((d) => ({ value: String(d), label: `${d} day${d === 1 ? '' : 's'} stopped` }))]} />
      {saving && <span className="text-neon-cyan animate-pulse">saving…</span>}
    </label>
  );
}

interface ShapeInfo { id: string; gpuModel: string; vcpus: number; memoryGb: number; label: string; dev?: boolean; defaultDiskGb?: number; prices?: Record<string, { onDemand: number; spot: number | null }> }
type TierId = 'good' | 'better' | 'best' | 'super' | 'dev';

/** Recon's hardware tiers (same rule as tierOf in src/services/ReconService.ts). */
function tierOf(sh: ShapeInfo): TierId {
  if (sh.dev) return 'dev';
  if (sh.gpuModel === 'L40S' || sh.gpuModel === 'RTX PRO 6000') return 'super';
  if (sh.gpuModel === 'T4') return 'good';
  if (sh.gpuModel === 'A10') return 'best';
  return sh.vcpus >= 8 ? 'best' : 'better';
}
const TIER_STYLE: Record<TierId, { label: string; cls: string; bars: number; note: string }> = {
  good: { label: 'Good', cls: 'text-neon-cyan border-neon-cyan/40', bars: 1, note: '1080p60 · indie, esports, older AAA' },
  better: { label: 'Better', cls: 'text-neon-lime border-neon-lime/40', bars: 2, note: '1440p60 · modern AAA' },
  best: { label: 'Best', cls: 'text-neon-magenta border-neon-magenta/50', bars: 3, note: 'up to 1440p/4K · demanding and CPU-heavy games' },
  super: { label: 'Super', cls: 'text-neon-amber border-neon-amber/60', bars: 4, note: '4K · modern AAA with ray tracing and DLSS frame generation' },
  dev: { label: 'Dev', cls: 'text-neon-purple border-neon-purple/60', bars: 0, note: 'game development and testing · many cores, lots of memory' },
};

/** GOOD / BETTER / BEST / SUPER / DEV — the Recon tier this machine's hardware falls in. */
function TierBadge({ shape }: { shape: ShapeInfo }) {
  const t = TIER_STYLE[tierOf(shape)];
  return (
    <span className={`inline-flex items-center gap-1.5 text-[0.66rem] uppercase tracking-label border rounded px-1.5 py-0.5 ${t.cls}`}
      title={`${t.label} tier: ${shape.gpuModel} GPU · ${shape.vcpus} vCPU · ${shape.memoryGb} GB RAM — ${t.note}`}>
      {t.bars ? (
        <span aria-hidden className="inline-flex items-end gap-px h-2.5">
          {[1, 2, 3, 4].map((b) => <span key={b} className={`w-[3px] rounded-sm ${b <= t.bars ? 'bg-current' : 'bg-current opacity-25'}`} style={{ height: `${b * 25}%` }} />)}
        </span>
      ) : <span aria-hidden className="font-mono leading-none">{'</>'}</span>}
      {t.label}
      <span className="normal-case tracking-normal text-slate-400">{shape.gpuModel} · {shape.vcpus} vCPU</span>
    </span>
  );
}

/** Does a change restart the machine? Said plainly next to its button. */
type RowBadge = { text: string; tone: 'restart' | 'live' | 'later' };
const BADGE_CLS: Record<RowBadge['tone'], string> = {
  restart: 'border-neon-amber/50 text-neon-amber',
  live: 'border-white/15 text-slate-400',
  later: 'border-neon-purple/50 text-neon-purple',
};
const ROW_BTN = 'rounded border border-neon-cyan/40 bg-neon-cyan/[0.04] px-2.5 py-1 text-[0.72rem] text-neon-cyan hover:bg-neon-cyan/10 disabled:opacity-40 whitespace-nowrap';

/**
 * One row of "Modify this machine": what it is now and the trade-off in
 * plain words, then the action and whether it restarts the machine. Its
 * confirmation (with the usual warnings) opens right underneath.
 */
function ModifyRow({ icon, label, note, action, badge, panel, children }: {
  icon: string; label: string; note?: React.ReactNode; action?: React.ReactNode; badge?: RowBadge | null; panel?: React.ReactNode; children: React.ReactNode;
}) {
  return (
    <li className="px-3 py-2.5">
      <div className="grid grid-cols-1 sm:grid-cols-[7.5rem_minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 sm:items-center">
        <span className="flex items-center gap-2 text-[0.66rem] uppercase tracking-label text-slate-500">
          <span aria-hidden className="w-4 text-center text-xs text-slate-400">{icon}</span>{label}
        </span>
        <div className="min-w-0">
          <div className="text-xs text-slate-100">{children}</div>
          {note && <p className="mt-0.5 text-[0.7rem] text-slate-500">{note}</p>}
        </div>
        {(action || badge) && (
          <div className="flex flex-wrap items-center gap-2 sm:justify-end">
            {action}
            {badge && <span className={`text-[0.62rem] uppercase tracking-label border rounded px-1.5 py-0.5 whitespace-nowrap ${BADGE_CLS[badge.tone]}`}>{badge.text}</span>}
          </div>
        )}
      </div>
      {panel}
    </li>
  );
}

/**
 * The machine's nickname, editable in place. Moonlight lists the machine by
 * it (Sunshine reads it from the cloud tag at each start). Empty + Save =
 * back to the default CLOUD-CITY-GPU-TIER[-S][-BS] name.
 */
function Nickname({ machine, onRenamed }: { machine: Machine; onRenamed: () => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(machine.nickname || '');
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (!editing) setValue(machine.nickname || ''); }, [machine.nickname, editing]);
  const save = async (name: string) => {
    setSaving(true); setError(null);
    try {
      const r = await apiFetch<{ nickname: string; note: string }>(`/machines/${machine.id}/nickname`, { method: 'POST', body: { nickname: name } });
      setValue(r.nickname); setNote(r.note); setEditing(false); onRenamed();
      setTimeout(() => setNote(null), 12000);
    } catch (e) {
      setError((e as ApiError).message || 'Couldn’t rename it.');
    } finally { setSaving(false); }
  };
  if (editing) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <input autoFocus value={value} maxLength={40} onChange={(e) => setValue(e.target.value)} aria-label="Machine nickname"
          onKeyDown={(e) => { if (e.key === 'Enter') save(value); if (e.key === 'Escape') setEditing(false); }}
          className="input-neon px-2 py-0.5 text-sm font-semibold w-72 max-w-full" />
        <button type="button" disabled={saving} onClick={() => save(value)} className="btn-neon text-xs disabled:opacity-40">{saving ? 'Saving…' : 'Save'}</button>
        <button type="button" disabled={saving} onClick={() => save('')} className="text-[0.7rem] text-slate-400 hover:text-slate-200" title="Back to CLOUD-CITY-GPU-TIER[-S][-BS]">Default</button>
        <button type="button" onClick={() => { setEditing(false); setError(null); }} className="text-[0.7rem] text-slate-500 hover:text-slate-300">Cancel</button>
        {error && <span className="basis-full text-[0.7rem] text-neon-amber">⚠ {error}</span>}
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 min-w-0">
      <span className="text-sm font-semibold text-slate-100 break-all">{machine.nickname || machine.instance_type}</span>
      <button type="button" onClick={() => setEditing(true)} className="text-[0.7rem] text-neon-cyan/80 hover:text-neon-cyan" aria-label="Rename" title="Rename (Moonlight shows this name)">✎</button>
      {note && <span className="text-[0.66rem] text-slate-400">{note}</span>}
    </span>
  );
}

function MachineCard({
  machine, activeOp, onAction, onOpFinished, regions, shape, bigExtra = 0, sizes = [], allRegions, bigScreen,
}: {
  /** This cloud's big-screen option (GRID driver), if any. */
  bigScreen?: { available: boolean; extraPerHour: number; notOnGpus?: string[] };
  machine: Machine;
  shape?: ShapeInfo;
  /** Every size this cloud offers (to change size, or restore as another size). */
  sizes?: ShapeInfo[];
  /** All this cloud's regions (restoring as another size may change which GPUs fit). */
  allRegions?: Region[];
  /** Big-screen surcharge per hour on this cloud (added to grid machines' prices). */
  bigExtra?: number;
  activeOp: string | null;
  onAction: (machine: Machine, action: Action, body?: Record<string, unknown>) => Promise<void> | void;
  onOpFinished: () => void;
  regions: Region[];
}) {
  const place = useMyPlace(); // restore regions nearest-first
  // Spot <-> on-demand: price per hour for either, where known.
  const priceFor = (spot: boolean, region = machine.region) => {
    const p = shape?.prices?.[region];
    const v = p ? (spot ? p.spot : p.onDemand) : null;
    return v != null ? v + (machine.display_driver === 'grid' ? bigExtra : 0) : null;
  };
  const canSwitchNow = machine.status === 'shelved' || (PRICING_IN_PLACE.has(machine.provider) && ['stopped', 'running'].includes(machine.status));
  // Change size in place: same GPU, same machine family, sold in this region.
  const sizePrice = (sh: ShapeInfo | undefined, spot: boolean, region: string) => {
    const p = sh?.prices?.[region];
    const v = p ? (spot ? p.spot : p.onDemand) : null;
    return v != null ? v + (machine.display_driver === 'grid' ? bigExtra : 0) : null;
  };
  const inPlaceSizes = sizes.filter((s) => s.id !== machine.instance_type && !!shape && s.gpuModel === shape.gpuModel
    && sizeFamily(s.id) === sizeFamily(machine.instance_type) && s.prices?.[machine.region] != null);
  const canResizeNow = RESIZE_IN_PLACE.has(machine.provider) && ['stopped', 'running'].includes(machine.status) && inPlaceSizes.length > 0;
  const [newSize, setNewSize] = useState('');
  const [restoreSize, setRestoreSize] = useState(machine.instance_type);
  const restoreShape = sizes.find((s) => s.id === restoreSize) || shape;
  const restoreRegions = restoreSize === machine.instance_type || !allRegions
    ? regions : allRegions.filter((r) => !restoreShape || r.gpus.includes(restoreShape.gpuModel));
  const [tab, setTab] = useState<'connect' | 'monitor' | 'architecture' | 'activity' | null>(machine.status === 'running' ? 'connect' : null);
  const [confirm, setConfirm] = useState<'stop' | 'delete' | 'shelve' | 'restore' | 'pricing' | 'update-script' | 'size' | 'big-screen' | null>(null);
  const [restoreRegion, setRestoreRegion] = useState(machine.region);
  const [restoreSpot, setRestoreSpot] = useState(!!machine.spot);
  const isBig = machine.display_driver === 'grid';
  const bigPossible = !!bigScreen?.available && !!shape && !(bigScreen.notOnGpus || []).includes(shape.gpuModel);
  const canSwitchBig = (bigPossible || isBig) && (machine.status === 'shelved' || (BIG_IN_PLACE.has(machine.provider) && ['stopped', 'running'].includes(machine.status)));
  const [restoreBig, setRestoreBig] = useState(isBig);
  const [keepSnapshot, setKeepSnapshot] = useState(false);
  const [autoShelve, setAutoShelve] = useState<number | null>(machine.auto_shelve_days);
  const [autoSaving, setAutoSaving] = useState(false);
  const sd = machine.standing;
  const changeAutoShelve = async (days: number | null) => {
    setAutoSaving(true);
    try { const r = await apiFetch<{ autoShelveDays: number | null }>(`/machines/${machine.id}/auto-shelve`, { method: 'POST', body: { days } }); setAutoShelve(r.autoShelveDays); }
    catch { /* keep the old value */ } finally { setAutoSaving(false); }
  };
  const [diskOpen, setDiskOpen] = useState(false);
  const [diskInfo, setDiskInfo] = useState<DiskInfo | null>(null);
  const [stage, setStage] = useState<ConnectionInfo['setup']['current']>(null);
  const [history, setHistory] = useState<OperationSummary[] | null>(null);
  const [openOp, setOpenOp] = useState<string | null>(null);
  const st = statusStyle(machine.status);
  const busy = BUSY.includes(machine.status) || !!activeOp;
  const stale = isStuck(machine, activeOp);
  const placeholderId = /^(pending|shelved):/.test(machine.instance_id);
  const [zone, name] = placeholderId ? ['', ''] : machine.instance_id.split('/');
  const showModify = !placeholderId && !['failed', 'missing', 'deleting', 'unknown'].includes(machine.status);

  useEffect(() => {
    if (tab !== 'activity') return;
    apiFetch<OperationSummary[]>(`/operations?machineId=${machine.id}&limit=30`).then(setHistory).catch(() => setHistory([]));
  }, [tab, machine.id, activeOp]);

  return (
    <div className="neon-card rounded-lg border border-white/10 p-4 sm:p-5">
      {['running', 'starting', 'stopped'].includes(machine.status) && (
        <div className="mb-3"><StreamHostBadge host={machine.stream_host === 'rubylight' ? 'rubylight' : 'sunshine'}
          state={machine.status === 'running' ? 'live' : machine.status === 'starting' ? 'starting' : 'stopped'}
          note={machine.stream_hosts_both ? 'you can switch it under Connect' : undefined} /></div>
      )}
      {/* ---- Summary row ---- */}
      <div className="flex flex-col md:flex-row md:items-center gap-3 md:gap-6">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={`text-[0.7rem] uppercase tracking-label border rounded px-2 py-0.5 ${st.cls}`}>
              {BUSY.includes(machine.status) && <span className="inline-block w-1.5 h-1.5 rounded-full bg-neon-amber animate-pulse mr-1.5 align-middle" />}
              {st.text}
            </span>
            <Nickname machine={machine} onRenamed={onOpFinished} />
            <span className="text-xs text-slate-400 font-mono">{machine.instance_type}</span>
            {shape && <TierBadge shape={shape} />}
            {machine.display_driver === 'grid' && (
              <span className="text-[0.66rem] uppercase tracking-label text-neon-magenta border border-neon-magenta/60 bg-neon-magenta/10 rounded px-1.5 py-0.5 whitespace-nowrap"
                title="Experimental: NVIDIA GRID driver — screens up to 4096×2160 instead of 2560×1600">▣ big screen · experimental</span>
            )}
            {machine.addons && machine.addons.length > 0 && (
              <span className="text-[0.66rem] uppercase tracking-label text-neon-cyan border border-neon-cyan/40 rounded px-1.5 whitespace-nowrap"
                title={'Extra tools chosen at launch: ' + machine.addons.map((x) => x.id).join(', ') + '. Install log on the machine: /var/log/cg-addons.log'}>+{machine.addons.length} tools</span>
            )}
            <span className="text-xs text-slate-400">{PROVIDER_LABEL[machine.provider] || machine.provider} · {machine.region}{zone && zone !== machine.region ? ` · ${zone}` : ''}</span>
            {machine.spot
              ? <span className="text-[0.66rem] uppercase tracking-label text-neon-amber border border-neon-amber/40 rounded px-1.5">spot</span>
              : <span className="text-[0.66rem] uppercase tracking-label text-slate-400 border border-white/15 rounded px-1.5">on-demand</span>}
          </div>
          <p className="text-xs text-slate-500 mt-1">
            {st.hint}
            {name && <> · <span className="font-mono">{name}</span></>}
            {machine.game_title && <> · {machine.game_title}</>}
            {' · '}checked {timeAgo(machine.last_synced_at || machine.created_at)}
          </p>
        </div>
        <div className="flex items-center gap-6 text-xs">
          <div>
            <p className="label">{machine.status === 'shelved' ? 'Restored cost' : 'Cost'}</p>
            <p className={`tabular-nums ${machine.status === 'running' ? 'text-neon-lime' : 'text-slate-400'}`}>≈{money(machine.cost_per_hour)}/h</p>
          </div>
          {sd && (
            <div title="Billed every month whether or not you play">
              <p className="label">Standing</p>
              <p className="tabular-nums text-slate-200">
                {machine.status === 'shelved' ? `${sd.shelfExact ? '' : '≤'}${money(sd.shelfMonthly || 0)}/mo` : ['failed', 'missing'].includes(machine.status) || placeholderId ? '—' : `${money(sd.diskMonthly)}/mo`}
              </p>
            </div>
          )}
          <div><p className="label">IP</p><p className="font-mono text-slate-200">{machine.ip_address || '—'}</p></div>
        </div>
        {/* ---- Actions that make sense for this state ---- */}
        <div className="flex flex-wrap gap-2">
          {machine.status === 'stopped' && (
            <>
              <button type="button" disabled={busy} onClick={() => onAction(machine, 'start')} className="btn-neon-lime text-xs disabled:opacity-40">Start</button>
              <button type="button" disabled={busy} onClick={() => setConfirm('shelve')} className="btn-neon text-xs disabled:opacity-40" title="Snapshot, then delete the machine and disk — much cheaper to keep">Shelve</button>
            </>
          )}
          {machine.status === 'shelved' && (
            <button type="button" disabled={busy} onClick={() => setConfirm('restore')} className="btn-neon-lime text-xs disabled:opacity-40">Restore</button>
          )}
          {machine.status === 'running' && (
            <button type="button" disabled={busy} onClick={() => setConfirm('stop')} className="btn-neon-pink text-xs disabled:opacity-40">Stop</button>
          )}
          {!placeholderId && (
            // Sync only reads the state, so it stays usable when a machine looks stuck mid-change.
            <button type="button" disabled={!!activeOp} onClick={() => onAction(machine, 'sync')} className="btn-neon text-xs disabled:opacity-40" title="Ask the cloud for the real state">Sync</button>
          )}
          {machine.provider === 'gcp' && !placeholderId && ['running', 'stopped'].includes(machine.status) && (
            <button type="button" disabled={busy} onClick={() => setConfirm('update-script')} className="btn-neon text-xs disabled:opacity-40"
              title="Install the newest on-machine script: telemetry, game FPS, disk reporting, developer tools and SSH keys">Update script</button>
          )}
          <button type="button" disabled={busy} onClick={() => setConfirm('delete')} className="text-xs border border-red-600/50 text-red-400 hover:border-red-500 rounded px-3 py-1.5 disabled:opacity-40">Delete</button>
        </div>
      </div>

      {/* ---- Stuck mid-change with nothing running? Say so (the page also re-checks by itself). ---- */}
      {stale && (
        <p className="mt-3 rounded border border-neon-amber/30 bg-neon-amber/[0.04] px-3 py-2 text-xs text-neon-amber">
          ! Still “{machine.status}” and last confirmed with the cloud {timeAgo(machine.last_synced_at || machine.created_at)} — longer than this should take.
          Re-checking with the cloud automatically; press <strong>Sync</strong> to do it now. If Sync says it is stopped or running, you&apos;re all set.
        </p>
      )}

      {/* ---- Standing cost: what this machine costs while you aren't playing ---- */}
      {sd && machine.status === 'shelved' && (
        <div className="mt-3 rounded border border-neon-purple/30 bg-neon-purple/[0.04] px-3 py-2 text-xs text-slate-300">
          Shelved {machine.shelved_at ? timeAgo(machine.shelved_at) : ''}: only its snapshot is billed —{' '}
          <span className="text-slate-100 tabular-nums">{sd.shelfExact ? '' : 'at most '}{money(sd.shelfMonthly || 0)}/month</span>
          {sd.storedGb ? <> for {sd.storedGb} GB of data</> : <> (billed on the data stored, usually less)</>}, instead of {money(sd.diskMonthly)} for the disk.
          Restore brings it back with your games, settings, logins and Moonlight pairing.
        </div>
      )}

      {/* ---- Confirmations ---- */}
      {confirm === 'stop' && (
        <div className="mt-3 rounded border border-neon-pink/30 p-3 text-xs text-slate-300 space-y-2">
          <p>Stop this machine? Compute billing stops; the disk (and your games) are kept{sd ? ` — about ${money(sd.diskMonthly)}/month` : ''}. Anyone streaming will be disconnected.</p>
          <p className="text-slate-400">Not playing for a week or more? <strong className="text-slate-200">Stop &amp; shelve</strong> instead: it snapshots the disk and deletes it, so it costs {sd ? `≈${usdRange(sd.shelfEstimate.low, sd.shelfEstimate.high)}` : 'far less'}/month until you restore.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-neon-pink text-xs" onClick={() => { setConfirm(null); onAction(machine, 'stop'); }}>Stop</button>
            <button type="button" className="btn-neon text-xs" onClick={() => { setConfirm(null); onAction(machine, 'stop-shelve'); }}>Stop &amp; shelve</button>
            <button type="button" className="text-slate-400 hover:text-slate-200 px-2" onClick={() => setConfirm(null)}>Cancel</button>
          </div>
        </div>
      )}
      {confirm === 'shelve' && (
        <div className="mt-3 rounded border border-neon-cyan/30 p-3 text-xs text-slate-300 space-y-2">
          <p><strong className="text-slate-100">Shelve this machine?</strong></p>
          <ol className="list-decimal pl-4 space-y-0.5">
            <li>The disk is snapshotted (a few minutes; the first snapshot of a big disk can take up to ~30).</li>
            <li>Only once the cloud confirms the snapshot is complete, the machine and its disk are deleted. If anything goes wrong, nothing is deleted.</li>
            <li>Standing cost drops from {sd ? money(sd.diskMonthly) : 'the disk'}/month to ≈{sd ? `${usdRange(sd.shelfEstimate.low, sd.shelfEstimate.high)}` : 'a fraction'}/month.</li>
          </ol>
          <p className="text-slate-400">To play again, press Restore: it rebuilds the disk from the snapshot, which takes several minutes longer than Start. Games, settings, logins and Moonlight pairing are kept; the IP address changes.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-neon text-xs" onClick={() => { setConfirm(null); onAction(machine, 'shelve'); }}>Shelve it</button>
            <button type="button" className="text-slate-400 hover:text-slate-200 px-2" onClick={() => setConfirm(null)}>Cancel</button>
          </div>
        </div>
      )}
      {confirm === 'update-script' && (
        <div className="mt-3 rounded border border-neon-cyan/30 p-3 text-xs text-slate-300 space-y-2">
          <p>
            <strong className="text-slate-100">Update the on-machine script?</strong>{' '}
            Installs the newest version: live telemetry (GPU, CPU, RAM, network, errors), game FPS from MangoHud and disk reporting.
            Games, settings and your Moonlight pairing stay; finished setup steps are skipped.
          </p>
          <p className="text-slate-400">
            {machine.status === 'running'
              ? 'It takes effect when the machine restarts. “Update & restart now” restarts it straight away (1–3 minutes, the stream drops) — not mid-game.'
              : 'It takes effect the next time you start the machine.'}
          </p>
          <div className="flex flex-wrap gap-2">
            {machine.status === 'running' && (
              <button type="button" className="btn-neon text-xs" onClick={() => { setConfirm(null); onAction(machine, 'update-script', { restart: true }); }}>Update &amp; restart now</button>
            )}
            <button type="button" className={machine.status === 'running' ? 'text-neon-cyan hover:underline px-2' : 'btn-neon text-xs'}
              onClick={() => { setConfirm(null); onAction(machine, 'update-script', { restart: false }); }}>
              {machine.status === 'running' ? 'Update, apply at next restart' : 'Update'}
            </button>
            <button type="button" className="text-slate-400 hover:text-slate-200 px-2" onClick={() => setConfirm(null)}>Cancel</button>
          </div>
        </div>
      )}
      {confirm === 'restore' && (
        <div className="mt-3 rounded border border-neon-lime/30 p-3 text-xs text-slate-300 space-y-2">
          <p><strong className="text-slate-100">Restore this machine?</strong> A new machine is built from the snapshot (typically 5–15 minutes, then its quick start-up check). Billing then resumes at ≈{money(sizePrice(restoreShape, restoreSpot, restoreRegion) ?? machine.cost_per_hour)}/hour while running, plus the disk.</p>
          {sizes.length > 1 && (
            <label className="block">
              <span className="text-slate-400">Size — restore it bigger (e.g. a DEV machine) or smaller; same games and settings:</span>
              <ThemedSelect className="mt-1" value={restoreSize} ariaLabel="Restore size"
                onChange={(id) => { setRestoreSize(id); const sh = sizes.find((s) => s.id === id); if (sh && !(allRegions || regions).some((r) => r.id === restoreRegion && r.gpus.includes(sh.gpuModel))) setRestoreRegion(machine.region); }}
                options={[...sizes].sort((a, b) => a.vcpus - b.vcpus).map((s) => ({
                  value: s.id, label: s.label, hint: s.id === machine.instance_type ? 'its size now' : TIER_STYLE[tierOf(s)].label,
                  aside: sizePrice(s, restoreSpot, restoreRegion) != null ? `${money(sizePrice(s, restoreSpot, restoreRegion)!)}/h` : 'not here',
                }))} />
            </label>
          )}
          {sd?.restoreAnyRegion && regions.length > 0 ? (
            <label className="block">
              <span className="text-slate-400">Region — this cloud can restore your games anywhere, handy when you travel:</span>
              <ThemedSelect className="mt-1" value={restoreRegion} onChange={setRestoreRegion} ariaLabel="Restore region"
                options={byDistance(restoreRegions, place).map((r) => ({
                  value: r.id, label: `${r.name} (${r.id})`, hint: r.id === machine.region ? 'where it was' : undefined,
                  aside: r.pingMs != null ? `~${r.pingMs} ms` : undefined,
                }))} />
            </label>
          ) : <p className="text-slate-400">It comes back in {machine.region} (this cloud restores snapshots only where they were taken).</p>}
          <div>
            <span className="text-slate-400">Pricing:</span>
            <div role="radiogroup" aria-label="Pricing" className="mt-1 inline-flex rounded border border-white/10 overflow-hidden ml-2">
              {[false, true].map((sp) => {
                const p = priceFor(sp, restoreRegion);
                return (
                  <button key={String(sp)} type="button" role="radio" aria-checked={restoreSpot === sp} onClick={() => setRestoreSpot(sp)}
                    className={`px-2.5 py-1 border-r last:border-r-0 border-white/10 ${restoreSpot === sp ? (sp ? 'bg-neon-amber/15 text-neon-amber' : 'bg-neon-cyan/15 text-neon-cyan') : 'text-slate-400 hover:text-slate-200'}`}>
                    {sp ? 'Spot' : 'On-demand'}{p != null && <span className="tabular-nums"> · {money(p)}/h</span>}
                  </button>
                );
              })}
            </div>
          </div>
          {(bigPossible || isBig) && (
            <label className="flex items-start gap-2">
              <input type="checkbox" checked={restoreBig} onChange={(e) => setRestoreBig(e.target.checked)} className="mt-0.5" />
              <span>Big screen <span className="text-slate-500">(GRID driver: up to 4096×2160 — native ultrawide and 4K; experimental{bigScreen?.extraPerHour ? `, +${money(bigScreen.extraPerHour)}/h` : ''})</span></span>
            </label>
          )}
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={keepSnapshot} onChange={(e) => setKeepSnapshot(e.target.checked)} className="mt-0.5" />
            <span>Keep the snapshot as a backup afterwards <span className="text-slate-500">(off = deleted once the machine is back, so you don&apos;t pay twice; {sd?.shelfMonthly ? `≈${money(sd.shelfMonthly)}/month` : 'a small monthly charge'} if kept)</span></span>
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-neon-lime text-xs" onClick={async () => {
              setConfirm(null);
              if (restoreSpot !== !!machine.spot) await onAction(machine, 'pricing', { spot: restoreSpot }); // shelved: recorded instantly
              if (restoreBig !== isBig) await onAction(machine, 'big-screen', { on: restoreBig });      // shelved: recorded instantly
              await onAction(machine, 'restore', { region: restoreRegion, keepSnapshot, ...(restoreSize !== machine.instance_type ? { shapeId: restoreSize } : {}) });
            }}>Restore</button>
            <button type="button" className="text-slate-400 hover:text-slate-200 px-2" onClick={() => setConfirm(null)}>Cancel</button>
          </div>
        </div>
      )}
      {confirm === 'delete' && (
        <div className="mt-3 rounded border border-red-600/40 p-3 text-xs text-slate-300 space-y-2">
          {machine.status === 'shelved' ? (
            <p><strong className="text-red-400">Delete permanently?</strong> Its snapshot — the only copy of its installed games — is deleted at {PROVIDER_LABEL[machine.provider]}, and billing for it stops. This can&apos;t be undone.</p>
          ) : (
            <p>
              <strong className="text-red-400">Delete permanently?</strong> The machine AND its disk (installed games, saves not in the cloud) are destroyed
              at {PROVIDER_LABEL[machine.provider]}. This can&apos;t be undone. Snapshots you took are kept (see Costs → Standing costs).
              {machine.status === 'stopped' && <> Want to keep your games cheaply instead? <strong className="text-slate-200">Shelve</strong> it.</>}
            </p>
          )}
          <div className="flex gap-2">
            <button type="button" className="text-xs border border-red-600 text-red-300 rounded px-3 py-1.5 hover:bg-red-950/40" onClick={() => { setConfirm(null); onAction(machine, 'delete'); }}>Yes, delete it</button>
            <button type="button" className="text-slate-400 hover:text-slate-200 px-2" onClick={() => setConfirm(null)}>Cancel</button>
          </div>
        </div>
      )}

      {/* ---- Modify this machine: every setting that changes it, one row each. Each
          action still works as before (its confirmation opens under its row). ---- */}
      {showModify && (() => {
        const cloud = PROVIDER_LABEL[machine.provider] || machine.provider;
        const s = machine.status;
        const inPlaceBadge = (inPlace: boolean): RowBadge | null =>
          s === 'shelved' ? { text: 'at restore', tone: 'later' }
          : !inPlace ? null
          : s === 'running' ? { text: 'needs restart', tone: 'restart' }
          : s === 'stopped' ? { text: 'no restart', tone: 'live' } : null;
        const base = sizePrice(shape, !!machine.spot, machine.region);
        const bigNext = base != null ? base - (isBig ? bigExtra : 0) + (!isBig ? (bigScreen?.extraPerHour || 0) : 0) : null;
        const after = confirm === 'size' ? sizePrice(inPlaceSizes.find((x) => x.id === newSize), !!machine.spot, machine.region)
          : confirm === 'pricing' ? priceFor(!machine.spot)
          : confirm === 'big-screen' ? bigNext : null;
        const alt = priceFor(!machine.spot);
        const perGb = sd && machine.disk_size_gb ? sd.diskMonthly / machine.disk_size_gb : undefined;
        const stoppedDays = s === 'stopped' ? daysSince(machine.stopped_at) : null;
        return (
          <section className="mt-4 rounded border border-white/10" aria-label="Modify this machine">
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-3 py-2 border-b border-white/5">
              <h3 className="label">Modify this machine</h3>
              <p className="text-[0.72rem] text-slate-400 tabular-nums">
                {s === 'running' ? <>Now <span className="text-neon-lime">≈{money(machine.cost_per_hour)}/h</span> running</>
                  : <>≈{money(machine.cost_per_hour)}/h when {s === 'shelved' ? 'restored' : 'running'}</>}
                {after != null && <span className="text-neon-cyan"> · ≈{money(after)}/h after this change</span>}
              </p>
            </div>
            <ul className="divide-y divide-white/5">
              <ModifyRow icon="⇅" label="Speed"
                note={<>More cores and memory load and build faster, and cost more per hour. Same disk and games.{!canResizeNow && s !== 'shelved' && !RESIZE_IN_PLACE.has(machine.provider) ? <> On {cloud}, change it with Shelve → Restore.</> : null}</>}
                action={canResizeNow
                  ? <button type="button" disabled={busy} className={ROW_BTN} onClick={() => { setNewSize(inPlaceSizes.find((x) => x.dev)?.id || inPlaceSizes[0].id); setConfirm(confirm === 'size' ? null : 'size'); }}>Change</button>
                  : s === 'shelved' && sizes.length > 1
                  ? <button type="button" disabled={busy} className={ROW_BTN} onClick={() => setConfirm('restore')}>Change at restore</button>
                  : null}
                badge={canResizeNow || (s === 'shelved' && sizes.length > 1) ? inPlaceBadge(true) : null}
                panel={confirm === 'size' && (() => {
        const to = inPlaceSizes.find((s) => s.id === newSize);
        const now = sizePrice(shape, !!machine.spot, machine.region);
        return (
          <div className="mt-2.5 rounded border border-neon-cyan/30 p-3 text-xs text-slate-300 space-y-2">
            <p><strong className="text-slate-100">Change size</strong> — the same disk, games, dev tools and settings; only the CPU, memory and price change.</p>
            <div role="radiogroup" aria-label="New size" className="grid sm:grid-cols-2 gap-2">
              {[...inPlaceSizes].sort((a, b) => a.vcpus - b.vcpus).map((s) => {
                const p = sizePrice(s, !!machine.spot, machine.region);
                const t = TIER_STYLE[tierOf(s)];
                return (
                  <button key={s.id} type="button" role="radio" aria-checked={newSize === s.id} onClick={() => setNewSize(s.id)}
                    className={`rounded border px-2.5 py-1.5 text-left ${newSize === s.id ? 'border-neon-cyan bg-neon-cyan/[0.06]' : 'border-white/10 hover:border-white/30'}`}>
                    <span className="flex justify-between gap-2"><span className="text-slate-100">{s.label}</span><span className={`text-[0.66rem] uppercase tracking-label ${t.cls.split(' ')[0]}`}>{t.label}</span></span>
                    <span className="block text-slate-500 tabular-nums">{s.vcpus / 2} physical cores{p != null ? ` · ≈${money(p)}/h` : ''}{shape && s.vcpus < shape.vcpus ? ' · smaller' : ''}</span>
                  </button>
                );
              })}
            </div>
            <p className="text-slate-400">
              {to && now != null && sizePrice(to, !!machine.spot, machine.region) != null && <>≈{money(sizePrice(to, !!machine.spot, machine.region)!)}/hour while running (now ≈{money(now)}). </>}
              {machine.status === 'running' ? 'It is stopped, changed and started again (a couple of minutes).' : 'Changed in place; start it when you’re ready.'}
              {to?.defaultDiskGb && (machine.disk_size_gb || 0) < to.defaultDiskGb ? ` This size suggests a ${to.defaultDiskGb} GB disk — use Enlarge under the disk bar afterwards.` : ''}
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn-neon text-xs disabled:opacity-40" disabled={!to}
                onClick={() => { setConfirm(null); onAction(machine, 'size', { shapeId: newSize }); }}>Change to {to?.label || '…'}</button>
              <button type="button" className="text-slate-400 hover:text-slate-200 px-2" onClick={() => setConfirm(null)}>Cancel</button>
            </div>
          </div>
        );
      })()}>
                {shape
                  ? <>{TIER_STYLE[tierOf(shape)].label} · {shape.gpuModel} · {shape.vcpus} vCPU · {shape.memoryGb} GB RAM <span className="font-mono text-slate-500">{machine.instance_type}</span></>
                  : <span className="font-mono">{machine.instance_type}</span>}
              </ModifyRow>
              <ModifyRow icon="⇄" label="Pricing"
                note={<>{machine.spot
                  ? <>Spot is cheap but can be taken away; on-demand{alt != null ? ` (≈${money(alt)}/h)` : ''} costs more and stays up.</>
                  : <>On-demand costs more and stays up; spot{alt != null ? ` (≈${money(alt)}/h)` : ''} is cheap but can be taken away.</>}
                  {!canSwitchNow && !PRICING_IN_PLACE.has(machine.provider) ? <> On {cloud}, switch it with Shelve → Restore.</> : null}</>}
                action={canSwitchNow ? <button type="button" disabled={busy} className={ROW_BTN} onClick={() => setConfirm(confirm === 'pricing' ? null : 'pricing')}>Switch to {machine.spot ? 'on-demand' : 'spot'}</button> : null}
                badge={canSwitchNow ? inPlaceBadge(true) : null}
                panel={confirm === 'pricing' && (() => {
        const to = !machine.spot;
        const now = priceFor(machine.spot);
        const next = priceFor(to);
        return (
          <div className="mt-2.5 rounded border border-neon-cyan/30 p-3 text-xs text-slate-300 space-y-2">
            <p>
              <strong className="text-slate-100">Switch to {to ? 'spot' : 'on-demand'}?</strong>{' '}
              {next != null && <>≈{money(next)}/hour while running{now != null && <> (now ≈{money(now)})</>}. </>}
              {to
                ? 'Spot is much cheaper, but the cloud can reclaim it at short notice — fine for playing, risky during the first setup. The disk and games are kept when that happens.'
                : 'On-demand is full price and never reclaimed — the safe choice for the first setup or a long session. It uses your normal GPU quota, not the spot one.'}
            </p>
            <p className="text-slate-400">
              {machine.status === 'shelved' ? 'Applied when you restore it.'
                : machine.status === 'running' ? 'The cloud only switches a stopped machine: it is stopped, switched and started again (a couple of minutes; setup and games carry on).'
                : 'Switched in place (same disk); start it when you’re ready.'}
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn-neon text-xs" onClick={() => { setConfirm(null); onAction(machine, 'pricing', { spot: to }); }}>Switch to {to ? 'spot' : 'on-demand'}</button>
              <button type="button" className="text-slate-400 hover:text-slate-200 px-2" onClick={() => setConfirm(null)}>Cancel</button>
            </div>
          </div>
        );
      })()}>
                {machine.spot ? 'Spot' : 'On-demand'}{priceFor(!!machine.spot) != null && <span className="text-slate-400 tabular-nums"> · ≈{money(priceFor(!!machine.spot)!)}/h</span>}
              </ModifyRow>
              <ModifyRow icon="▣" label="Screen"
                note={isBig ? <>Native ultrawide and 4K. Normal (up to 2560×1600) is the safest.</>
                  : bigPossible ? <>Normal is the safest. Big screen fits ultrawide and 4K natively{bigScreen?.extraPerHour ? ` (+${money(bigScreen.extraPerHour)}/h)` : ''}; experimental.</>
                  : <>Normal is the safest. Big screen isn&apos;t offered for this GPU here.</>}
                action={canSwitchBig ? <button type="button" disabled={busy} className={ROW_BTN} onClick={() => setConfirm(confirm === 'big-screen' ? null : 'big-screen')}>{isBig ? 'Switch to normal' : 'Switch to big screen'}</button> : null}
                badge={!canSwitchBig ? null
                  : s === 'running' ? { text: 'needs restart', tone: 'restart' }
                  : s === 'stopped' ? { text: 'slower next start', tone: 'later' }
                  : s === 'shelved' ? { text: 'at restore', tone: 'later' } : null}
                panel={confirm === 'big-screen' && (() => {
        const to = !isBig;
        const base = sizePrice(shape, !!machine.spot, machine.region);
        const now = base != null ? base : null;
        const next = base != null ? base - (isBig ? bigExtra : 0) + (to ? (bigScreen?.extraPerHour || 0) : 0) : null;
        return (
          <div className="mt-2.5 rounded border border-neon-magenta/40 p-3 text-xs text-slate-300 space-y-2">
            <p>
              <strong className="text-slate-100">{to ? 'Switch to big screen?' : 'Switch off big screen?'}</strong>{' '}
              {to
                ? 'NVIDIA’s GRID driver lifts the screen limit from 2560×1600 to 4096×2160 — native ultrawide (3440×1440) and 4K. Experimental.'
                : 'Back to the standard driver: screens up to 2560×1600 (ultrawide still fills the screen, at 2560 wide).'}
              {next != null && <> ≈{money(next)}/hour while running{now != null && <> (now ≈{money(now)})</>}.</>}
            </p>
            <p className="text-slate-400">
              {machine.status === 'shelved' ? 'Applied when you restore it.'
                : <>{machine.status === 'running' ? 'It is stopped, switched and started again. ' : 'Switched in place; '}the next start installs the {to ? 'GRID' : 'standard'} driver (5–10 minutes, one extra restart). Games and settings are kept.
                  {to && machine.provider === 'gcp' && ' Google needs the "Virtual Workstation" GPU quota for this GPU in this region (the Regions page shows it). If Google refuses the switch on this machine, Shelve and Restore with big screen instead.'}</>}
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn-neon text-xs" onClick={() => { setConfirm(null); onAction(machine, 'big-screen', { on: to }); }}>{to ? 'Switch to big screen' : 'Switch off big screen'}</button>
              <button type="button" className="text-slate-400 hover:text-slate-200 px-2" onClick={() => setConfirm(null)}>Cancel</button>
            </div>
          </div>
        );
      })()}>
                {isBig
                  ? <span className="text-neon-magenta">Big screen · up to 4096×2160 · experimental</span>
                  : <>Normal · up to 2560×1600</>}
              </ModifyRow>
              {s !== 'shelved' && (
                <ModifyRow icon="▤" label="Storage"
                  note={<>A disk can only grow, never shrink{perGb ? <>. Each extra 100 GB costs about {money(perGb * 100)}/month, also while stopped</> : null}.</>}
                  action={diskInfo?.canResize ? <button type="button" disabled={busy} className={ROW_BTN} onClick={() => setDiskOpen((o) => !o)}>{diskOpen ? 'Close' : 'Enlarge'}</button> : null}
                  badge={!diskInfo?.canResize ? null
                    : diskInfo.resizeWhileRunning || s !== 'running' ? { text: 'no restart', tone: 'live' }
                    : { text: 'stop it first', tone: 'restart' }}>
                  {!diskInfo && <span className="tabular-nums">{machine.disk_size_gb ? `${machine.disk_size_gb} GB` : '—'}</span>}
                  <DiskMeter machineId={machine.id} status={machine.status} busy={busy} perGbMonth={perGb} hideButton
                    open={diskOpen} onOpenChange={setDiskOpen} onInfo={setDiskInfo}
                    onResize={(sizeGb) => onAction(machine, 'disk', { sizeGb })}
                    onUpdateScript={machine.provider === 'gcp' ? (restart) => onAction(machine, 'update-script', { restart }) : undefined} />
                </ModifyRow>
              )}
              {s !== 'shelved' && (
                <ModifyRow icon="◷" label="When idle"
                  note={sd
                    ? <>{s === 'stopped' ? `Stopped${stoppedDays ? ` ${stoppedDays} day${stoppedDays === 1 ? '' : 's'}` : ''}: the` : 'Once stopped, the'} {sd.diskGb} GB disk costs {money(sd.diskMonthly)}/month; shelved ≈{usdRange(sd.shelfEstimate.low, sd.shelfEstimate.high)}/month, but restoring takes longer than starting.</>
                    : <>Shelving snapshots the disk and deletes it: far cheaper to keep, but restoring takes longer than starting.</>}
                  action={<AutoShelvePicker bare value={autoShelve} saving={autoSaving} onChange={changeAutoShelve} />}
                  badge={{ text: 'no restart', tone: 'live' }}>
                  {autoShelve ? `Auto-shelve after ${autoShelve} day${autoShelve === 1 ? '' : 's'} stopped` : 'Stays stopped (auto-shelve is off)'}
                </ModifyRow>
              )}
            </ul>
          </section>
        );
      })()}

      {/* ---- Live log of the action in progress ---- */}
      {activeOp && (
        <div className="mt-4">
          <OperationConsole operationId={activeOp} onFinished={onOpFinished} />
        </div>
      )}
      {!activeOp && machine.last_error && ['failed', 'unknown', 'missing'].includes(machine.status) && (
        <div className="mt-4"><FriendlyErrorCard friendly={machine.last_error} /></div>
      )}

      {/* ---- Tabs ---- */}
      <div className="mt-4 flex gap-1 border-b border-white/5">
        {(['connect', 'monitor', 'architecture', 'activity'] as const).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(tab === t ? null : t)}
            className={`px-3 py-1.5 text-[0.72rem] uppercase tracking-label border-b-2 -mb-px ${tab === t ? 'border-neon-cyan text-neon-cyan' : 'border-transparent text-slate-500 hover:text-slate-300'}`}
          >
            {{ connect: 'Connect', monitor: 'Monitor', architecture: 'Architecture', activity: 'Activity' }[t]}
          </button>
        ))}
      </div>
      {tab === 'connect' && (
        <div className="pt-4">
          {machine.status === 'shelved'
            ? <p className="text-xs text-slate-500">Shelved — restore it to connect. Moonlight&apos;s pairing is kept; only the IP address changes.</p>
            : ['running', 'stopped', 'starting'].includes(machine.status)
            ? <>
              {machine.stream_hosts_both && ['running', 'stopped'].includes(machine.status) && <StreamHostSwitch machineId={machine.id} host={machine.stream_host || 'sunshine'} status={machine.status} onChanged={onOpFinished} />}
              <MachineConnectionPanel machineId={machine.id} name={machine.nickname} status={machine.status} quality={machine.streaming_quality} onStage={setStage} bigScreen={machine.display_driver === 'grid'}
                onResume={activeOp ? undefined : () => onAction(machine, 'resume-setup')} onStatusChange={onOpFinished}
                onResumeOnDemand={activeOp || !machine.spot || !PRICING_IN_PLACE.has(machine.provider) ? undefined : () => onAction(machine, 'pricing', { spot: false, start: true })} />
              </>
            : <p className="text-xs text-slate-500">Connection details appear once the machine exists and is running.</p>}
        </div>
      )}
      {tab === 'monitor' && (
        <div className="pt-4">
          {placeholderId || machine.status === 'shelved'
            ? <p className="text-xs text-slate-500">Telemetry appears once the machine exists and is running.</p>
            : <TelemetryPanel machineId={machine.id} status={machine.status} />}
        </div>
      )}
      {tab === 'architecture' && (
        <div className="pt-4">
          <ArchitectureDiagram machine={machine} setupStage={stage} />
        </div>
      )}
      {tab === 'activity' && (
        <div className="pt-4 space-y-2">
          {!history && <p className="text-xs text-slate-500 animate-pulse">&gt; loading…</p>}
          {history?.length === 0 && <p className="text-xs text-slate-500">No actions yet.</p>}
          {history?.map((op) => (
            <div key={op.id} className="rounded border border-white/5">
              <button type="button" onClick={() => setOpenOp(openOp === op.id ? null : op.id)} className="w-full text-left px-3 py-2 flex items-center gap-3 text-xs">
                <span className={op.status === 'succeeded' ? 'text-neon-lime' : op.status === 'failed' ? 'text-neon-pink' : 'text-neon-amber'}>
                  {op.status === 'succeeded' ? '✓' : op.status === 'failed' ? '✗' : '…'}
                </span>
                <span className="text-slate-200 flex-1">{op.title}</span>
                <span className="text-slate-500">{timeAgo(op.created_at)}</span>
              </button>
              {openOp === op.id && <div className="px-3 pb-3"><OperationConsole operationId={op.id} /></div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function MachinesPageInner() {
  const [machines, setMachines] = useState<Machine[] | null>(null);
  const [loadError, setLoadError] = useState<ApiError | null>(null);
  const [launchOpen, setLaunchOpen] = useState(false);
  const [activeOps, setActiveOps] = useState<Record<string, string>>({}); // machineId → operationId
  const [actionError, setActionError] = useState<{ machineId: string; error: ApiError } | null>(null);
  const [recent, setRecent] = useState<OperationSummary[]>([]);
  const [showPlatform, setShowPlatform] = useState(false);
  // Regions per cloud, for "restore in another region" (clouds that allow it).
  const [regionsBy, setRegionsBy] = useState<Record<string, Region[]>>({});
  const [gpuOf, setGpuOf] = useState<Record<string, string>>({});
  const [sizesBy, setSizesBy] = useState<Record<string, ShapeInfo[]>>({});
  const [shapeOf, setShapeOf] = useState<Record<string, ShapeInfo>>({});
  const [bigExtraOf, setBigExtraOf] = useState<Record<string, number>>({});
  const [bigOf, setBigOf] = useState<Record<string, { available: boolean; extraPerHour: number; notOnGpus?: string[] }>>({});
  // Regions this machine's GPU is offered in.
  const regionsFor = (m: Machine) => (regionsBy[m.provider] || []).filter((r) => !gpuOf[`${m.provider}:${m.instance_type}`] || r.gpus.includes(gpuOf[`${m.provider}:${m.instance_type}`]));
  useEffect(() => {
    apiFetch<{ providers: Array<{ provider: string; regions: Region[]; shapes: ShapeInfo[]; bigScreen?: { available: boolean; extraPerHour: number; notOnGpus?: string[] } }> }>('/machines/options')
      .then((o) => {
        setRegionsBy(Object.fromEntries(o.providers.map((p) => [p.provider, p.regions])));
        setGpuOf(Object.fromEntries(o.providers.flatMap((p) => p.shapes.map((sh) => [`${p.provider}:${sh.id}`, sh.gpuModel]))));
        setShapeOf(Object.fromEntries(o.providers.flatMap((p) => p.shapes.map((sh) => [`${p.provider}:${sh.id}`, sh]))));
        setSizesBy(Object.fromEntries(o.providers.map((p) => [p.provider, p.shapes])));
        setBigExtraOf(Object.fromEntries(o.providers.map((p) => [p.provider, p.bigScreen?.extraPerHour || 0])));
        setBigOf(Object.fromEntries(o.providers.filter((p) => p.bigScreen).map((p) => [p.provider, p.bigScreen!])));
      })
      .catch(() => undefined);
  }, []);

  const load = useCallback(async () => {
    try {
      const [list, ops] = await Promise.all([
        apiFetch<Machine[]>('/machines'),
        apiFetch<OperationSummary[]>('/operations?limit=12'),
      ]);
      setMachines(list);
      setRecent(ops);
      setLoadError(null);
      // Re-attach consoles for actions still running (e.g. after a page reload).
      setActiveOps((current) => {
        const next = { ...current };
        for (const op of ops) if (op.status === 'running' && op.machine_id && !next[op.machine_id]) next[op.machine_id] = op.id;
        return next;
      });
    } catch (e) {
      setLoadError(e as ApiError);
    }
  }, []);

  // Refresh fast while something is changing, slowly otherwise.
  const anyBusy = (machines || []).some((m) => BUSY.includes(m.status)) || Object.keys(activeOps).length > 0;
  useEffect(() => {
    load();
    const timer = setInterval(load, anyBusy ? 8000 : 30000);
    return () => clearInterval(timer);
  }, [load, anyBusy]);

  const runAction = async (machine: Machine, action: Action, body: Record<string, unknown> = {}) => {
    setActionError(null);
    try {
      // "Stop & shelve" is just Shelve: it stops the machine first by itself.
      const path = action === 'stop-shelve' ? 'shelve' : action;
      const res = await apiFetch<{ operationId: string | null }>(
        action === 'delete' ? `/machines/${machine.id}` : `/machines/${machine.id}/${path}`,
        { method: action === 'delete' ? 'DELETE' : 'POST', body: action === 'delete' ? undefined : body }
      );
      if (res.operationId) setActiveOps((ops) => ({ ...ops, [machine.id]: res.operationId! }));
      load();
    } catch (e) {
      setActionError({ machineId: machine.id, error: e as ApiError });
    }
  };

  // Auto-poll: a machine stuck mid-change gets one automatic Sync per page
  // view (the backend's 5-minute status check also catches it).
  const autoSynced = useRef<Set<string>>(new Set());
  useEffect(() => {
    for (const m of machines || []) {
      if (isStuck(m, activeOps[m.id] || null) && !autoSynced.current.has(m.id)) {
        autoSynced.current.add(m.id);
        runAction(m, 'sync');
      }
    }
  }, [machines]); // eslint-disable-line react-hooks/exhaustive-deps

  const finished = (machineId: string) => {
    // Leave the finished log visible a moment, then clear it and refresh.
    load();
    setTimeout(() => setActiveOps((ops) => { const next = { ...ops }; delete next[machineId]; return next; }), 15000);
  };

  const running = (machines || []).filter((m) => m.status === 'running');
  // Status first, then newest first. A failed launch with an active
  // operation (e.g. being retried or deleted) stays with the live ones.
  const isDead = (m: Machine) => isDeadStatus(m.status) && !activeOps[m.id];
  const byRank = byMachineOrder;
  const sorted = {
    live: (machines || []).filter((m) => !isDead(m)).sort(byRank),
    failed: (machines || []).filter(isDead).sort(byRank),
  };
  const hourly = running.reduce((sum, m) => sum + m.cost_per_hour, 0);
  // Billed every month whether or not you play: disks of existing machines, snapshots of shelved ones.
  const standing = (machines || []).reduce((sum, m) => sum + (!m.standing ? 0
    : m.status === 'shelved' ? m.standing.shelfMonthly || 0
    : ['running', 'stopped', 'starting', 'stopping', 'unknown'].includes(m.status) && !/^(pending|shelved):/.test(m.instance_id) ? m.standing.diskMonthly : 0), 0);
  const idleDisks = (machines || []).filter((m) => m.status === 'stopped' && m.standing);
  const couldSave = idleDisks.reduce((s, m) => s + m.standing!.diskMonthly - m.standing!.shelfEstimate.high, 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
        <div>
          <h1 className="text-xl font-bold neon-text mb-1 font-mono">[ MACHINES ]</h1>
          <p className="text-sm text-slate-400">
            {machines ? `${machines.length} machine${machines.length === 1 ? '' : 's'} · ${running.length} running` : 'Loading…'}
            {running.length > 0 && <> · <span className="text-neon-lime tabular-nums">≈{usd(hourly)}/hour</span> right now</>}
            {standing > 0 && <> · standing <Link href="/costs#standing" className="text-slate-200 tabular-nums hover:underline">≈{money(standing)}/month</Link></>}
          </p>
          {couldSave > 1 && (
            <p className="text-xs text-neon-amber mt-1">
              {idleDisks.length} stopped machine{idleDisks.length === 1 ? '' : 's'} keep{idleDisks.length === 1 ? 's' : ''} a full disk billed. Shelving would save at least {money(couldSave)}/month — see <Link href="/costs#standing" className="underline">Standing costs</Link>.
            </p>
          )}
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={() => setShowPlatform((v) => !v)} className="btn-neon text-xs">{showPlatform ? 'Hide' : 'How it works'}</button>
          <button type="button" onClick={() => setLaunchOpen(true)} className="btn-neon-magenta">[ LAUNCH_MACHINE ]</button>
        </div>
      </div>

      {showPlatform && (
        <section className="neon-card rounded-lg border border-white/10 p-5">
          <h2 className="label mb-3">Platform architecture — what runs where</h2>
          <ArchitectureDiagram provider={machines?.[0]?.provider || 'gcp'} />
        </section>
      )}

      {loadError && <FriendlyErrorCard message={loadError.message} tip={loadError.tip} friendly={loadError.friendly} />}
      {actionError && (
        <div>
          <p className="text-xs text-slate-500 mb-1">Couldn&apos;t start that action:</p>
          <FriendlyErrorCard message={actionError.error.message} tip={actionError.error.tip} friendly={actionError.error.friendly} />
        </div>
      )}

      {machines && machines.length === 0 && (
        <div className="neon-card rounded-lg border border-white/10 p-8 text-center space-y-4">
          <p className="font-mono text-neon-lime">&gt; NO_MACHINES_YET</p>
          <p className="text-sm text-slate-400 max-w-lg mx-auto">
            A machine is a GPU computer in <strong>your own</strong> cloud account that you stream games from. First add your cloud keys on the{' '}
            <Link href="/settings" className="text-neon-cyan hover:underline">Config page</Link>, then launch one here.
          </p>
          <button type="button" onClick={() => setLaunchOpen(true)} className="btn-neon-magenta">[ LAUNCH_YOUR_FIRST_MACHINE ]</button>
        </div>
      )}

      {/* Usable machines first (running → busy → stopped), failed launches
          last and folded away; newest first within each group. */}
      <div className="space-y-4">
        {sorted.live.map((m) => (
          <MachineCard
            key={m.id}
            machine={m}
            activeOp={activeOps[m.id] || null}
            onAction={runAction}
            onOpFinished={() => finished(m.id)}
            regions={regionsFor(m)}
            shape={shapeOf[`${m.provider}:${m.instance_type}`]} bigExtra={bigExtraOf[m.provider]}
            sizes={sizesBy[m.provider]} allRegions={regionsBy[m.provider]} bigScreen={bigOf[m.provider]}
          />
        ))}
      </div>
      {sorted.failed.length > 0 && (
        <details className="rounded-lg border border-white/10 bg-white/[0.02] px-3 py-2" open={sorted.live.length === 0}>
          <summary className="cursor-pointer text-sm text-slate-400">
            Failed launches ({sorted.failed.length}) <span className="text-xs text-slate-500">— nothing is running or billing for these; delete them to tidy up</span>
          </summary>
          <div className="mt-3 space-y-4">
            {sorted.failed.map((m) => (
              <MachineCard
                key={m.id}
                machine={m}
                activeOp={activeOps[m.id] || null}
                onAction={runAction}
                onOpFinished={() => finished(m.id)}
                regions={regionsFor(m)}
                shape={shapeOf[`${m.provider}:${m.instance_type}`]} bigExtra={bigExtraOf[m.provider]}
              />
            ))}
          </div>
        </details>
      )}

      {/* ---- Your own PCs at home (Windows + Sunshine) ---- */}
      <LocalMachines />

      {/* ---- SSH for the developer tools ---- */}
      <DevAccess machines={(machines || []).map((m) => ({
        id: m.id, provider: m.provider, region: m.region, status: m.status, ip: m.ip_address, name: m.nickname,
        instanceType: m.instance_type, dev: !!shapeOf[`${m.provider}:${m.instance_type}`]?.dev,
      }))} />

      {/* ---- Recent activity across all machines ---- */}
      {recent.length > 0 && (
        <section className="neon-card rounded-lg border border-white/10 p-5">
          <h2 className="label mb-3">Recent activity</h2>
          <ul className="divide-y divide-white/5">
            {recent.map((op) => (
              <li key={op.id} className="py-2 flex items-start gap-3 text-xs">
                <span className={op.status === 'succeeded' ? 'text-neon-lime' : op.status === 'failed' ? 'text-neon-pink' : 'text-neon-amber animate-pulse'}>
                  {op.status === 'succeeded' ? '✓' : op.status === 'failed' ? '✗' : '●'}
                </span>
                <div className="flex-1 min-w-0">
                  <p className="text-slate-200">{op.title}</p>
                  <p className="text-slate-500 truncate">{op.status === 'failed' && op.error ? op.error.title : op.last_message}</p>
                </div>
                <span className="text-slate-500 flex-shrink-0">{timeAgo(op.created_at)}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {launchOpen && <LaunchMachineModal onClose={() => { setLaunchOpen(false); load(); }} onLaunched={load} />}
    </div>
  );
}

export default function MachinesPage() {
  return (
    <RequireAuth>
      <MachinesPageInner />
    </RequireAuth>
  );
}
