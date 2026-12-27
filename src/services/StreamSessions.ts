/**
 * src/services/StreamSessions.ts — WHERE DO THE FRAMES GO?
 *
 * "The frame rate" is really several numbers, and they have different causes and cures:
 *
 *   1 Game renders     frames the game draws on the machine (its GPU / CPU, graphics settings)
 *   2 Machine sends    frames Sunshine encodes, never more than the stream is set to (its fps setting)
 *   3 Reaches you      what is left after the network lost some
 *   4 Shown on screen  what your device managed to decode and draw
 *
 * Each step can only pass on what the one before it delivers, so the first big drop is the limit. Delay (how late
 * a frame is) is a separate thing: a stream can run at a full 60 fps and still feel slow.
 *
 * 1 and 2 come from the machine's agent (TelemetryService / LocalMachineService samples). 3 and 4 only exist on the
 * device you play on: the TUI and the generated Mac / Linux command send Moonlight's end-of-stream stats here.
 * Every stream becomes a row in stream_sessions. The advice is worked out when a row is read, never stored, so the
 * web app and the TUI show the same words and better advice also reaches old sessions.
 */

import { query } from '../config/database';
import type { TelemetrySample } from '../providers/shared/setupScript';

export type Kind = 'cloud' | 'local';
export interface Launch { w?: number; h?: number; fps?: number; kbps?: number; codec?: string; hz?: number }
export interface ClientStats {
  w?: number; h?: number; fps?: number; kbps?: number; hz?: number;
  received?: number; decoded?: number; rendered?: number; netDropPct?: number; jitterDropPct?: number;
  latencyMs?: number; latencyVarMs?: number; hostMs?: number; decodeMs?: number; queueMs?: number; renderMs?: number;
}
export interface Summary {
  samples: number;
  game: { name: string; fps: number; low1: number | null; lowest: number | null; worstMs: number | null; stuttersPerMin: number | null } | null;
  sentFps: number | null; encodeMs: number | null; encoderPct: number | null; mbps: number | null;
  gpu: number | null; gpuPeak: number | null; gpuTemp: number | null; vramPct: number | null; topCore: number | null; cpu: number | null; ramPct: number | null;
  pingMs: number | null; jitterMs: number | null; lossPct: number | null; screenHz: number | null; throttled: number | null; screen: string | null; encoder: string | null;
}
export interface Step { key: 'game' | 'sent' | 'received' | 'shown'; label: string; fps: number | null; note: string }
export interface Verdict {
  limit: 'game' | 'encoder' | 'setting' | 'network' | 'device' | 'idle' | 'unknown';
  ok: boolean; title: string; why: string; fixes: string[];
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const r1 = (v: number) => Math.round(v * 10) / 10;
const nums = (xs: unknown[]) => xs.filter(isNum);
const avg = (xs: unknown[]) => { const n = nums(xs); return n.length ? r1(n.reduce((a, b) => a + b, 0) / n.length) : null; };
const max = (xs: unknown[]) => { const n = nums(xs); return n.length ? Math.max(...n) : null; };
const min = (xs: unknown[]) => { const n = nums(xs); return n.length ? Math.min(...n) : null; };
const streaming = (s: TelemetrySample) => isNum(s.g?.es) && (s.g!.es as number) > 0;

/** Moonlight's log (or just its stats lines, split by newlines or ";") as numbers. Null when it holds no stats. */
export function parseMoonlight(text: string): ClientStats | null {
  const t = String(text || '').slice(-200_000);
  const last = (re: RegExp) => { let m: RegExpExecArray | null, hit: RegExpExecArray | null = null; const g = new RegExp(re.source, 'g'); while ((m = g.exec(t))) hit = m; return hit; };
  const n = (re: RegExp) => { const m = last(re); return m && isNum(Number(m[1])) ? Number(m[1]) : undefined; };
  const size = last(/Video stream is (\d{3,5})x(\d{3,5})x(\d{2,3})/);
  const c: ClientStats = {
    w: size ? Number(size[1]) : undefined, h: size ? Number(size[2]) : undefined, fps: size ? Number(size[3]) : undefined,
    kbps: n(/Video bitrate: (\d+) kbps/), hz: n(/target (\d+) Hz with/),
    received: n(/Incoming frame rate from network: ([\d.]+) FPS/), decoded: n(/Decoding frame rate: ([\d.]+) FPS/), rendered: n(/Rendering frame rate: ([\d.]+) FPS/),
    netDropPct: n(/Frames dropped by your network connection: ([\d.]+)%/), jitterDropPct: n(/Frames dropped due to network jitter: ([\d.]+)%/),
    latencyMs: n(/Average network latency: ([\d.]+) ms/), latencyVarMs: n(/Average network latency: [\d.]+ ms \(variance: ([\d.]+) ms\)/),
    hostMs: n(/Host processing latency min\/max\/average: [\d.]+\/[\d.]+\/([\d.]+) ms/),
    decodeMs: n(/Average decoding time: ([\d.]+) ms/), queueMs: n(/Average frame queue delay: ([\d.]+) ms/), renderMs: n(/Average rendering time[^:;\n]*: ([\d.]+) ms/),
  };
  return isNum(c.received) ? c : null;
}

function throttleShare(xs: unknown[]): number | null {
  const m = xs.filter((v): v is string => typeof v === 'string' && /^0x[0-9a-f]+$/i.test(v)).map((v) => parseInt(v.slice(-8), 16));
  return m.length ? Math.round((m.filter((v) => v & 0xea).length / m.length) * 100) : null;
}

export function summarise(all: TelemetrySample[]): Summary | null {
  const xs = all.filter(streaming);
  if (!xs.length) return null;
  const g = (k: string) => xs.map((s) => s.g?.[k]);
  // The program that was on screen the longest (launchers show up in the log for a moment too).
  const count = new Map<string, number>();
  for (const s of xs) if (s.gf?.n && isNum(s.gf.f)) count.set(s.gf.n, (count.get(s.gf.n) || 0) + 1);
  const name = [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  const gf = xs.filter((s) => s.gf?.n === name && isNum(s.gf?.f)).map((s) => s.gf!);
  const ss = [...xs].reverse().find((s) => s.ss)?.ss || null;
  const encUs = avg(g('el'));
  return {
    samples: xs.length,
    game: name && gf.length ? {
      name, fps: avg(gf.map((x) => x.f))!, low1: avg(gf.map((x) => x.p1)), lowest: min(gf.map((x) => x.lo)), worstMs: max(gf.map((x) => x.ft)), stuttersPerMin: avg(gf.map((x) => x.sc)),
    } : null,
    // 0 = the encoder's average isn't filled in yet, not a frozen stream.
    sentFps: avg(g('ef').filter((v) => isNum(v) && v > 0)), encodeMs: encUs ? r1(encUs / 1000) : null, encoderPct: avg(g('eu')), mbps: avg(xs.map((s) => s.no)),
    gpu: avg(g('u')), gpuPeak: max([...g('u'), ...g('um')]), gpuTemp: max(g('tp')),
    vramPct: max(xs.map((s) => (isNum(s.g?.vu) && isNum(s.g?.vt) && s.g!.vt ? Math.round(((s.g!.vu as number) / (s.g!.vt as number)) * 100) : null))),
    topCore: avg(xs.map((s) => s.cc?.[0])), cpu: avg(xs.map((s) => s.c)), ramPct: max(xs.map((s) => (s.m?.[1] ? Math.round((s.m[0] / s.m[1]) * 100) : null))),
    pingMs: avg(xs.map((s) => s.rt?.r)), jitterMs: avg(xs.map((s) => s.rt?.j)), lossPct: avg(xs.map((s) => s.rt?.l)), screenHz: max(g('hz')),
    // Share of the time the GPU was held back by heat or power (0x2 power cap, 0x8 / 0x20 / 0x40 / 0x80 slowdowns).
    throttled: throttleShare(g('th')), screen: ss?.r || null, encoder: ss?.e || null,
  };
}

/** What the stream is set to: the most frames per second you can possibly see. */
export const targetFps = (launch?: Launch | null, client?: ClientStats | null) => client?.fps ?? launch?.fps ?? null;

/** Frames the machine sent: its encoder's own count, else worked back from what arrived plus what got lost. */
function sentOf(s: Summary | null, c: ClientStats | null): number | null {
  if (isNum(s?.sentFps)) return s!.sentFps;
  if (isNum(c?.received) && (c!.netDropPct ?? 0) < 95) return r1(c!.received! / (1 - (c!.netDropPct ?? 0) / 100));
  return null;
}

export function framePath(kind: Kind, s: Summary | null, c: ClientStats | null, launch?: Launch | null, live = false): Step[] {
  const target = targetFps(launch, c);
  const later = live ? 'known when the stream ends' : 'not recorded: start the stream from the GGGH terminal app';
  const lost = r1((c?.netDropPct ?? 0) + (c?.jitterDropPct ?? 0));
  return [
    { key: 'game', label: 'Game renders', fps: s?.game?.fps ?? null,
      note: s?.game ? [s.game.name, isNum(s.game.low1) ? `1% low ${Math.round(s.game.low1)}` : ''].filter(Boolean).join(' · ') : kind === 'local' ? 'no game seen (needs a Windows PC with agent 22 or newer)' : 'no game running' },
    { key: 'sent', label: 'Machine sends', fps: sentOf(s, c),
      note: [target ? `stream set to ${target}` : 'stream setting not known', isNum(s?.encodeMs) ? `${s!.encodeMs} ms to encode` : ''].filter(Boolean).join(' · ') },
    { key: 'received', label: 'Reaches you', fps: c?.received ?? null, note: c ? `${lost}% lost on the way` : later },
    { key: 'shown', label: 'Shown on screen', fps: c?.rendered ?? null, note: c ? (isNum(c.decodeMs) ? `${r1(c.decodeMs)} ms to decode` : '') : later },
  ];
}

/** The first step that loses frames, why, and what to change. */
export function diagnose(kind: Kind, s: Summary | null, c: ClientStats | null, launch?: Launch | null): Verdict {
  const target = targetFps(launch, c), sent = sentOf(s, c), game = s?.game || null;
  const f = Math.round;
  const mbps = (c?.kbps ?? launch?.kbps ?? 0) / 1000;
  const lower = mbps > 12 ? `Lower the bitrate from ${f(mbps)} Mbit/s: pick “Good” (12 Mbit/s) under Connection` : 'Pick a lower Connection preset (smaller picture and bitrate)';
  const cable = 'Use a network cable, or sit close to a 5 GHz Wi-Fi point';

  if (c && (c.netDropPct ?? 0) >= 3) {
    return { limit: 'network', ok: false, title: `The network: ${f(c.netDropPct!)}% of frames never arrived`,
      why: `The machine sent about ${f(sent ?? 0)} fps and ${f(c.received!)} reached you. Changing graphics settings won’t help.`,
      fixes: [lower, cable, 'Pause downloads and other streams on your connection', ...(kind === 'local' ? ['Away from home, the PC’s own upload speed is the ceiling'] : [])] };
  }
  if (c && (c.jitterDropPct ?? 0) >= 3) {
    return { limit: 'network', ok: false, title: `The network: ${f(c.jitterDropPct!)}% of frames came too late to show`, why: 'Everything arrives, but unevenly, so Moonlight skips the late frames.', fixes: [cable, lower] };
  }
  if (c && isNum(c.received) && isNum(c.rendered) && ((c.received >= 10 && c.rendered < c.received * 0.9) || (target && (c.decodeMs ?? 0) > 1000 / target))) {
    return { limit: 'device', ok: false, title: 'Your own device can’t keep up', why: `${f(c.received)} fps arrived but ${f(c.rendered)} were shown; decoding one takes ${r1(c.decodeMs ?? 0)} ms.`,
      fixes: ['Stream at a smaller size or a lower frame rate', 'Try the other video format (HEVC or H.264)', 'Close heavy programs on the device you play on'] };
  }
  if (game && target) {
    if (game.fps < target * 0.95) {
      const gpu = (s!.gpu ?? 0) >= 90, core = (s!.topCore ?? 0) >= 88;
      const why = `The game draws ${f(game.fps)} fps, under the ${target} the stream is set to. `;
      const hot = (s!.throttled ?? 0) >= 30 ? [`The GPU was slowed by heat or its power limit ${s!.throttled}% of the time: check cooling`] : [];
      if (gpu) return { limit: 'game', ok: false, title: `The game, held back by the GPU (${f(s!.gpu!)}% busy)`, why: why + 'The stream can’t show frames that were never drawn.', fixes: [...hot, 'Lower the game’s graphics settings or resolution, or turn on DLSS / FSR', ...(kind === 'cloud' ? ['Use a machine with a bigger GPU'] : [])] };
      if (core) return { limit: 'game', ok: false, title: `The game, held back by one CPU core (${f(s!.topCore!)}% busy)`, why: why + 'The GPU is waiting for the processor, so a bigger GPU won’t help.', fixes: ['Lower CPU-heavy settings: crowds, physics, view distance', ...(kind === 'cloud' ? ['Use a machine with faster cores (more cores won’t help)'] : [])] };
      return { limit: 'game', ok: false, title: 'The game’s own frame limit', why: why + `Neither the GPU (${f(s!.gpu ?? 0)}%) nor the CPU is busy, so a cap, v-sync or a loading screen is the likely reason.`, fixes: [...(isNum(s!.screenHz) && s!.screenHz < target * 0.95 ? [`The PC’s screen runs at ${s!.screenHz} Hz, which caps a game with v-sync: raise it to ${target} Hz or more`] : []), 'Turn off v-sync and any frame cap in the game', `Or set the cap to ${target}`] };
    }
    if (isNum(sent) && sent < target * 0.85) {
      return { limit: 'encoder', ok: false, title: 'Capturing and encoding the picture', why: `The game draws ${f(game.fps)} fps but the machine only sends ${f(sent)}, with the stream set to ${target}.`,
        fixes: [...((s!.gpu ?? 0) >= 95 ? [`The GPU is full: cap the game at ${target} fps to leave room for the stream`] : []), 'Stream at a smaller size'] };
    }
    const more = game.fps >= target * 1.25;
    return { limit: 'setting', ok: true, title: `Nothing is holding it back: ${target} fps is what the stream is set to`,
      why: more ? `The game draws ${f(game.fps)} fps, but a ${target} fps stream shows ${target} of them.` : `The game keeps up with the ${target} fps stream.`,
      fixes: more ? ['For smoother motion, raise Frame rate in the launcher, if your screen goes above 60 Hz', `Otherwise cap the game near ${target}: less heat, and more room for the stream`] : [] };
  }
  if (isNum(sent) && target && sent < target * 0.85) {
    if ((s?.gpu ?? 0) >= 90) return { limit: 'game', ok: false, title: `Probably the game: the GPU is ${f(s!.gpu!)}% busy`, why: `The machine sends ${f(sent)} of ${target} fps. The game’s own fps isn’t known here.`, fixes: ['Lower the game’s graphics settings'] };
    return { limit: 'idle', ok: true, title: 'Probably a still picture, not a problem', why: `The machine sends ${f(sent)} of ${target} fps${isNum(s?.gpu) ? `, with the GPU only ${f(s!.gpu!)}% busy` : ''}. Sunshine sends fewer frames when little moves, as on a desktop or in a menu.`, fixes: ['If it was during a game, turn on the game’s own fps counter and compare'] };
  }
  if (isNum(sent) && target) return { limit: 'setting', ok: true, title: `Nothing is holding it back: ${target} fps is what the stream is set to`, why: `The machine sends ${f(sent)} fps.`, fixes: [] };
  return { limit: 'unknown', ok: true, title: 'Not enough recorded to say', why: 'Start the stream from the GGGH terminal app: it records the stream’s settings and what reached your screen.', fixes: [] };
}

/** Delay, kept apart from frame rate on purpose. Null when it isn't known. */
export function delayOf(s: Summary | null, c: ClientStats | null): { ms: number; bad: boolean; text: string } | null {
  const net = c?.latencyMs ?? s?.pingMs;
  if (!isNum(net)) return null;
  const rest = (c?.hostMs ?? s?.encodeMs ?? 0) + (c?.decodeMs ?? 0) + (c?.queueMs ?? 0) + (c?.renderMs ?? 0);
  const ms = Math.round(net + rest);
  const parts = `${Math.round(net)} ms network + ${Math.round(rest)} ms machine and device`;
  return ms >= 80
    ? { ms, bad: true, text: `${ms} ms (${parts}). Controls feel late however high the frame rate is; only a shorter or better network route fixes that.` }
    : { ms, bad: false, text: `${ms} ms (${parts})` };
}

// ---- rows -------------------------------------------------------------------------------------------------

const GAP_S = 180;          // a pause shorter than this is the same stream
const WINDOW_MS = 24 * 3600_000;

async function samplesBetween(kind: Kind, id: string, from: Date, to: Date): Promise<TelemetrySample[]> {
  const sql = kind === 'cloud'
    ? 'SELECT data FROM machine_telemetry WHERE machine_id = $1 AND t >= $2 AND t <= $3 ORDER BY t'
    : 'SELECT data FROM local_samples WHERE machine_id = $1 AND at >= $2 AND at <= $3 ORDER BY at';
  return (await query(sql, [id, from, to])).rows.map((r: any) => r.data);
}

/** Up to 120 points: [seconds, game fps, sent fps, GPU %, busiest core %, ping ms]. */
function seriesOf(xs: TelemetrySample[]) {
  const s = xs.filter(streaming), every = Math.max(1, Math.ceil(s.length / 120));
  return s.filter((_, i) => i % every === 0).map((x) => [x.t - s[0].t, x.gf?.f ?? null, x.g?.ef ?? null, x.g?.u ?? null, x.cc?.[0] ?? null, x.rt?.r ?? null]);
}

/** Continuous stretches of streaming in a machine's samples. */
export function splitStreams(xs: TelemetrySample[]): TelemetrySample[][] {
  const out: TelemetrySample[][] = [];
  for (const s of xs.filter(streaming)) {
    const cur = out[out.length - 1];
    if (cur && s.t - cur[cur.length - 1].t <= GAP_S) cur.push(s); else out.push([s]);
  }
  return out;
}

/** Bring a machine's rows up to date with its samples. */
export async function syncSessions(userId: string, kind: Kind, id: string): Promise<void> {
  const now = Date.now(), from = new Date(now - WINDOW_MS);
  const samples = await samplesBetween(kind, id, from, new Date(now));
  const rows = (await query('SELECT id, device, started_at, ended_at FROM stream_sessions WHERE machine_id = $1 AND user_id = $2 AND (ended_at IS NULL OR ended_at > $3)', [id, userId, from])).rows as any[];

  // Rows a device opened: fill in the machine's side, and close them if the device never said goodbye.
  for (const r of rows.filter((x) => x.device)) {
    const t0 = r.started_at.getTime() / 1000;
    let end: Date | null = r.ended_at;
    if (end && now - end.getTime() > 10 * 60_000) continue; // finished and settled
    const own = samples.filter((s) => s.t >= t0 - 15 && (!end || s.t <= end.getTime() / 1000 + 15));
    if (!end) {
      const lastSeen = [...own].reverse().find(streaming)?.t;
      if (now / 1000 - (lastSeen ?? t0) > 600) end = new Date((lastSeen ?? t0) * 1000);
    }
    await query('UPDATE stream_sessions SET ended_at = $2, summary = $3, series = $4 WHERE id = $1', [r.id, end, JSON.stringify(summarise(own)), JSON.stringify(seriesOf(own))]);
    r.ended_at = end;
  }

  for (const run of splitStreams(samples)) {
    const a = run[0].t, b = run[run.length - 1].t;
    if (run.length < 3 || a * 1000 < from.getTime() + 5 * 60_000) continue; // a blip, or its start is outside the window
    if (rows.some((r) => r.device && r.started_at.getTime() / 1000 <= b + 60 && (r.ended_at ? r.ended_at.getTime() / 1000 : now / 1000) >= a - 60)) continue;
    const over = now / 1000 - b > GAP_S;
    await query(
      `INSERT INTO stream_sessions (user_id, kind, machine_id, started_at, ended_at, summary, series) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (machine_id, started_at) DO UPDATE SET ended_at = EXCLUDED.ended_at, summary = EXCLUDED.summary, series = EXCLUDED.series`,
      [userId, kind, id, new Date(a * 1000), over ? new Date(b * 1000) : null, JSON.stringify(summarise(run)), JSON.stringify(seriesOf(run))],
    );
  }
}

const within = (v: unknown, lo: number, hi: number) => { const n = Number(v); return Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n) : undefined; };

/** A device is starting a stream. Returns the row's id, to close it with. */
export async function startSession(userId: string, kind: Kind, id: string, launch: any): Promise<string> {
  const l: Launch = {
    w: within(launch?.width, 320, 7680), h: within(launch?.height, 240, 4320), fps: within(launch?.fps, 10, 500), kbps: within(launch?.kbps, 100, 500_000),
    codec: typeof launch?.codec === 'string' ? launch.codec.slice(0, 12) : undefined,
  };
  return (await query('INSERT INTO stream_sessions (user_id, kind, machine_id, device, started_at, launch) VALUES ($1, $2, $3, TRUE, NOW(), $4) RETURNING id', [userId, kind, id, JSON.stringify(l)])).rows[0].id;
}

/** The stream ended: keep Moonlight's stats. */
export async function endSession(userId: string, machineId: string, sessionId: string, stats: unknown): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) return false;
  const c = parseMoonlight(typeof stats === 'string' ? stats : '');
  const row = (await query(
    'UPDATE stream_sessions SET ended_at = NOW(), client = $4 WHERE id = $1 AND user_id = $2 AND machine_id = $3 AND device RETURNING kind',
    [sessionId, userId, machineId, c ? JSON.stringify(c) : null],
  )).rows[0];
  if (row) await syncSessions(userId, row.kind, machineId);
  return !!row;
}

export async function listSessions(userId: string, kind: Kind, id: string, limit = 20) {
  await syncSessions(userId, kind, id).catch((e) => console.error('stream sessions:', (e as Error).message));
  const rows = (await query('SELECT * FROM stream_sessions WHERE machine_id = $1 AND user_id = $2 ORDER BY started_at DESC LIMIT $3', [id, userId, Math.min(Math.max(limit, 1), 100)])).rows as any[];
  return rows.filter((r) => r.summary || r.client || !r.ended_at).map((r) => {
    const live = !r.ended_at;
    return {
      id: r.id, startedAt: r.started_at, endedAt: r.ended_at, live, device: r.device, seconds: Math.max(0, Math.round(((r.ended_at ?? new Date()).getTime() - r.started_at.getTime()) / 1000)),
      targetFps: targetFps(r.launch, r.client), launch: r.launch, client: r.client, summary: r.summary, series: r.series || [],
      path: framePath(kind, r.summary, r.client, r.launch, live), verdict: diagnose(kind, r.summary, r.client, r.launch), delay: delayOf(r.summary, r.client),
    };
  });
}

/** The same picture for the stream running right now, from the last two minutes. Null when nobody is streaming. */
export async function liveFrames(kind: Kind, machineId: string, samples: TelemetrySample[]) {
  const last = samples[samples.length - 1];
  if (!last || !streaming(last) || Date.now() / 1000 - last.t > 180) return null;
  const s = summarise(samples.filter((x) => x.t >= last.t - 120));
  const launch = (await query('SELECT launch FROM stream_sessions WHERE machine_id = $1 AND device AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1', [machineId]).catch(() => ({ rows: [] as any[] }))).rows[0]?.launch || null;
  return { path: framePath(kind, s, null, launch, true), verdict: diagnose(kind, s, null, launch), delay: delayOf(s, null), targetFps: targetFps(launch, null) };
}

/** Every 10 minutes: keep the log complete even when nobody is looking, before the raw samples expire. */
export async function streamSessionsJob(): Promise<void> {
  const list = (await query(
    `SELECT 'cloud' AS kind, id, user_id FROM machines WHERE status = 'running' OR stopped_at > NOW() - INTERVAL '1 hour'
     UNION ALL SELECT 'local', id, user_id FROM local_machines WHERE last_seen_at > NOW() - INTERVAL '1 hour'`,
  )).rows as Array<{ kind: Kind; id: string; user_id: string }>;
  for (const m of list) await syncSessions(m.user_id, m.kind, m.id).catch((e) => console.error(`stream sessions ${m.id}:`, (e as Error).message));
  await query(`DELETE FROM stream_sessions WHERE started_at < NOW() - INTERVAL '180 days'`);
}
