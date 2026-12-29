/**
 * ============================================================================
 * src/services/QuotaRequestService.ts — ASK A CLOUD FOR MORE QUOTA, AND TRACK IT
 * ============================================================================
 *
 * One path for the web app and the TUI:
 *
 *   previewQuotaRequest   what would be sent (exactly), whether the saved key
 *                         may send it, and a sensible amount to ask for.
 *                         Changes nothing.
 *   sendQuotaRequest      records the request (table quota_requests), sends it
 *                         with the saved key, and keeps the cloud's answer.
 *   listQuotaRequests     every request on one cloud: the ones GGGH sent (with
 *                         who sent them, the reason, the limit you had and a
 *                         timeline) merged with what the cloud itself lists,
 *                         so requests made in the cloud's console show too.
 *
 * Why GGGH keeps its own record: Google overwrites a request when you ask
 * again, and none of the clouds keep the reason, the limit you had, or a
 * request they refused to take.
 *
 * Oracle has no API for limit increases (it opens a support request), so it
 * is read-only here.
 * ============================================================================
 */

import { query } from '../config/database';
import type { ProviderName, QuotaAsk, QuotaCall, QuotaPermission } from '../providers/shared/types';
import { toFriendlyError } from '../providers/errors';
import { providerFor } from './CredentialService';
import {
  getRegionAccess, getQuotaRequestHistory, forgetRegionAccess,
  type QuotaRequestRecord as CloudRecord, type RequestState as CloudState,
} from './RegionAccessService';

export type TrackedState = CloudState | 'sending' | 'failed';
export type SentFrom = 'web' | 'tui';
export interface RequestEvent { at: string; state: string; note: string }

/** One row of the request list: the cloud's view, plus what GGGH knows when it sent the request. */
export interface TrackedRecord extends Omit<CloudRecord, 'state'> {
  state: TrackedState;
  /** true = GGGH sent it (and has the reason, sender and timeline). false = found in the cloud's own list. */
  tracked: boolean;
  trackId?: string;
  sentFrom?: SentFrom;
  reason?: string | null;
  previousLimit?: number;
  events?: RequestEvent[];
}

export interface QuotaPreview {
  provider: ProviderName;
  region: string;
  key: string;
  label: string;
  unit: 'GPUs' | 'vCPUs';
  limit: number;
  used: number | null;
  suggested: number;
  /** Google only: needs a reason and a contact email. */
  needsReason: boolean;
  defaultReason: string;
  email: string;
  call: QuotaCall;
  permission: QuotaPermission;
  /** A request for this quota that is still waiting (a second one would be refused or replace it). */
  waiting?: { requested: number; status: string };
}

/** A failure with an HTTP status and (for a refused permission) the fix, for the route to pass on. */
export class QuotaRequestError extends Error {
  constructor(public status: number, message: string, public extra: Record<string, unknown> = {}) { super(message); }
}

const DEFAULT_REASON = 'Personal cloud gaming (GGGH): I stream games from a single cloud GPU machine.';
const MAX_ASK = 10_000;
/** A request that has been "sending" this long never got an answer back (the server restarted mid-call). */
const STALE_SENDING_MS = 3 * 60_000;
/** An open request the cloud's list no longer shows after this long was cancelled or has expired: stop it blocking a new ask. */
const VANISHED_OPEN_MS = 60 * 60_000;

/** How many to ask for when the person doesn't say: one more machine's worth. */
export function suggestedAsk(unit: 'GPUs' | 'vCPUs', limit: number): number {
  return unit === 'GPUs' ? Math.max(1, limit + 1) : Math.max(8, limit + 4);
}

// ---------------------------------------------------------------------------
// Finding the quota being asked for (it must be one the Regions check knows)
// ---------------------------------------------------------------------------
async function resolveTarget(userId: string, cloud: ProviderName, region: string, key: string) {
  if (cloud === 'oracle') {
    throw new QuotaRequestError(400, 'Oracle limit increases are support requests, which GGGH can’t send. Use the console link on the Regions page.');
  }
  const report = await getRegionAccess(userId, false);
  const c = report.clouds.find((x) => x.provider === cloud);
  if (!c?.connected) throw new QuotaRequestError(400, `${c?.label || cloud} isn’t connected. Add its keys on Config first.`);
  const projectWide = cloud === 'gcp' && key === 'GPUS_ALL_REGIONS';
  const r = projectWide ? c.regions.find((x) => x.quotaDetail?.some((q) => q.key === key)) : c.regions.find((x) => x.region === region);
  const detail = r?.quotaDetail?.find((q) => q.key === key);
  if (!r || !detail) throw new QuotaRequestError(400, 'GGGH doesn’t know that quota in that region. Re-check your regions and try again.');
  return { region: projectWide ? '' : r.region, detail };
}

async function contactEmail(userId: string): Promise<string> {
  const r = await query('SELECT email, quota_email FROM users WHERE id = $1', [userId]);
  return String(r.rows[0]?.quota_email || r.rows[0]?.email || '');
}

function parseWant(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_ASK) throw new QuotaRequestError(400, `Ask for a whole number between 1 and ${MAX_ASK}: the new total, not the extra.`);
  return n;
}

/** Waiting requests the cloud lists (or GGGH sent and has no answer for) for this quota. */
function waitingFor(detail: { pending?: Array<{ requested: number; status: string }> }) {
  const p = detail.pending?.[0];
  return p ? { requested: p.requested, status: p.status } : undefined;
}

// ---------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------
export async function previewQuotaRequest(userId: string, cloud: ProviderName, input: { region?: string; key?: string; want?: number }): Promise<QuotaPreview> {
  const { region, detail } = await resolveTarget(userId, cloud, String(input.region || ''), String(input.key || ''));
  const want = input.want == null ? suggestedAsk(detail.unit, detail.limit) : parseWant(input.want);
  const email = await contactEmail(userId);
  const provider: any = await providerFor(userId, cloud);
  const ask: QuotaAsk = { key: detail.key, region, want, email, reason: DEFAULT_REASON };
  const permission: QuotaPermission = await provider.quotaPermission(ask).catch((e: unknown) => ({ can: null, why: `Couldn’t check first: ${toFriendlyError(e, cloud).title}` }));
  return {
    provider: cloud, region, key: detail.key, label: detail.label, unit: detail.unit, limit: detail.limit, used: detail.used,
    suggested: suggestedAsk(detail.unit, detail.limit), needsReason: cloud === 'gcp', defaultReason: DEFAULT_REASON, email,
    call: provider.quotaCall(ask), permission, waiting: waitingFor(detail),
  };
}

// ---------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------
function rowToRecord(r: any): TrackedRecord {
  return {
    id: r.cloud_id || r.id, trackId: r.id, tracked: true, region: r.region, key: r.quota_key, label: r.label,
    requested: r.requested, granted: r.granted, state: r.state, status: r.status,
    created: new Date(r.created_at).toISOString(), updated: new Date(r.updated_at).toISOString(),
    sentFrom: r.sent_from, reason: r.reason, previousLimit: r.previous_limit, events: r.events || [],
  };
}

const event = (state: string, note: string): RequestEvent => ({ at: new Date().toISOString(), state, note });

/** A "sending" row that never got its answer would block the unique index for ever: close it. */
async function closeStale(userId: string, cloud: ProviderName) {
  await query(
    `UPDATE quota_requests
        SET state = 'failed', status = 'No answer came back from ' || provider || '. Check the cloud’s own request list before asking again.',
            events = events || $3::jsonb, updated_at = NOW()
      WHERE user_id = $1 AND provider = $2 AND state = 'sending' AND created_at < NOW() - ($4 || ' milliseconds')::interval`,
    [userId, cloud, JSON.stringify([event('failed', 'no answer came back')]), String(STALE_SENDING_MS)],
  );
}

export async function sendQuotaRequest(
  userId: string, cloud: ProviderName,
  input: { region?: string; key?: string; want?: unknown; reason?: string; from?: string },
): Promise<TrackedRecord> {
  const from: SentFrom = input.from === 'tui' ? 'tui' : 'web';
  const { region, detail } = await resolveTarget(userId, cloud, String(input.region || ''), String(input.key || ''));
  const want = parseWant(input.want);
  if (want <= detail.limit) throw new QuotaRequestError(400, `You already have ${detail.limit} ${detail.unit} here: ask for more than that (the new total).`);
  const reason = String(input.reason || '').trim().slice(0, 1000) || (cloud === 'gcp' ? DEFAULT_REASON : '');
  const email = await contactEmail(userId);
  const provider: any = await providerFor(userId, cloud);

  // Google keeps one request per quota and region: a new ask changes the one that exists (even one made in the console).
  let existingId: string | undefined;
  if (cloud === 'gcp') {
    const prefs: any[] | null = await provider.getQuotaRequests().catch(() => null);
    existingId = prefs?.find((p) => p.metric === detail.key && p.region === region)?.id || undefined;
  }
  const ask: QuotaAsk = { key: detail.key, region, want, email, reason, ...(existingId ? { existingId } : {}) };

  const perm: QuotaPermission = await provider.quotaPermission(ask).catch(() => ({ can: null, why: '' }));
  if (perm.can === false) throw new QuotaRequestError(403, perm.why, { permission: perm });

  await closeStale(userId, cloud);
  let rowId: string;
  try {
    const ins = await query(
      `INSERT INTO quota_requests (user_id, provider, region, quota_key, label, unit, previous_limit, requested, reason, email, sent_from, events)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [userId, cloud, region, detail.key, detail.label, detail.unit, detail.limit, want, reason || null, email || null, from,
        JSON.stringify([event('sending', `asked from the ${from === 'tui' ? 'terminal app' : 'web app'}`)])],
    );
    rowId = ins.rows[0].id;
  } catch (e: any) {
    if (e?.code === '23505') throw new QuotaRequestError(409, 'A request for this quota is already being sent or is waiting for the cloud. Wait for its answer first.');
    throw e;
  }

  try {
    const sent = await provider.sendQuotaRequest(ask);
    const up = await query(
      `UPDATE quota_requests SET state = 'open', cloud_id = $2, status = $3, events = events || $4::jsonb, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [rowId, sent.id, sent.status || 'sent', JSON.stringify([event('open', sent.status || 'sent to the cloud')])],
    );
    forgetRegionAccess(userId, cloud);   // so the Regions page shows it waiting
    return rowToRecord(up.rows[0]);
  } catch (error) {
    const why = toFriendlyError(error, cloud).title;
    await query(
      `UPDATE quota_requests SET state = 'failed', status = $2, events = events || $3::jsonb, updated_at = NOW() WHERE id = $1`,
      [rowId, why, JSON.stringify([event('failed', why)])],
    );
    throw new QuotaRequestError(502, `${cloud === 'gcp' ? 'Google' : cloud === 'aws' ? 'AWS' : 'Azure'} didn’t take the request: ${why}`);
  }
}

// ---------------------------------------------------------------------------
// Track: GGGH's own rows, brought up to date from the cloud's list
// ---------------------------------------------------------------------------
const near = (a: string | undefined, b: Date) => !a || Math.abs(new Date(a).getTime() - b.getTime()) < 24 * 3600_000;

export async function listQuotaRequests(userId: string, cloud: ProviderName): Promise<{
  provider: ProviderName; readable: boolean; note?: string; requests: TrackedRecord[]; checkedAt: string;
}> {
  const history = await getQuotaRequestHistory(userId, cloud);
  await closeStale(userId, cloud);
  const rows = (await query(`SELECT * FROM quota_requests WHERE user_id = $1 AND provider = $2 ORDER BY created_at DESC LIMIT 200`, [userId, cloud])).rows;

  const used = new Set<number>();
  const out: TrackedRecord[] = [];
  for (const row of rows) {
    const rec = rowToRecord(row);
    if (row.state === 'open' && history.readable) {
      // Same cloud id; else the same quota, region and amount sent around then.
      const i = history.requests.findIndex((h, n) => !used.has(n) && (
        (row.cloud_id && h.id === row.cloud_id && h.key === row.quota_key && h.region === row.region)
        || (!row.cloud_id && h.key === row.quota_key && h.region === row.region && h.requested === row.requested && near(h.created, row.created_at))));
      if (i >= 0) {
        const h = history.requests[i];
        used.add(i);
        if (h.state !== row.state || h.status !== row.status || h.granted !== row.granted) {
          const up = await query(
            `UPDATE quota_requests SET state = $2, status = $3, granted = $4, cloud_id = COALESCE(cloud_id, $5), events = events || $6::jsonb, updated_at = NOW() WHERE id = $1 RETURNING *`,
            [row.id, h.state, h.status, h.granted, h.id || null, JSON.stringify([event(h.state, h.status)])],
          );
          out.push(rowToRecord(up.rows[0]));
          continue;
        }
      } else if (Date.now() - new Date(row.created_at).getTime() > VANISHED_OPEN_MS) {
        // The unique index counts "open" as waiting, so a request the cloud forgot would block every new ask for ever.
        const note = 'The cloud no longer lists this request: it was cancelled or has expired.';
        const up = await query(
          `UPDATE quota_requests SET state = 'cancelled', status = $2, events = events || $3::jsonb, updated_at = NOW() WHERE id = $1 AND state = 'open' RETURNING *`,
          [row.id, note, JSON.stringify([event('cancelled', note)])],
        );
        out.push(up.rows[0] ? rowToRecord(up.rows[0]) : rec);
        continue;
      }
    } else if (row.cloud_id && row.state !== 'failed') {
      // Settled, but keep the cloud's copy from showing a second time.
      const i = history.requests.findIndex((h, n) => !used.has(n) && h.id === row.cloud_id && h.key === row.quota_key && h.region === row.region);
      if (i >= 0) used.add(i);
    }
    out.push(rec);
  }
  for (const [n, h] of history.requests.entries()) if (!used.has(n)) out.push({ ...h, tracked: false });

  out.sort((a, b) => String(b.updated || b.created || '').localeCompare(String(a.updated || a.created || '')));
  return { provider: cloud, readable: history.readable, ...(history.note ? { note: history.note } : {}), requests: out, checkedAt: history.checkedAt };
}
