'use client';

/**
 * ============================================================================
 * frontend/components/MoonlightLauncher.tsx — "PAIR" AND "LAUNCH MOONLIGHT"
 * ============================================================================
 *
 * Moonlight is the app you play on. A website can't start programs on your
 * computer directly (browsers forbid it for safety), so this gives you the
 * exact Moonlight COMMAND to run — copy it into a terminal, or download a
 * small launcher file you double-click. Both use settings that match the
 * machine's server-side configuration.
 *
 * 1) PAIR (once per device): press the button → the backend picks a PIN and
 *    shows `moonlight pair <ip> --pin 1234`. Run it; the backend enters the
 *    same PIN into Sunshine for you (MachineService.pair). Live log below.
 *
 * 2) LAUNCH: `moonlight stream <ip> "<app>" --resolution … --fps …
 *    --bitrate … --video-codec …` with values from the machine's streaming
 *    quality preset:
 *       budget  1280x720  @30  3 Mbps  H.264
 *       good    1920x1080 @60  8 Mbps  HEVC
 *       high    2560x1440 @60 12 Mbps  HEVC
 *       ultra   2560x1440 @60 20 Mbps  HEVC
 *    "ultra" is capped at 2560x1440 because the machines use datacenter GPUs
 *    (T4/L4/A10G/A10), whose virtual screen is limited to 2560x1600 — the
 *    streaming container is configured with that same cap.
 *    "Your screen" reshapes the stream to your display (MacBook 16:10 or
 *    full-notch, ultrawide 21:9/32:9, tablets): same pixel budget as the
 *    preset, the display's aspect ratio, within 2560x1600 (lib/screens.ts).
 *    The machine builds a matching virtual screen for any size requested.
 *    Always --no-multi-controller (Moonlight's "Force gamepad #1 always
 *    connected"): with several gamepads one physical pad can appear twice.
 *    The app names ("Desktop", "Steam (Big Picture)"…) are the ones defined
 *    in the Sunshine container on the machine.
 *
 * Moonlight's command line (moonlight-qt) runs on Windows, macOS and Linux.
 * On phones/TVs/consoles, open the Moonlight app and pick the machine instead.
 * ============================================================================
 */

import { useEffect, useMemo, useState } from 'react';
import { apiFetch, ApiError } from '@/lib/auth';
import OperationConsole from './OperationConsole';
import ThemedSelect from './ThemedSelect';
import FriendlyErrorCard from './FriendlyErrorCard';
import { NightjarPair, NightjarLaunch, useStreamClient } from './StreamClient';
import { CLIENT_LABEL } from '@/lib/streamClient';
import { saveAndRunCommand, terminalMoveLines } from '@/lib/localCommand';
import { SCREENS, fitResolution, detectScreen, detectAllScreens, canListScreens, MAX_W, MAX_H, GRID_MAX, type AttachedScreen } from '@/lib/screens';

type OS = 'windows' | 'macos' | 'linux';

/** Stream settings per quality preset (see header). */
const PRESETS: Record<string, { resolution: string; fps: number; bitrateKbps: number; codec: 'H.264' | 'HEVC'; label: string }> = {
  budget: { resolution: '1280x720', fps: 30, bitrateKbps: 3000, codec: 'H.264', label: 'Budget · 720p30 · 3 Mbps' },
  good: { resolution: '1920x1080', fps: 60, bitrateKbps: 8000, codec: 'HEVC', label: 'Good · 1080p60 · 8 Mbps' },
  high: { resolution: '2560x1440', fps: 60, bitrateKbps: 12000, codec: 'HEVC', label: 'High · 1440p60 · 12 Mbps' },
  ultra: { resolution: '2560x1440', fps: 60, bitrateKbps: 20000, codec: 'HEVC', label: 'Ultra · 1440p60 · 20 Mbps (max for datacenter GPUs)' },
};

/** Apps defined in the Sunshine container on the machine. */
const APPS = ['Desktop', 'Steam (Big Picture)', 'Steam', 'Battle.net', 'Discord', 'Google Chrome', 'Heroic Games Launcher', 'Lutris', 'Firefox'];

/** Where Moonlight's program lives on each OS (default install locations). */
const MOONLIGHT_EXE: Record<OS, string> = {
  windows: '"%ProgramFiles%\\Moonlight Game Streaming\\Moonlight.exe"',
  macos: '/Applications/Moonlight.app/Contents/MacOS/Moonlight',
  linux: 'moonlight',
};

function detectOS(): OS {
  if (typeof navigator === 'undefined') return 'windows';
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes('mac')) return 'macos';
  if (ua.includes('linux') && !ua.includes('android')) return 'linux';
  return 'windows';
}

function isMobile(): boolean {
  return typeof navigator !== 'undefined' && /android|iphone|ipad|ipod/i.test(navigator.userAgent);
}

/** Put a value in quotes suitable for this OS's shell. */
function quote(value: string, os: OS): string {
  return os === 'windows' ? `"${value}"` : `'${value.replace(/'/g, `'\\''`)}'`;
}

function CopyBox({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="relative">
      <pre className="whitespace-pre-wrap break-all text-[0.72rem] font-mono text-neon-lime bg-black/40 border border-white/10 rounded p-3 pr-16">{text}</pre>
      <button
        type="button"
        onClick={async () => {
          try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* select manually */ }
        }}
        className="absolute top-2 right-2 text-[0.7rem] uppercase tracking-label text-neon-cyan/80 hover:text-neon-cyan border border-neon-cyan/30 rounded px-2 py-0.5"
      >
        {copied ? 'copied ✓' : 'copy'}
      </button>
    </div>
  );
}

/** Offer text as a file download (done entirely in the browser). */
function download(filename: string, content: string) {
  const url = URL.createObjectURL(new Blob([content], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function MoonlightLauncher({
  machineId, host, quality, ready, progress, bigScreen = false, name,
}: {
  /** The machine's name as the streaming host announces it (Nightjar finds a saved PC by it). */
  name?: string;
  /** EXPERIMENTAL GRID-driver machine: screens up to 4096x2160 instead of 2560x1600. */
  bigScreen?: boolean;
  machineId: string;
  host: string;
  quality: string;        // the machine's streaming preset
  ready: boolean;         // on-machine setup finished and Sunshine up?
  progress?: string;      // where the setup is, shown while it isn't ready
}) {
  const [os, setOs] = useState<OS>('windows');
  const [app, setApp] = useState('Desktop');
  const [preset, setPreset] = useState(PRESETS[quality] ? quality : 'high');
  const [fullscreen, setFullscreen] = useState(true);
  // Off by default: these cloud machines (datacenter GPUs, virtual screens on Linux) can't produce HDR. Moonlight falls back to normal colour if asked anyway.
  const [hdr, setHdr] = useState(false);
  // Screen shape: 'auto' = the screen this browser window is on;
  // 'attached:<key>' = one of this computer's displays (multi-monitor);
  // else a SCREENS preset id.
  const [screenId, setScreenId] = useState('16x9');
  const [detected, setDetected] = useState<{ w: number; h: number } | null>(null);
  const [attached, setAttached] = useState<AttachedScreen[] | null>(null);
  const [listTried, setListTried] = useState(false);
  const findScreens = async () => { setListTried(true); setAttached(await detectAllScreens(true)); };
  const { client } = useStreamClient();
  const [pairing, setPairing] = useState<{ operationId: string; pin: string; host: string } | null>(null);
  const [pairError, setPairError] = useState<ApiError | null>(null);
  const [pairBusy, setPairBusy] = useState(false);
  const mobile = typeof window !== 'undefined' && isMobile();

  useEffect(() => setOs(detectOS()), []);
  useEffect(() => {
    // Default to this screen's shape when it isn't plain 16:9 (e.g. a MacBook).
    const d = detectScreen();
    setDetected(d);
    // All displays, if the browser already has permission to list them.
    detectAllScreens(false).then((list) => list && setAttached(list));
    try { const saved = localStorage.getItem('moonlight.screen'); if (saved) { setScreenId(saved); return; } } catch { /* no storage */ }
    if (d && Math.abs(d.w / d.h - 16 / 9) > 0.02) setScreenId('auto');
  }, []);
  useEffect(() => {
    // Dragging the browser to another monitor changes "this screen".
    const update = () => setDetected(detectScreen());
    window.addEventListener('resize', update);
    window.addEventListener('focus', update);
    return () => { window.removeEventListener('resize', update); window.removeEventListener('focus', update); };
  }, []);
  const pickScreen = (id: string) => { setScreenId(id); try { localStorage.setItem('moonlight.screen', id); } catch { /* no storage */ } };
  useEffect(() => { if (PRESETS[quality]) setPreset(quality); }, [quality]);

  const base = PRESETS[preset];
  const exe = MOONLIGHT_EXE[os];
  // The stream's size: the preset's pixel budget in the chosen screen's shape.
  const screen = screenId === 'auto' ? detected
    : screenId.startsWith('attached:') ? attached?.find((x) => `attached:${x.key}` === screenId) || detected
    : SCREENS.find((x) => x.id === screenId) || null;
  const [bw, bh] = base.resolution.split('x').map(Number);
  const capW = bigScreen ? GRID_MAX.w : MAX_W;
  const capH = bigScreen ? GRID_MAX.h : MAX_H;
  // Big-screen machines on High/Ultra aim for the screen's full size.
  const budget = bigScreen && screen && (preset === 'high' || preset === 'ultra') ? screen.w * screen.h : bw * bh;
  const fitted = screen && screenId !== '16x9' ? fitResolution(screen, budget, capW, capH) : { w: bw, h: bh };
  // Bitrate follows the pixel count (within ±40% of the preset's).
  const scale = Math.min(bigScreen ? 2.5 : 1.4, Math.max(0.6, (fitted.w * fitted.h) / (bw * bh)));
  const p = { ...base, resolution: `${fitted.w}x${fitted.h}`, bitrateKbps: Math.round((base.bitrateKbps * scale) / 500) * 500 };
  const capped = !!screen && (screen.w > capW || screen.h > capH) && fitted.w * fitted.h < screen.w * screen.h && (fitted.w === capW || fitted.h === capH);

  const streamCommand = useMemo(() => [
    exe, 'stream', host, quote(app, os),
    '--resolution', p.resolution,
    '--fps', String(p.fps),
    '--bitrate', String(p.bitrateKbps),
    '--video-codec', p.codec,
    '--display-mode', fullscreen ? 'fullscreen' : 'windowed',
    '--audio-config', 'stereo',
    '--game-optimization',
    '--quit-after',
    // "Force gamepad #1 always connected": one controller on the machine.
    // With several, one physical pad can show up twice in games.
    '--no-multi-controller',
    hdr && p.codec !== 'H.264' ? '--hdr' : '--no-hdr',
  ].join(' '), [exe, host, app, os, p, fullscreen, hdr]);

  // macOS with a chosen display: move the Terminal window there first (Moonlight opens where Terminal is), then stream.
  const target = os === 'macos' && screenId.startsWith('attached:') ? attached?.find((x) => `attached:${x.key}` === screenId)?.target : undefined;
  const targetName = os === 'macos' && screenId.startsWith('attached:') ? attached?.find((x) => `attached:${x.key}` === screenId)?.label : undefined;
  const macMoveCommand = useMemo(() => (target
    ? saveAndRunCommand(`moonlight-${app}.sh`, ['#!/bin/bash', `# Gints Global Gaming Hubjob: stream "${app.replace(/["\r\n]/g, ' ')}" from ${host}`, ...terminalMoveLines(target, targetName), streamCommand, 'tback', ''].join('\n'))
    : null), [target, targetName, app, host, streamCommand]);

  const pairCommand = pairing ? `${exe} pair ${pairing.host} --pin ${pairing.pin}` : '';

  const launcherFile = () => {
    const safeName = app.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    if (os === 'windows') {
      download(`moonlight-${safeName}.bat`, `@echo off\r\nREM Gints Global Gaming Hubjob: stream "${app}" from ${host}\r\n${streamCommand.replace(/'/g, '"')}\r\n`);
    } else {
      // macOS: .command files open in Terminal on double-click (you may need to
      // allow it once: right-click → Open). Linux: run with "sh file.sh".
      download(`moonlight-${safeName}.${os === 'macos' ? 'command' : 'sh'}`, `#!/bin/sh\n# Gints Global Gaming Hubjob: stream "${app}" from ${host}\n${streamCommand}\n`);
    }
  };

  const startPairing = async (pin?: string) => {
    setPairBusy(true);
    setPairError(null);
    try {
      setPairing(await apiFetch<{ operationId: string; pin: string; host: string }>(`/machines/${machineId}/pair`, { method: 'POST', body: pin ? { pin } : undefined }));
    } catch (e) {
      setPairError(e as ApiError);
    } finally {
      setPairBusy(false);
    }
  };

  return (
    <div className="space-y-5 text-sm">
      {!ready && (
        <p className="text-xs text-neon-amber">⚠ Not ready yet{progress ? ` (${progress})` : ''}. Pairing and the launch command unlock here by themselves once Setup progress says it’s ready.</p>
      )}
      {mobile && (
        <p className="text-xs text-slate-400">On a phone or tablet: open the Moonlight app, tap + and add <span className="font-mono">{host}</span>. The commands below are for Windows, macOS and Linux.</p>
      )}

      {/* OS picker */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="label mr-1">Your computer</span>
        {(['windows', 'macos', 'linux'] as OS[]).map((o) => (
          <button key={o} type="button" onClick={() => setOs(o)}
            className={`text-xs rounded border px-2.5 py-1 ${os === o ? 'border-neon-cyan text-neon-cyan bg-neon-cyan/[0.06]' : 'border-white/10 text-slate-400 hover:border-white/30'}`}>
            {{ windows: 'Windows', macos: 'macOS', linux: 'Linux' }[o]}
          </button>
        ))}
        <a href="https://moonlight-stream.org" target="_blank" rel="noopener noreferrer" className="text-xs text-neon-cyan hover:underline ml-auto">Get Moonlight ↗</a>
      </div>

      {/* 1. Pair */}
      <div className="space-y-2">
        <p className="label">1 · Pair this device (once)</p>
        {!pairing && client === 'nightjar' ? (
          ready ? <NightjarPair address={host} hostLabel="the machine’s streaming host" busy={pairBusy} onSend={(pin) => startPairing(pin)} />
            : <p className="text-xs text-slate-500">Pairing opens here when setup is ready.</p>
        ) : !pairing ? (
          // Disabled until setup reaches "Ready to stream": Sunshine isn't
          // running before that, and pairing gives up after 3 minutes.
          <button type="button" onClick={() => startPairing()} disabled={pairBusy || !ready} className="btn-neon text-xs disabled:opacity-50 disabled:cursor-not-allowed">
            {pairBusy ? 'Preparing…' : ready ? 'Pair Moonlight (one click)' : 'Pair Moonlight (available when setup is ready)'}
          </button>
        ) : (
          <>
            {client === 'nightjar'
              ? <p className="text-xs text-slate-300">Start pairing in Nightjar now if you haven’t (Add PC, then Pair). GGGH is entering PIN <strong className="text-neon-lime font-mono">{pairing.pin}</strong> into the streaming host.</p>
              : <>
                <p className="text-xs text-slate-300">Run this now — the app enters PIN <strong className="text-neon-lime font-mono">{pairing.pin}</strong> into Sunshine for you:</p>
                <CopyBox text={pairCommand} />
              </>}
            <OperationConsole operationId={pairing.operationId} height="max-h-40" />
            <button type="button" onClick={() => setPairing(null)} className="text-xs text-slate-400 hover:text-slate-200">New PIN</button>
          </>
        )}
        {pairError && <FriendlyErrorCard message={pairError.message} tip={pairError.tip} friendly={pairError.friendly} />}
      </div>

      {/* 2. Launch */}
      <div className="space-y-3">
        <p className="label">2 · Launch {CLIENT_LABEL[client]}</p>
        {client === 'nightjar' ? (
          <NightjarLaunch os={os} pcName={name || host} app={app} apps={APPS} onApp={setApp} copyBox={(t) => <CopyBox text={t} />} />
        ) : (<>
        <div className="grid sm:grid-cols-3 gap-3">
          <label className="text-xs text-slate-400 space-y-1">
            <span className="block">What to open</span>
            <ThemedSelect ariaLabel="What to open" value={app} onChange={setApp} options={APPS.map((a) => ({ value: a, label: a }))} />
          </label>
          <label className="text-xs text-slate-400 space-y-1">
            <span className="block">Quality {preset === quality && '(machine default)'}</span>
            <ThemedSelect ariaLabel="Quality" value={preset} onChange={setPreset}
              options={Object.entries(PRESETS).map(([k, v]) => ({ value: k, label: v.label, hint: k === quality ? 'this machine’s default' : undefined }))} />
          </label>
          <label className="text-xs text-slate-400 space-y-1">
            <span className="block">Your screen</span>
            <ThemedSelect ariaLabel="Your screen" align="right" value={screenId} onChange={pickScreen}
              options={[
                { value: 'auto', label: `The screen this window is on${detected ? ` (${detected.w}×${detected.h})` : ''}`, disabled: !detected, hint: 'follows this window if you drag it to another monitor' },
                ...(attached || []).map((x) => ({ value: `attached:${x.key}`, group: 'Your displays', label: `${x.label} (${x.w}×${x.h})`, hint: [x.primary && 'main display', x.current && 'this window is on it'].filter(Boolean).join(' · ') || undefined })),
                ...SCREENS.map((x) => ({ value: x.id, group: x.group, label: x.label })),
              ]} />
          </label>
        </div>
        <p className="text-[0.7rem] text-slate-500 leading-relaxed">
          More than one monitor? Pick the one you&apos;ll play on — Moonlight streams to the display its window is on.
          {attached
            ? <> {attached.length} display{attached.length === 1 ? '' : 's'} found.</>
            : canListScreens()
              ? <> <button type="button" onClick={findScreens} className="text-neon-cyan hover:underline">Find my other displays</button>{listTried && ' (permission refused — allow “window management” for this site in the browser, or pick a size from the list)'}</>
              : <> This browser can only see the screen its window is on: drag this window to the other monitor and choose “The screen this window is on”, or pick the size from the list.</>}
        </p>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400">
          <span>Stream: <span className="font-mono text-slate-200">{fitted.w}×{fitted.h}</span> @ {p.fps} fps · {(p.bitrateKbps / 1000).toFixed(1)} Mbps</span>
          <span className="text-slate-500">In the Moonlight app instead: Settings → Resolution → Custom → {fitted.w}×{fitted.h}</span>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={fullscreen} onChange={(e) => setFullscreen(e.target.checked)} /> Full screen
          </label>
          <label className={`flex items-center gap-2 ${p.codec === 'H.264' ? 'opacity-50' : ''}`} title="These cloud machines can't produce HDR (datacenter GPUs with a virtual screen), so this is off. Turn it on only to try: Moonlight streams normal colour when the machine can't do it. Needs HEVC or AV1.">
            <input type="checkbox" checked={hdr && p.codec !== 'H.264'} disabled={p.codec === 'H.264'} onChange={(e) => setHdr(e.target.checked)} /> HDR (off: this machine can’t make it)
          </label>
        </div>
        {screen && screenId !== '16x9' && (
          <p className="text-[0.7rem] text-slate-500 leading-relaxed">
            The machine makes its screen exactly this shape, so games and the desktop fill your display with no black bars.
            {capped && <> Your screen is bigger than the {capW}×{capH} {bigScreen ? 'this big-screen machine' : 'a datacenter GPU'} can drive, so the stream keeps its shape at up to that size and Moonlight scales it up to fill the display.</>}
            {/* Notched MacBooks are ~1.54:1 across the whole panel (16:10 below the notch). */}
            {Math.abs(screen.w / screen.h - 1.543) < 0.008 && <> Using the whole screen puts the top strip behind the notch; pick “below the notch” if the menu bar of games gets hidden.</>}
          </p>
        )}
        {ready
          ? <CopyBox text={macMoveCommand || streamCommand} />
          : <p className="rounded border border-white/10 bg-white/[0.02] px-3 py-2 text-xs text-slate-500">The launch command appears here when the machine is ready. Before that, Moonlight can only say “Failed to connect”.</p>}
        {ready && macMoveCommand && <p className="text-[0.7rem] text-slate-500 leading-relaxed">Moonlight opens on the display where Terminal is, so this saves a small script under ~/gggh that moves the Terminal window onto the display you picked, streams, then moves it back (Terminal or iTerm2 only).</p>}
        <div className="flex flex-wrap gap-2">
          {ready && os !== 'macos' && <button type="button" onClick={launcherFile} className="btn-neon-magenta text-xs">
            ⬇ Download launcher ({os === 'windows' ? '.bat' : '.sh'})
          </button>}
        </div>
        <p className="text-[0.7rem] text-slate-500 leading-relaxed">
          {os === 'windows' && 'Double-click the .bat file, or paste the command into Command Prompt. '}
          {os === 'macos' && 'Paste the command into Terminal (macOS blocks downloaded launcher files, so there is no download). '}
          {os === 'linux' && 'Paste the command into a terminal, or run: sh <file>.sh. Using the Flatpak? Replace "moonlight" with "flatpak run com.moonlight_stream.Moonlight". '}
          Settings match the machine&apos;s {PRESETS[quality] ? `"${quality}"` : ''} preset; the stream uses about {Math.round((p.bitrateKbps * 3600) / 8 / 1000 / 100) / 10} GB per hour, billed by the cloud as data out.
        </p>
        </>)}
      </div>
    </div>
  );
}
