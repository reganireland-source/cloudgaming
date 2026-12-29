/**
 * ============================================================================
 * src/services/MachineService.ts — THE LIFE CYCLE OF A GAMING MACHINE
 * ============================================================================
 *
 * WHAT A "SERVICE" IS
 * -------------------
 * Route files (src/api/routes/) deal with HTTP: reading requests and sending
 * responses. SERVICES hold the actual business logic, so it can be reused and
 * read without HTTP noise. routes/machines.ts calls these functions.
 *
 * WHAT THIS SERVICE DOES (works the same for every cloud)
 * -------------------------------------------------------
 *   launch     create a GPU machine in the user's own cloud account
 *   start      power a stopped machine back on
 *   stop       power it off (optionally snapshotting its disk first)
 *   remove     destroy it at the cloud, then forget it
 *   sync       ask the cloud for the machine's real state and IP
 *   connection how to connect: IP, Sunshine login, setup progress
 *
 * THE PATTERN
 * -----------
 * Every action that talks to a cloud:
 *   1. checks the machine belongs to the user and isn't already busy,
 *   2. creates an OPERATION (services/OperationLog.ts) and returns its id
 *      straight away — the browser then shows its live commentary,
 *   3. does the slow cloud work in the background, narrating each step,
 *   4. records the result (or a plain-English error card) on the operation
 *      and updates the machine row.
 *
 * SAFETY FIRST: THE ROW EXISTS BEFORE THE MACHINE DOES
 * ----------------------------------------------------
 * launch() inserts the machine row (status 'creating') BEFORE asking the
 * cloud to create anything. If the backend crashes halfway, the row is still
 * there, so a machine can never end up running (and billing) without
 * appearing in the app.
 *
 * Credentials come from CredentialService (encrypted per user). The
 * provider objects narrate into the operation via setReporter.
 * ============================================================================
 */

import { getSpotInfo } from './SpotPriceService';
import crypto from 'crypto';
import https from 'https';
import net from 'net';
import { BROWSER_PORTS } from '../providers/shared/streaming';
import { query } from '../config/database';
import { CATALOGS, isProviderName } from '../providers/registry';
import { FriendlyCloudError } from '../providers/errors';
import { decryptCredentials, encryptCredentials, providerFor } from './CredentialService';
import { Operation, hasRunningOperation } from './OperationLog';
import { SnapshotService } from './SnapshotService';
import { cleanNickname, defaultNickname, uniqueNickname } from './Nickname';
import { live as liveTelemetry } from './TelemetryService';
import { validateAddons } from '../providers/shared/addons';
import { asStreamHost } from '../providers/shared/streamHost';

const VALID_QUALITIES = ['budget', 'good', 'high', 'ultra'];

/** A machine is "busy" in these states — don't start another action. */
const BUSY_STATES = ['creating', 'starting', 'stopping', 'deleting', 'shelving', 'restoring'];

export interface LaunchRequest {
  provider: string;
  region: string;
  shapeId: string;          // catalog shape id, e.g. 'n1-standard-4+t4'
  gameTitle?: string;
  quality?: string;
  spot?: boolean;
  diskSizeGb?: number;
  /** Shut down after this many idle minutes (no streaming); 0 = never. Default 15. */
  autoStopMinutes?: number;
  /** Shelve automatically after this many days stopped; null/0 = off. */
  autoShelveDays?: number | null;
  /** EXPERIMENTAL: GRID driver for screens up to 4096x2160 (AWS, Azure, Google vWS). */
  bigScreen?: boolean;
  /** Editable name; default CLOUD-CITY-GPU-TIER[-S][-BS]. Announced by Sunshine. */
  nickname?: string;
  /** Optional add-ons: [{ id, options? }] from the catalog in providers/shared/addons.ts. */
  addons?: unknown;
  /** Streaming host: "sunshine" (default) or "rubylight" (preview, Google Cloud only). */
  streamHost?: unknown;
  /** true = build both Sunshine and Rubylight into the machine, with a switch (Google Cloud only). */
  bothHosts?: unknown;
}

/** Auto-shelve choices the UI offers (days stopped). */
export const AUTO_SHELVE_CHOICES = [1, 3, 7, 14, 30];
function validAutoShelve(v: unknown): number | null {
  if (v === undefined || v === null || v === '' || Number(v) === 0) return null;
  const n = Math.round(Number(v));
  if (!AUTO_SHELVE_CHOICES.includes(n)) {
    throw new MachineRequestError(400, `Auto-shelve must be one of ${AUTO_SHELVE_CHOICES.join(', ')} days, or off.`, 'A week (7 days) suits most people.');
  }
  return n;
}

/** A plain-English "you can't do that" (turned into HTTP 400/404/409 by the route). */
export class MachineRequestError extends Error {
  constructor(public readonly status: number, message: string, public readonly tip?: string) {
    super(message);
  }
}

/** The machine row, checked for ownership. Throws 404 if not theirs. */
/** Largest disk the app offers (games rarely need more). */
const MAX_DISK_GB = 2000;
/** Last disk report per machine (see MachineService.getDisk). */
const DISK_CACHE = new Map<string, { at: number; usage: { usedGb: number; totalGb: number; percent: number; at: string | null } | null }>();

async function loadOwnedMachine(machineId: string, userId: string): Promise<any> {
  const result = await query('SELECT * FROM machines WHERE id = $1 AND user_id = $2', [machineId, userId]);
  if (result.rows.length === 0) {
    throw new MachineRequestError(404, 'Machine not found.', 'It may have been deleted. Refresh the page.');
  }
  return result.rows[0];
}

/** Refuse to start a second action while one is still running on this machine. */
async function assertNotBusy(machine: any): Promise<void> {
  if (await hasRunningOperation(machine.id)) {
    throw new MachineRequestError(409, 'This machine is busy with another action.',
      'Wait for it to finish — its progress is shown in the Activity panel.');
  }
}

/** A machine that never got created at the cloud (launch failed early). */
function neverCreated(machine: any): boolean {
  return String(machine.instance_id).startsWith('pending:');
}

/**
 * Saved + live setup stages as one history: saved first (minus a "failed"
 * that a retry has moved past), then the live ones not already listed.
 */
function mergeStages<T extends { percent: number; key: string; message: string; detail?: string }>(saved: T[], live: T[]): T[] {
  if (!saved.length) return live;
  const id = (x: T) => `${x.percent}|${x.key}|${x.message}`;
  const base = saved.filter((x, i) => !(x.key === 'failed' && i === saved.length - 1));
  const seen = new Set(base.map(id));
  // A fresh console repeats early stages ("booted"): only append what's new.
  const fresh = live.filter((x) => !seen.has(id(x)));
  const lastLive = live[live.length - 1];
  let merged: T[];
  if (!fresh.length) {
    // Same console read again (nothing new): keep it as it was, incl. a failure,
    // but with the live sub-status of the current stage.
    merged = saved.length >= live.length ? [...saved] : [...live];
    const i = merged.length - 1;
    if (lastLive && merged[i] && merged[i].key === lastLive.key && merged[i].message === lastLive.message) merged[i] = { ...merged[i], detail: lastLive.detail };
  } else {
    merged = [...base, ...fresh];
  }
  // After a restart the setup runs stages the history already has: wherever it
  // is now is the console's newest stage, even one seen on an earlier boot.
  const last = merged[merged.length - 1];
  if (lastLive && last && id(last) !== id(lastLive)) merged = [...merged, lastLive];
  return merged.slice(-60);
}

/**
 * The nickname after a change of region / pricing: a default name follows
 * the change (GOOGLE-SINGAPORE-…-S loses its -S when switched to on-demand);
 * a name the user chose is kept as is.
 */
async function nicknameAfter(userId: string, machine: any, next: { region?: string; spot?: boolean; instanceType?: string; bigScreen?: boolean }): Promise<string> {
  const now = { provider: machine.provider, region: machine.region, instanceType: machine.instance_type, spot: !!machine.spot, bigScreen: machine.display_driver === 'grid' };
  const wasDefault = !machine.nickname || String(machine.nickname).replace(/-\d+$/, '') === defaultNickname(now);
  if (!wasDefault) return machine.nickname;
  return uniqueNickname(userId, defaultNickname({ ...now, region: next.region ?? now.region, spot: next.spot ?? now.spot, instanceType: next.instanceType ?? now.instanceType, bigScreen: next.bigScreen ?? now.bigScreen }), machine.id);
}

/** A cloud error's own message, trimmed for display (they name the problem, never secrets). */
function cloudMessage(error: unknown): string {
  const e = error as any;
  const msg = String(e?.details || e?.message || e || '').replace(/\s+/g, ' ').trim();
  return msg ? (msg.length > 200 ? msg.slice(0, 197) + '…' : msg) : 'Couldn\'t read the machine\'s console.';
}

async function setStatus(machineId: string, status: string, extra: Record<string, unknown> = {}): Promise<void> {
  const sets = ['status = $2'];
  const values: unknown[] = [machineId, status];
  for (const [column, value] of Object.entries(extra)) {
    values.push(value);
    sets.push(`${column} = $${values.length}`);
  }
  await query(`UPDATE machines SET ${sets.join(', ')} WHERE id = $1`, values);
}

export class MachineService {
  // ==========================================================================
  // Launch
  // ==========================================================================

  /**
   * Validate a launch request against the provider's catalog, record the
   * machine, and start creating it in the background.
   * @returns the new machine id and the operation id to watch
   */
  static async launch(userId: string, req: LaunchRequest): Promise<{ machineId: string; operationId: string }> {
    // ---- 1. Validate everything we can BEFORE touching the cloud ----------
    if (!isProviderName(req.provider)) {
      throw new MachineRequestError(400, `Unknown cloud "${req.provider}".`, 'Choose Google Cloud, AWS, Azure or Oracle.');
    }
    const catalog = CATALOGS[req.provider];
    const shape = catalog.shapes.find((s) => s.id === req.shapeId);
    if (!shape) {
      throw new MachineRequestError(400, `"${req.shapeId}" isn't a machine type we offer on ${catalog.label}.`,
        `Choose one of: ${catalog.shapes.map((s) => s.label).join(', ') || '(none available yet)'}.`);
    }
    const streamHost = asStreamHost(req.streamHost);
    if (streamHost === 'rubylight' && req.provider !== 'gcp') {
      throw new MachineRequestError(400, 'Rubylight on a cloud machine is only available on Google Cloud so far.', 'Use Sunshine, or launch on Google Cloud.');
    }
    const bothHosts = req.bothHosts === true;
    if (bothHosts && req.provider !== 'gcp') {
      throw new MachineRequestError(400, 'A machine with both Sunshine and Rubylight is only available on Google Cloud so far.', 'Use Sunshine, or launch on Google Cloud.');
    }
    let addons;
    try { addons = validateAddons(req.addons); } catch (e: any) { throw new MachineRequestError(400, e.message, 'Pick add-ons from the list.'); }
    const region = catalog.regions.find((r) => r.id === req.region);
    if (!region) {
      throw new MachineRequestError(400, `"${req.region}" isn't a region we launch in on ${catalog.label}.`,
        `Choose one of: ${catalog.regions.map((r) => `${r.name} (${r.id})`).join(', ')}.`);
    }
    if (!region.gpus.includes(shape.gpuModel)) {
      throw new MachineRequestError(400, `${shape.gpuModel} GPUs aren't offered in ${region.name}.`,
        `In ${region.name} you can use: ${region.gpus.join(', ')}.`);
    }
    const quality = (req.quality || 'high').toLowerCase();
    if (!VALID_QUALITIES.includes(quality)) {
      throw new MachineRequestError(400, `Unknown streaming quality "${req.quality}".`, `Use one of: ${VALID_QUALITIES.join(', ')}.`);
    }
    const spot = !!req.spot && catalog.supportsSpot;
    const bigScreen = !!req.bigScreen;
    if (bigScreen && !catalog.bigScreen.available) {
      throw new MachineRequestError(400, `Big screen isn't available on ${catalog.label}.`, catalog.bigScreen.note);
    }
    if (bigScreen && catalog.bigScreen.notOnGpus?.includes(shape.gpuModel)) {
      throw new MachineRequestError(400, `Big screen isn't available on ${shape.gpuModel} machines.`, catalog.bigScreen.note);
    }
    const autoStopMinutes = req.autoStopMinutes === undefined ? 15 : Math.round(Number(req.autoStopMinutes));
    if (!Number.isFinite(autoStopMinutes) || autoStopMinutes < 0 || autoStopMinutes > 1440) {
      throw new MachineRequestError(400, 'Auto-stop must be between 0 (off) and 1440 minutes.', 'The default, 15 minutes, suits most people.');
    }
    const autoShelveDays = validAutoShelve(req.autoShelveDays);
    const diskSizeGb = Math.round(Number(req.diskSizeGb) || catalog.defaultDiskGb);
    if (diskSizeGb < catalog.minDiskGb || diskSizeGb > 2000) {
      throw new MachineRequestError(400, `Disk size must be between ${catalog.minDiskGb} and 2000 GB.`,
        'Most games need 50–150 GB; the OS and drivers use about 20 GB.');
    }
    // Fail fast (and clearly) if the user hasn't added keys for this cloud.
    // Loading also proves they can be decrypted.
    await providerFor(userId, req.provider);

    // ---- 2. Record the machine first (see "SAFETY FIRST" above) ------------
    // Spot: use the live price where the cloud publishes one (AWS/Azure), so
    // the Costs page reflects what's actually charged; otherwise the estimate.
    const spotOffer = spot ? await getSpotInfo(req.provider, region.id, shape.id).catch(() => null) : null;
    const costPerHour = (spotOffer?.spotPerHour || catalog.estimateHourly(shape.id, region.id, spot)) + (bigScreen ? catalog.bigScreen.extraPerHour : 0);
    // The streaming server's admin login for this machine: random, and stored
    // encrypted. base64url only uses letters, digits, '-' and '_'.
    const sunshine = { username: 'gamer', password: crypto.randomBytes(12).toString('base64url') };
    const machineId = crypto.randomUUID();
    // The machine's name (in the app and in Moonlight): the user's, or CLOUD-CITY-GPU-TIER[-S][-BS].
    let nickname: string;
    if (req.nickname !== undefined && req.nickname !== null && String(req.nickname).trim() !== '') {
      const clean = cleanNickname(req.nickname);
      if (!clean) throw new MachineRequestError(400, 'That nickname has characters we can\'t use.', 'Letters, digits, spaces, dots, dashes and underscores; up to 40 characters, starting with a letter or digit.');
      nickname = await uniqueNickname(userId, clean);
    } else {
      nickname = await uniqueNickname(userId, defaultNickname({ provider: req.provider, region: region.id, instanceType: shape.id, spot, bigScreen }));
    }
    await query(
      `INSERT INTO machines (id, user_id, provider, region, instance_type, instance_id, status, cost_per_hour,
                             streaming_quality, game_title, spot, disk_size_gb, connection_secret, auto_stop_minutes, auto_shelve_days, display_driver, nickname, addons, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'creating', $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, NOW())`,
      [machineId, userId, req.provider, region.id, shape.id, `pending:${machineId}`, costPerHour, quality,
       req.gameTitle || null, spot, diskSizeGb, encryptCredentials(userId, `sunshine:${machineId}`, sunshine), autoStopMinutes, autoShelveDays, bigScreen ? 'grid' : 'standard', nickname, JSON.stringify(addons)]
    );
    // Only a non-default host is written, so launches keep working on a database that hasn't had migration 035 yet.
    if (streamHost !== 'sunshine') await query('UPDATE machines SET stream_host = $2 WHERE id = $1', [machineId, streamHost]);
    if (bothHosts) await query('UPDATE machines SET stream_hosts_both = TRUE WHERE id = $1', [machineId]);

    // ---- 3. Create it in the background, narrating every step --------------
    const op = await Operation.start({
      userId, provider: req.provider, action: 'launch', machineId,
      title: `Launch ${nickname} (${shape.label} on ${catalog.label} in ${region.name}${spot ? `, ${catalog.spotLabel}` : ''}${bigScreen ? ', big screen' : ''})`,
    });
    op.runInBackground(async () => {
      try {
        await op.info(autoStopMinutes
          ? `Auto-stop is on: the machine shuts itself down after ${autoStopMinutes} minutes without streaming, so a forgotten machine stops billing.`
          : 'Auto-stop is OFF: remember to stop the machine yourself when you finish playing.');
        if (spotOffer) {
          await op.info(`${catalog.spotLabel}: about ${spotOffer.discountPct}% off on-demand (${spotOffer.source === 'live' ? 'live price' : spotOffer.source === 'fixed' ? 'fixed discount' : 'estimate'})` +
            `${spotOffer.interruption ? `; reclaimed ${spotOffer.interruption.label} of the time in this region` : ''}. If reclaimed: ${spotOffer.onReclaim}`);
        }
        await op.info(`Estimated cost while running: about USD ${costPerHour.toFixed(2)}/hour` +
          ` (+ about USD ${(diskSizeGb * catalog.diskPerGbMonth).toFixed(2)}/month for the ${diskSizeGb} GB disk, even when stopped).`);
        if (bigScreen) {
          await op.info(`Big screen (EXPERIMENTAL): installs NVIDIA's GRID driver so screens up to 4096×2160 work (standard: 2560×1600). ${catalog.bigScreen.note}`);
        }
        await op.info('Loading your encrypted cloud credentials…');
        const provider = await providerFor(userId, req.provider, op.reporter);
        if ((provider as any).projectId) op.projectId = (provider as any).projectId;

        const result = await provider.launchInstance(
          { region: region.id, instanceType: shape.id },
          {
            imageId: '', keyName: '', securityGroupId: '', // legacy fields, unused by current providers
            spotInstance: spot,
            diskSizeGb,
            sunshineUsername: sunshine.username,
            sunshinePassword: sunshine.password,
            autoStopMinutes,
            displayDriver: bigScreen ? 'grid' : 'standard',
            nickname,
            addons,
            streamHost,
            bothHosts,
          }
        );

        await setStatus(machineId, 'running', {
          instance_id: result.instanceId,
          ip_address: result.ipAddress || null,
          cost_per_hour: costPerHour || result.costPerHour, // ours includes the live spot price
          last_started: new Date(),
          last_error: null,
          last_synced_at: new Date(),
        });
        await op.success(`Machine is running${result.ipAddress ? ` at ${result.ipAddress}` : ''}.`);
        if (provider.selfConfiguring) {
          await op.info('It is now installing the GPU driver, desktop and Sunshine by itself (about 10–20 minutes, including one reboot). Watch "Setup progress" on the machine.');
        }
        return { machineId, instanceId: result.instanceId, ipAddress: result.ipAddress };
      } catch (error) {
        // Record the failure on the machine too, so the card can show it.
        const friendly = await op.fail(error).catch(() => null);
        await setStatus(machineId, 'failed', { last_error: friendly ? JSON.stringify(friendly) : null }).catch(() => {});
        throw new AlreadyRecorded();
      }
    }, 'Launch finished.');

    return { machineId, operationId: op.id };
  }

  // ==========================================================================
  // Start / stop / delete / sync
  // ==========================================================================

  static async start(userId: string, machineId: string): Promise<{ operationId: string }> {
    const machine = await loadOwnedMachine(machineId, userId);
    await assertNotBusy(machine);
    if (neverCreated(machine)) throw new MachineRequestError(409, 'This machine was never created at the cloud.', 'Delete it and launch a new one.');

    const op = await Operation.start({ userId, provider: machine.provider, action: 'start', machineId, title: `Start ${machine.instance_type} in ${machine.region}` });
    await setStatus(machineId, 'starting');
    op.runInBackground(async () => {
      try {
        const provider = await providerFor(userId, machine.provider, op.reporter);
        if ((provider as any).projectId) op.projectId = (provider as any).projectId;
        await provider.startInstance(machine.instance_id);
        const status = await provider.getInstanceStatus(machine.instance_id);
        await setStatus(machineId, status.status === 'terminated' ? 'failed' : status.status, {
          ip_address: status.ipAddress || null, last_started: new Date(), last_error: null, last_synced_at: new Date(), stopped_at: null,
        });
        if (status.ipAddress && status.ipAddress !== machine.ip_address) {
          await op.warn(`The machine's public IP changed to ${status.ipAddress}. If Moonlight can't find it, add this new IP there.`);
        }
        await op.info(`Billing resumed: about USD ${Number(machine.cost_per_hour || 0).toFixed(2)}/hour while it runs.`);
        return { ipAddress: status.ipAddress };
      } catch (error) {
        await MachineService.resyncQuietly(userId, machine);
        throw error;
      }
    }, 'Machine started.');
    return { operationId: op.id };
  }

  /**
   * RESCUE: get an unfinished setup going again. The setup is a boot service
   * that skips steps already done, so: a stopped machine (e.g. a reclaimed
   * spot machine) is started; a running one whose setup went quiet is
   * restarted. Either way it carries on from where it got to.
   */
  static async resumeSetup(userId: string, machineId: string): Promise<{ operationId: string }> {
    const machine = await loadOwnedMachine(machineId, userId);
    await assertNotBusy(machine);
    if (neverCreated(machine)) throw new MachineRequestError(409, 'This machine was never created at the cloud.', 'Delete it and launch a new one.');

    // A retry moves past a failure: drop the trailing "failed" so the bar
    // shows the last good step while the machine comes back.
    const saved: Array<{ key: string }> = Array.isArray(machine.setup_progress) ? machine.setup_progress : [];
    if (saved.length && saved[saved.length - 1].key === 'failed') {
      await query('UPDATE machines SET setup_progress = $2 WHERE id = $1', [machineId, JSON.stringify(saved.slice(0, -1))]);
    }

    const op = await Operation.start({ userId, provider: machine.provider, action: 'resume-setup', machineId, title: `Resume setup on ${machine.instance_type} in ${machine.region}` });
    await setStatus(machineId, 'starting');
    op.runInBackground(async () => {
      try {
        const provider = await providerFor(userId, machine.provider, op.reporter);
        if ((provider as any).projectId) op.projectId = (provider as any).projectId;
        const before = await provider.getInstanceStatus(machine.instance_id);
        if (before.status === 'terminated') throw new Error('The machine no longer exists at the cloud. Delete it here and launch a new one.');
        if (before.status === 'running') {
          await op.info('The machine is running but its setup went quiet — restarting it. Finished steps are skipped.');
          await provider.rebootInstance(machine.instance_id);
        } else {
          if (before.status === 'stopping') await op.info('Waiting for the machine to finish stopping…');
          await op.info('Starting the machine. Its setup carries on from where it stopped — finished steps are skipped.');
          await provider.startInstance(machine.instance_id);
        }
        const status = await provider.getInstanceStatus(machine.instance_id);
        await setStatus(machineId, status.status === 'terminated' ? 'failed' : status.status, {
          ip_address: status.ipAddress || null, last_started: new Date(), last_error: null, last_synced_at: new Date(), stopped_at: null,
        });
        if (status.ipAddress && status.ipAddress !== machine.ip_address) {
          await op.warn(`The machine's public IP changed to ${status.ipAddress}.`);
        }
        await op.info('Progress should reappear within 1–2 minutes of boot.');
        return { ipAddress: status.ipAddress };
      } catch (error) {
        await MachineService.resyncQuietly(userId, machine);
        throw error;
      }
    }, 'Setup resumed.');
    return { operationId: op.id };
  }

  /**
   * SWITCH PRICING: spot <-> on-demand (e.g. set up at full price so Google
   * can't reclaim it mid-install, then play on spot).
   * - Shelved (any cloud): recorded now, applied when it's restored.
   * - Google, stopped or running: switched in place (a running machine is
   *   stopped, switched and started again — setup/games carry on).
   * - AWS / Azure / Oracle with a machine: not possible in place; shelve first.
   * startAfter: start a stopped machine once switched (e.g. "on-demand & resume setup").
   */
  static async setPricing(userId: string, machineId: string, spot: boolean, startAfter = false): Promise<{ operationId: string | null; spot: boolean }> {
    const machine = await loadOwnedMachine(machineId, userId);
    await assertNotBusy(machine);
    const catalog = CATALOGS[machine.provider as keyof typeof CATALOGS];
    const cost = (catalog.estimateHourly(machine.instance_type, machine.region, spot)
      + (machine.display_driver === 'grid' ? catalog.bigScreen.extraPerHour : 0)) || Number(machine.cost_per_hour) || 0;
    if (!!machine.spot === spot) return { operationId: null, spot };

    if (machine.status === 'shelved' || neverCreated(machine)) {
      await query('UPDATE machines SET spot = $2, cost_per_hour = $3, nickname = $4 WHERE id = $1', [machineId, spot, cost, await nicknameAfter(userId, machine, { spot })]);
      return { operationId: null, spot };
    }
    const provider0 = await providerFor(userId, machine.provider);
    if (!provider0.canSwitchSpotInPlace) {
      throw new MachineRequestError(409, `${catalog.label} can't switch an existing machine between spot and on-demand.`,
        'Shelve it (your games are kept in a snapshot), switch the pricing, then Restore — it comes back with the new pricing.');
    }
    if (!['stopped', 'running'].includes(machine.status)) {
      throw new MachineRequestError(409, 'The machine must be stopped or running to switch its pricing.', 'Wait for the current change to finish, or press Sync.');
    }

    const wasRunning = machine.status === 'running';
    const op = await Operation.start({ userId, provider: machine.provider, action: 'set-pricing', machineId,
      title: `Switch ${machine.instance_type} in ${machine.region} to ${spot ? 'spot' : 'on-demand'}` });
    await setStatus(machineId, wasRunning ? 'stopping' : 'stopped');
    op.runInBackground(async () => {
      try {
        const provider = await providerFor(userId, machine.provider, op.reporter);
        if ((provider as any).projectId) op.projectId = (provider as any).projectId;
        if (wasRunning) {
          await op.info('The cloud only switches a stopped machine: stopping it first (setup and games carry on afterwards)…');
          await provider.stopInstance(machine.instance_id);
          await setStatus(machineId, 'stopped', { stopped_at: new Date() });
        }
        await provider.setSpot(machine.instance_id, spot);
        const renamed = await nicknameAfter(userId, machine, { spot });
        await query('UPDATE machines SET spot = $2, cost_per_hour = $3, nickname = $4 WHERE id = $1', [machineId, spot, cost, renamed]);
        if (renamed !== machine.nickname) await provider.setNickname(machine.instance_id, renamed).catch(() => false);
        await op.info(`Now about USD ${cost.toFixed(2)}/hour while running${spot ? ' (spot: can be reclaimed; the disk is kept)' : ' (on-demand: never reclaimed)'}.`);
        if (!spot) await op.info('On-demand uses your normal GPU quota (not the spot/preemptible one): if Start fails with a quota error, request it on the Regions page.');
        if (wasRunning || startAfter) {
          await op.info(wasRunning ? 'Starting it again…' : 'Starting it — its setup carries on from where it got to…');
          await setStatus(machineId, 'starting');
          await provider.startInstance(machine.instance_id);
          const status = await provider.getInstanceStatus(machine.instance_id);
          await setStatus(machineId, status.status === 'terminated' ? 'failed' : status.status, {
            ip_address: status.ipAddress || null, last_started: new Date(), last_synced_at: new Date(), stopped_at: null,
          });
        }
        return { spot, costPerHour: cost };
      } catch (error) {
        await MachineService.resyncQuietly(userId, machine);
        throw error;
      }
    }, `Switched to ${spot ? 'spot' : 'on-demand'}.`);
    return { operationId: op.id, spot };
  }

  /**
   * CHANGE SIZE in place (e.g. a gaming L4 machine → a DEV one): same disk,
   * games and settings; only where the cloud can swap sizes directly
   * (Google, within a GPU family). A running machine is stopped first.
   * Elsewhere: shelve, then restore as the new size.
   */
  static async resize(userId: string, machineId: string, shapeId: unknown, startAfter = false): Promise<{ operationId: string | null }> {
    const machine = await loadOwnedMachine(machineId, userId);
    await assertNotBusy(machine);
    const catalog = CATALOGS[machine.provider as keyof typeof CATALOGS];
    const shape = catalog.shapes.find((s) => s.id === shapeId);
    if (!shape) throw new MachineRequestError(400, `"${String(shapeId).slice(0, 40)}" isn't a ${catalog.label} size we launch.`);
    if (shape.id === machine.instance_type) return { operationId: null };
    const from = catalog.shapes.find((s) => s.id === machine.instance_type);
    if (neverCreated(machine) || !['stopped', 'running'].includes(machine.status)) {
      throw new MachineRequestError(409, 'Only a stopped or running machine can change size.', machine.status === 'shelved' ? 'Choose the new size when you Restore it.' : 'Wait for the current change to finish, or press Sync.');
    }
    const provider0 = await providerFor(userId, machine.provider);
    if (!provider0.canResizeInPlace(machine.instance_type, shape.id)) {
      throw new MachineRequestError(409, `${catalog.label} can’t change this machine to ${shape.label} in place${from ? ` (it’s ${from.gpuModel}; that size is ${shape.gpuModel === from.gpuModel ? 'a different machine family' : shape.gpuModel})` : ''}.`,
        'Shelve it (games and settings are kept in a snapshot), then Restore it as the new size.');
    }
    const cost = (catalog.estimateHourly(shape.id, machine.region, !!machine.spot) + (machine.display_driver === 'grid' ? catalog.bigScreen.extraPerHour : 0)) || Number(machine.cost_per_hour) || 0;
    const wasRunning = machine.status === 'running';
    const op = await Operation.start({ userId, provider: machine.provider, action: 'resize', machineId, title: `Change ${machine.instance_type} to ${shape.label}` });
    await setStatus(machineId, wasRunning ? 'stopping' : 'stopped');
    op.runInBackground(async () => {
      try {
        const provider = await providerFor(userId, machine.provider, op.reporter);
        if ((provider as any).projectId) op.projectId = (provider as any).projectId;
        if (wasRunning) {
          await op.info('The cloud only changes the size of a stopped machine: stopping it first…');
          await provider.stopInstance(machine.instance_id);
          await setStatus(machineId, 'stopped', { stopped_at: new Date() });
        }
        await provider.setMachineSize(machine.instance_id, shape.id);
        const renamed = await nicknameAfter(userId, machine, { instanceType: shape.id });
        await query('UPDATE machines SET instance_type = $2, cost_per_hour = $3, nickname = $4 WHERE id = $1', [machineId, shape.id, cost, renamed]);
        if (renamed !== machine.nickname) await provider.setNickname(machine.instance_id, renamed).catch(() => false);
        await op.info(`Now ${shape.label}: about USD ${cost.toFixed(2)}/hour while running. Disk, games and settings are unchanged.`);
        if (shape.defaultDiskGb && (Number(machine.disk_size_gb) || 0) < shape.defaultDiskGb) {
          await op.info(`Tip: this size suggests a ${shape.defaultDiskGb} GB disk — use “Enlarge” under the disk bar (the disk is ${machine.disk_size_gb || '?'} GB).`);
        }
        if (wasRunning || startAfter) {
          await op.info('Starting it…');
          await setStatus(machineId, 'starting');
          await provider.startInstance(machine.instance_id);
          const status = await provider.getInstanceStatus(machine.instance_id);
          await setStatus(machineId, status.status === 'terminated' ? 'failed' : status.status, {
            ip_address: status.ipAddress || null, last_started: new Date(), last_synced_at: new Date(), stopped_at: null,
          });
        }
        return { instanceType: shape.id, costPerHour: cost };
      } catch (error) {
        await MachineService.resyncQuietly(userId, machine);
        throw error;
      }
    }, `Changed to ${shape.label}.`);
    return { operationId: op.id };
  }

  /**
   * BIG SCREEN on/off (NVIDIA GRID driver: screens up to 4096x2160), like
   * the spot switch:
   * - Shelved (any cloud with big screen): recorded now, applied at Restore.
   * - Google, stopped or running: in place - stopped if running, GPU swapped
   *   for its vWS version (or back), script rewritten; the next start
   *   installs the matching driver (5-10 min, one extra reboot).
   * - AWS / Azure with a machine: shelve, switch, restore.
   */
  static async setBigScreen(userId: string, machineId: string, on: boolean, startAfter = false): Promise<{ operationId: string | null; bigScreen: boolean }> {
    const machine = await loadOwnedMachine(machineId, userId);
    await assertNotBusy(machine);
    const catalog = CATALOGS[machine.provider as keyof typeof CATALOGS];
    const shape = catalog.shapes.find((s) => s.id === machine.instance_type);
    if ((machine.display_driver === 'grid') === on) return { operationId: null, bigScreen: on };
    if (on && (!catalog.bigScreen?.available || (shape && catalog.bigScreen.notOnGpus?.includes(shape.gpuModel)))) {
      throw new MachineRequestError(409, `Big screen isn’t available ${catalog.bigScreen?.available ? `on the ${shape?.gpuModel} GPU` : `on ${catalog.label}`}.`, catalog.bigScreen?.note);
    }
    const driver = on ? 'grid' : 'standard';
    const cost = (catalog.estimateHourly(machine.instance_type, machine.region, !!machine.spot) + (on ? catalog.bigScreen.extraPerHour : 0)) || Number(machine.cost_per_hour) || 0;
    if (machine.status === 'shelved' || neverCreated(machine)) {
      await query('UPDATE machines SET display_driver = $2, cost_per_hour = $3, nickname = $4 WHERE id = $1', [machineId, driver, cost, await nicknameAfter(userId, machine, { bigScreen: on })]);
      return { operationId: null, bigScreen: on };
    }
    const provider0 = await providerFor(userId, machine.provider);
    if (!provider0.canSwitchBigScreenInPlace) {
      throw new MachineRequestError(409, `${catalog.label} can’t switch an existing machine ${on ? 'to' : 'off'} big screen.`,
        'Shelve it (games and settings are kept in a snapshot), switch, then Restore — it comes back with the new screen setting.');
    }
    if (!['stopped', 'running'].includes(machine.status)) {
      throw new MachineRequestError(409, 'The machine must be stopped or running to switch big screen.', 'Wait for the current change to finish, or press Sync.');
    }
    if (on) {
      const problem = await provider0.bigScreenQuotaProblem(machine.region, machine.instance_type, !!machine.spot);
      if (problem) throw new MachineRequestError(409, problem, 'Request it on the Regions page (Google usually answers within a day), then switch.');
    }
    let login: { username?: string; password?: string } = {};
    try { login = decryptCredentials(userId, `sunshine:${machineId}`, machine.connection_secret); } catch { /* read from the machine's metadata instead */ }
    const wasRunning = machine.status === 'running';
    const op = await Operation.start({ userId, provider: machine.provider, action: 'big-screen', machineId,
      title: `${on ? 'Switch on' : 'Switch off'} big screen for ${machine.nickname || machine.instance_type}` });
    await setStatus(machineId, wasRunning ? 'stopping' : 'stopped');
    op.runInBackground(async () => {
      try {
        const provider = await providerFor(userId, machine.provider, op.reporter);
        if ((provider as any).projectId) op.projectId = (provider as any).projectId;
        if (wasRunning) {
          await op.info('The cloud only switches a stopped machine: stopping it first (games and settings are kept)…');
          await provider.stopInstance(machine.instance_id);
          await setStatus(machineId, 'stopped', { stopped_at: new Date() });
        }
        await provider.setBigScreen(machine.instance_id, machine.instance_type, on);
        const renamed = await nicknameAfter(userId, machine, { bigScreen: on });
        await provider.refreshSetupScript(machine.instance_id, {
          sunshineUsername: login.username, sunshinePassword: login.password,
          autoStopMinutes: machine.auto_stop_minutes ?? 15, displayDriver: driver, nickname: renamed, addons: machine.addons, streamHost: asStreamHost(machine.stream_host), bothHosts: !!machine.stream_hosts_both,
        });
        await query('UPDATE machines SET display_driver = $2, cost_per_hour = $3, nickname = $4 WHERE id = $1', [machineId, driver, cost, renamed]);
        if (renamed !== machine.nickname) await provider.setNickname(machine.instance_id, renamed).catch(() => false);
        await op.info(`Big screen ${on ? 'on' : 'off'}: about USD ${cost.toFixed(2)}/hour while running. The next start installs the ${on ? 'GRID' : 'standard'} NVIDIA driver (5–10 minutes, one extra restart) — then Moonlight can ask for ${on ? 'up to 4096×2160' : 'up to 2560×1600'}.`);
        if (wasRunning || startAfter) {
          await op.info('Starting it — the driver installs now…');
          await setStatus(machineId, 'starting');
          await provider.startInstance(machine.instance_id);
          const status = await provider.getInstanceStatus(machine.instance_id);
          await setStatus(machineId, status.status === 'terminated' ? 'failed' : status.status, {
            ip_address: status.ipAddress || null, last_started: new Date(), last_synced_at: new Date(), stopped_at: null,
          });
        }
        return { bigScreen: on, costPerHour: cost };
      } catch (error) {
        await MachineService.resyncQuietly(userId, machine);
        throw error;
      }
    }, `Big screen ${on ? 'on' : 'off'}.`);
    return { operationId: op.id, bigScreen: on };
  }

  /** Live telemetry (Monitor tab): samples for the last `minutes`, the latest one, alerts. */
  static async getTelemetry(userId: string, machineId: string, minutes = 30) {
    const machine = await loadOwnedMachine(machineId, userId);
    return liveTelemetry(userId, machine, minutes);
  }

  /**
   * DISK USAGE: what the machine last reported (every 5 minutes, on its
   * serial console — see "4b. Disk" in shared/setupScript.ts), plus the
   * disk size the app knows. Cached 5 minutes per machine (reading the
   * console is a cloud API call; Oracle's takes ~10 s).
   */
  static async getDisk(userId: string, machineId: string, refresh = false): Promise<{
    sizeGb: number; usage: { usedGb: number; totalGb: number; percent: number; at: string | null } | null;
    note?: string; canResize: boolean; resizeWhileRunning: boolean; maxGb: number;
  }> {
    const machine = await loadOwnedMachine(machineId, userId);
    const sizeGb = Number(machine.disk_size_gb) || 0;
    const base = { sizeGb, canResize: !!machine.instance_id && !['shelved', 'terminated', 'failed'].includes(machine.status), resizeWhileRunning: false, maxGb: MAX_DISK_GB };
    if (!machine.instance_id || neverCreated(machine)) return { ...base, usage: null, note: 'No disk yet.' };
    const provider = await providerFor(userId, machine.provider).catch(() => null);
    const hit = DISK_CACHE.get(machineId);
    let usage = hit && !refresh && Date.now() - hit.at < 5 * 60_000 ? hit.usage : undefined;
    if (usage === undefined && machine.status === 'running' && provider) {
      usage = await provider.getDiskUsage(machine.instance_id).catch(() => null);
      DISK_CACHE.set(machineId, { at: Date.now(), usage });
    }
    usage = usage ?? hit?.usage ?? null; // a stopped machine shows its last report
    if (!usage) {
      // The telemetry agent reports the disk every 15 s too (stored 7 days).
      const row = (await query(`SELECT data FROM machine_telemetry WHERE machine_id = $1 ORDER BY t DESC LIMIT 1`, [machineId]).catch(() => ({ rows: [] as any[] }))).rows[0];
      const d = row?.data?.d;
      if (Array.isArray(d) && d[1]) usage = { usedGb: d[0], totalGb: d[1], percent: Math.round((d[0] / d[1]) * 100), at: new Date(row.data.t * 1000).toISOString() };
    }
    return {
      ...base, usage, resizeWhileRunning: provider?.diskResizeWhileRunning ?? false,
      ...(usage ? {} : { note: machine.status !== 'running'
        ? 'Start the machine to see how full its disk is.'
        : 'No report yet: machines report every 5 minutes once set up (machines launched before this feature don’t report — the size can still be enlarged).' }),
    };
  }

  /**
   * ENLARGE THE DISK (never shrink): the cloud grows the disk in place —
   * Google, AWS and Oracle while it runs, Azure only when stopped — and the
   * machine grows its filesystem into the new space by itself within ~5
   * minutes (machines launched before this feature: at their next restart).
   * Games and settings are untouched.
   */
  static async resizeDisk(userId: string, machineId: string, rawGb: unknown): Promise<{ operationId: string; sizeGb: number }> {
    const machine = await loadOwnedMachine(machineId, userId);
    await assertNotBusy(machine);
    const current = Number(machine.disk_size_gb) || 0;
    const sizeGb = Math.round(Number(rawGb));
    if (!Number.isFinite(sizeGb) || sizeGb <= current) {
      throw new MachineRequestError(400, `Pick a size bigger than the current ${current} GB.`, 'Disks can only grow; shrinking isn’t possible on any cloud.');
    }
    if (sizeGb > MAX_DISK_GB) throw new MachineRequestError(400, `Up to ${MAX_DISK_GB} GB.`, 'Bigger than that is rarely needed for games — ask if you do.');
    if (!machine.instance_id || neverCreated(machine) || ['shelved', 'terminated', 'failed'].includes(machine.status)) {
      throw new MachineRequestError(409, 'This machine has no disk to enlarge right now.', machine.status === 'shelved' ? 'Restore it first.' : 'Launch or repair it first.');
    }
    const provider0 = await providerFor(userId, machine.provider);
    if (!provider0.diskResizeWhileRunning && machine.status !== 'stopped') {
      throw new MachineRequestError(409, 'Azure enlarges a disk only while the machine is stopped.', 'Stop the machine, enlarge the disk, then start it again.');
    }
    if (!['stopped', 'running'].includes(machine.status)) {
      throw new MachineRequestError(409, 'The machine must be running or stopped to enlarge its disk.', 'Wait for the current change to finish, or press Sync.');
    }
    const catalog = CATALOGS[machine.provider as keyof typeof CATALOGS];
    const op = await Operation.start({ userId, provider: machine.provider, action: 'resize-disk', machineId,
      title: `Enlarge the disk of ${machine.nickname || machine.instance_type} from ${current} to ${sizeGb} GB` });
    op.runInBackground(async () => {
      const provider = await providerFor(userId, machine.provider, op.reporter);
      if ((provider as any).projectId) op.projectId = (provider as any).projectId;
      await provider.resizeDisk(machine.instance_id, sizeGb);
      await query('UPDATE machines SET disk_size_gb = $2 WHERE id = $1', [machineId, sizeGb]);
      DISK_CACHE.delete(machineId);
      await op.info(`Disk is now ${sizeGb} GB (about USD ${(sizeGb * catalog.diskPerGbMonth).toFixed(2)}/month, also while stopped).`);
      await op.info(machine.status === 'running'
        ? 'The machine grows its filesystem into the new space within about 5 minutes — no restart needed. (A machine launched before this feature does it at its next restart.)'
        : 'The new space is used from the next start.');
      return { sizeGb };
    }, `Disk enlarged to ${sizeGb} GB.`);
    return { operationId: op.id, sizeGb };
  }

  /**
   * UPDATE THE ON-MACHINE SCRIPT of an existing machine (Google), so it gets
   * features added since it was launched — e.g. disk usage reporting and
   * growing into an enlarged disk. Applies at the next start; restart=true
   * restarts a running machine now (a stopped one is just left updated).
   */
  static async refreshScript(userId: string, machineId: string, restart = false): Promise<{ operationId: string }> {
    const machine = await loadOwnedMachine(machineId, userId);
    await assertNotBusy(machine);
    if (!machine.instance_id || neverCreated(machine) || !['running', 'stopped'].includes(machine.status)) {
      throw new MachineRequestError(409, 'The machine must be running or stopped.', 'Wait for the current change to finish, or press Sync.');
    }
    if (machine.provider !== 'gcp') {
      throw new MachineRequestError(409, 'Only Google machines can update their script in place.', 'On AWS, Azure and Oracle the script only runs when the machine is first created: Shelve, then Restore, to get the newest one.');
    }
    let login: { username?: string; password?: string } = {};
    try { login = decryptCredentials(userId, `sunshine:${machineId}`, machine.connection_secret); } catch { /* read from the machine's metadata instead */ }
    const op = await Operation.start({ userId, provider: machine.provider, action: 'update-script', machineId,
      title: `Update the on-machine script of ${machine.nickname || machine.instance_type}${restart && machine.status === 'running' ? ' and restart it' : ''}` });
    op.runInBackground(async () => {
      const provider = await providerFor(userId, machine.provider, op.reporter);
      if ((provider as any).projectId) op.projectId = (provider as any).projectId;
      await provider.refreshSetupScript(machine.instance_id, {
        sunshineUsername: login.username, sunshinePassword: login.password,
        autoStopMinutes: machine.auto_stop_minutes ?? 15, displayDriver: machine.display_driver === 'grid' ? 'grid' : 'standard', nickname: machine.nickname || undefined, addons: machine.addons, streamHost: asStreamHost(machine.stream_host), bothHosts: !!machine.stream_hosts_both,
      });
      DISK_CACHE.delete(machineId);
      if (restart && machine.status === 'running') {
        await op.info('Restarting so the new script runs now (about 1–3 minutes; it skips finished setup steps, games are untouched)…');
        await provider.rebootInstance(machine.instance_id);
        await op.info('Restarted. Disk usage shows up within a few minutes.');
      } else {
        await op.info(machine.status === 'running'
          ? 'Updated: it takes effect at the next restart or start.'
          : 'Updated: it takes effect when you next start the machine.');
      }
      return { updated: true };
    }, 'On-machine script updated.');
    return { operationId: op.id };
  }

  /**
   * RENAME. The app uses it at once; the machine (Sunshine, so Moonlight's
   * list) picks it up at its next start, from the cloud tag / metadata
   * "cg-nickname" it reads at boot. Empty = back to the default name.
   */
  static async rename(userId: string, machineId: string, raw: unknown): Promise<{ nickname: string; appliedOnMachine: boolean; note: string }> {
    const machine = await loadOwnedMachine(machineId, userId);
    const wantDefault = raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '');
    let nickname: string;
    if (wantDefault) {
      nickname = defaultNickname({ provider: machine.provider, region: machine.region, instanceType: machine.instance_type, spot: !!machine.spot, bigScreen: machine.display_driver === 'grid' });
    } else {
      const clean = cleanNickname(raw);
      if (!clean) throw new MachineRequestError(400, 'That nickname has characters we can\'t use.', 'Letters, digits, spaces, dots, dashes and underscores; up to 40 characters, starting with a letter or digit.');
      nickname = clean;
    }
    nickname = await uniqueNickname(userId, nickname, machineId);
    await query('UPDATE machines SET nickname = $2 WHERE id = $1', [machineId, nickname]);
    let appliedOnMachine = false;
    if (!neverCreated(machine) && machine.status !== 'shelved') {
      try {
        const provider = await providerFor(userId, machine.provider);
        appliedOnMachine = await provider.setNickname(machine.instance_id, nickname);
      } catch (error) {
        console.warn(`[Rename] couldn't tag ${machine.instance_id}: ${cloudMessage(error)}`);
      }
    }
    const note = machine.status === 'shelved' ? 'Moonlight will show it after Restore.'
      : appliedOnMachine ? (machine.status === 'running' ? 'Moonlight will show the new name after the machine’s next start (stop and start it, or wait for auto-stop).' : 'Moonlight will show it from the next start.')
      : 'Saved in the app. The machine keeps its old name in Moonlight until it is relaunched (it couldn’t be tagged).';
    return { nickname, appliedOnMachine, note };
  }

  static async stop(userId: string, machineId: string, snapshotFirst = false): Promise<{ operationId: string }> {
    const machine = await loadOwnedMachine(machineId, userId);
    await assertNotBusy(machine);
    if (neverCreated(machine)) throw new MachineRequestError(409, 'This machine was never created at the cloud.', 'Delete it instead.');

    const op = await Operation.start({ userId, provider: machine.provider, action: 'stop', machineId, title: `Stop ${machine.instance_type} in ${machine.region}` });
    await setStatus(machineId, 'stopping');
    op.runInBackground(async () => {
      try {
        const provider = await providerFor(userId, machine.provider, op.reporter);
        if ((provider as any).projectId) op.projectId = (provider as any).projectId;
        if (snapshotFirst) {
          await op.info('Taking a snapshot of the disk first (a backup you can restore later)…');
          try {
            await SnapshotService.createSnapshot({ machineId, userId, paths: ['/'], description: `Snapshot before stop (${machine.region})` });
            await op.success('Snapshot saved.');
          } catch (error) {
            // Stopping matters more than the backup: a running machine costs money.
            await op.warn('The snapshot failed, but the machine will still be stopped.', (error as Error).message);
          }
        }
        await provider.stopInstance(machine.instance_id);
        await setStatus(machineId, 'stopped', { last_error: null, last_synced_at: new Date(), stopped_at: new Date() });
        const catalog = CATALOGS[machine.provider as keyof typeof CATALOGS];
        const diskMonthly = (Number(machine.disk_size_gb) || catalog.defaultDiskGb) * catalog.diskPerGbMonth;
        await op.info(`Compute billing has stopped. The ${machine.disk_size_gb || catalog.defaultDiskGb} GB disk is kept so your games are still there next time — about USD ${diskMonthly.toFixed(2)}/month while it exists. ` +
          'Not playing for a while? "Shelve" it: snapshot + delete the disk, typically cutting that by 70–90%.');
        return { stopped: true };
      } catch (error) {
        await MachineService.resyncQuietly(userId, machine);
        throw error;
      }
    }, 'Machine stopped.');
    return { operationId: op.id };
  }

  static async remove(userId: string, machineId: string): Promise<{ operationId: string | null }> {
    const machine = await loadOwnedMachine(machineId, userId);
    await assertNotBusy(machine);

    // Never created at the cloud → nothing to destroy, just forget it.
    if (neverCreated(machine)) {
      await query('DELETE FROM machines WHERE id = $1', [machineId]);
      return { operationId: null };
    }

    // Shelved → the machine only exists as its snapshot: delete that.
    if (machine.status === 'shelved') {
      const op = await Operation.start({ userId, provider: machine.provider, action: 'delete', machineId, title: `Delete shelved ${machine.instance_type} (${machine.region})` });
      await setStatus(machineId, 'deleting');
      op.runInBackground(async () => {
        try {
          if (machine.snapshot_id) {
            await query('UPDATE machines SET snapshot_id = NULL, status = $2 WHERE id = $1', [machineId, 'deleting']);
            await SnapshotService.deleteSnapshot(machine.snapshot_id, userId);
          }
          await query('DELETE FROM machines WHERE id = $1', [machineId]);
          await op.info('The snapshot is deleted and the machine is gone for good. Nothing more will be billed for it.');
          return { deleted: true };
        } catch (error) {
          await query('UPDATE machines SET snapshot_id = $2, status = $3 WHERE id = $1', [machineId, machine.snapshot_id, 'shelved']).catch(() => {});
          throw error;
        }
      }, 'Shelved machine deleted.');
      return { operationId: op.id };
    }

    const op = await Operation.start({ userId, provider: machine.provider, action: 'delete', machineId, title: `Delete ${machine.instance_type} in ${machine.region}` });
    await setStatus(machineId, 'deleting');
    op.runInBackground(async () => {
      try {
        const provider = await providerFor(userId, machine.provider, op.reporter);
        if ((provider as any).projectId) op.projectId = (provider as any).projectId;
        await provider.terminateInstance(machine.instance_id);
        // Keep the operation history but drop the machine; snapshots rows keep
        // existing (their machine_id becomes NULL) because they still cost money
        // at the cloud until deleted there.
        await query('DELETE FROM machines WHERE id = $1', [machineId]);
        await op.info('The machine and its disk are gone. Nothing more will be billed for them.');
        return { deleted: true };
      } catch (error) {
        await MachineService.resyncQuietly(userId, machine);
        throw error;
      }
    }, 'Machine deleted.');
    return { operationId: op.id };
  }

  // ==========================================================================
  // Shelve / restore — cut the standing cost of a machine you aren't using
  // ==========================================================================
  //
  //   Stopped  = no compute bill, but the whole DISK is billed every month
  //              (e.g. 150 GB on Google ≈ $16/month), empty space included.
  //   Shelved  = a SNAPSHOT of the disk is kept and the machine + disk are
  //              deleted. Snapshots are billed only on the data actually
  //              stored, at a lower per-GB price — typically 70–90% less.
  //              Coming back takes a few minutes longer than Start (the
  //              disk is rebuilt from the snapshot), with games, settings,
  //              logins and Moonlight pairing intact.
  //
  // Safety: the disk is only deleted once the cloud reports the snapshot as
  // complete. If that doesn't happen, nothing is deleted.

  /** Snapshot the disk, then delete the machine and its disk. */
  static async shelve(userId: string, machineId: string, reason: 'user' | 'auto' = 'user'): Promise<{ operationId: string }> {
    const machine = await loadOwnedMachine(machineId, userId);
    await assertNotBusy(machine);
    if (neverCreated(machine) || !['running', 'stopped'].includes(machine.status)) {
      throw new MachineRequestError(409, `A ${machine.status} machine can't be shelved.`, 'Only running or stopped machines can be shelved. Use Sync if its status looks wrong.');
    }
    const catalog = CATALOGS[machine.provider as keyof typeof CATALOGS];
    const diskGb = Number(machine.disk_size_gb) || catalog.defaultDiskGb;

    const op = await Operation.start({
      userId, provider: machine.provider, action: 'shelve', machineId,
      title: `${reason === 'auto' ? 'Auto-shelve' : 'Shelve'} ${machine.instance_type} in ${machine.region}`,
    });
    await setStatus(machineId, 'shelving');
    op.runInBackground(async () => {
      let deleted = false;
      try {
        const provider = await providerFor(userId, machine.provider, op.reporter);
        if ((provider as any).projectId) op.projectId = (provider as any).projectId;
        if (reason === 'auto') await op.info(`It has been stopped for ${machine.auto_shelve_days}+ days, so it is being shelved automatically (you chose this).`);
        await op.info(`Today its ${diskGb} GB disk costs about USD ${(diskGb * catalog.diskPerGbMonth).toFixed(2)}/month even while stopped. Shelving keeps a snapshot instead.`);

        // 1. Stopped disks give clean snapshots.
        if (machine.status === 'running') {
          await op.info('Stopping the machine first, so the snapshot is clean…');
          await provider.stopInstance(machine.instance_id);
        }

        // 2. Snapshot, and wait until the cloud says it's complete.
        await op.info('Taking the snapshot (games, settings and logins included)…');
        const meta = await SnapshotService.createSnapshot({ machineId, userId, paths: ['/'], description: `Shelved ${machine.instance_type} (${machine.region})` });
        const cloudSnapId = meta.snapshots[machine.provider].id;
        const started = Date.now();
        let info = await provider.getSnapshot(cloudSnapId);
        while (info.state !== 'completed') {
          if (info.state === 'failed') {
            // A failed snapshot is useless: remove it (best effort) so it isn't billed or mistaken for a backup.
            await query('UPDATE machines SET snapshot_id = NULL WHERE id = $1 AND snapshot_id = $2', [machineId, meta.id]);
            await SnapshotService.deleteSnapshot(meta.id, userId).catch(() => undefined);
            throw new FriendlyCloudError({ code: 'SNAPSHOT_FAILED', title: 'The snapshot failed at the cloud', explanation: 'Nothing was deleted: the machine is stopped with its disk intact.', fixes: ['Try Shelve again later, or just leave it stopped.'] });
          }
          if (Date.now() - started > 90 * 60_000) {
            throw new FriendlyCloudError({ code: 'SNAPSHOT_SLOW', title: 'The snapshot is taking unusually long', explanation: 'To be safe nothing was deleted: the machine is stopped with its disk intact. The snapshot will finish on its own.', fixes: ['Try Shelve again in an hour — the finished snapshot makes the next attempt quick.', 'Or delete the extra snapshot on the Costs page if you decide to keep the machine as it is.'] });
          }
          await op.info(`Snapshot still being written by the cloud (${Math.round((Date.now() - started) / 60000)} min)…`);
          await new Promise((r) => setTimeout(r, 20_000));
          info = await provider.getSnapshot(cloudSnapId);
        }
        const storedGb = info.storedGb ?? null;
        await query('UPDATE snapshots SET stored_gb = $1 WHERE id = $2', [storedGb, meta.id]);
        await op.success(`Snapshot complete${storedGb ? ` — ${storedGb} GB of data actually stored` : ''}.`);

        // 3. Now (and only now) delete the machine and its disk.
        await op.info('Deleting the machine and its disk (the snapshot is kept)…');
        await provider.terminateInstance(machine.instance_id);
        deleted = true;
        await setStatus(machineId, 'shelved', {
          instance_id: `shelved:${machineId}`, ip_address: null, shelved_at: new Date(), stopped_at: null,
          last_error: null, last_synced_at: new Date(),
        });
        const billedGb = storedGb ?? diskGb;
        const shelfMonthly = billedGb * catalog.snapshotPerGbMonth;
        await op.info(`Shelved. Standing cost now about USD ${shelfMonthly.toFixed(2)}/month${storedGb ? '' : ' at most (billed on the data stored, usually less)'}, ` +
          `down from USD ${(diskGb * catalog.diskPerGbMonth).toFixed(2)}. Press Restore to play again — it takes a few minutes longer than Start.`);
        return { shelved: true, storedGb };
      } catch (error) {
        if (!deleted) await MachineService.resyncQuietly(userId, machine);
        throw error;
      }
    }, 'Machine shelved.');
    return { operationId: op.id };
  }

  /**
   * Bring a shelved machine back from its snapshot: same Sunshine login (so
   * Moonlight stays paired), same auto-stop. Optionally in another region
   * (clouds with restoreAnyRegion) or another size with the same GPU family.
   */
  static async restore(userId: string, machineId: string, opts: { region?: string; keepSnapshot?: boolean; shapeId?: string } = {}): Promise<{ operationId: string }> {
    const machine = await loadOwnedMachine(machineId, userId);
    await assertNotBusy(machine);
    if (machine.status !== 'shelved') throw new MachineRequestError(409, 'Only shelved machines can be restored.', 'Use Start for a stopped machine.');
    const catalog = CATALOGS[machine.provider as keyof typeof CATALOGS];
    const regionId = opts.region || machine.region;
    const region = catalog.regions.find((r) => r.id === regionId);
    if (!region) throw new MachineRequestError(400, `"${regionId}" isn't a ${catalog.label} region we launch in.`);
    if (regionId !== machine.region && !catalog.restoreAnyRegion) {
      throw new MachineRequestError(400, `${catalog.label} can only restore a snapshot in the region it was taken (${machine.region}).`, 'Restore it there, or launch a fresh machine in the new region.');
    }
    // Restore as another size (e.g. a DEV machine): the snapshot is just the disk.
    const shape = catalog.shapes.find((sh) => sh.id === (opts.shapeId || machine.instance_type));
    if (!shape) throw new MachineRequestError(opts.shapeId ? 400 : 409, opts.shapeId ? `"${opts.shapeId.slice(0, 40)}" isn't a ${catalog.label} size we launch.` : `This machine's size (${machine.instance_type}) is no longer offered.`);
    if (!region.gpus.includes(shape.gpuModel)) {
      throw new MachineRequestError(400, `${shape.gpuModel} GPUs aren't offered in ${region.name}.`, `In ${region.name} you can use: ${region.gpus.join(', ')}.`);
    }
    const snap = machine.snapshot_id ? (await query('SELECT * FROM snapshots WHERE id = $1 AND user_id = $2', [machine.snapshot_id, userId])).rows[0] : null;
    const cloudSnapId = snap?.snapshot_data?.[machine.provider]?.id || snap?.snapshot_provider_id;
    if (!cloudSnapId) throw new MachineRequestError(409, 'This machine\'s snapshot record is missing.', 'Check the Costs page for its snapshot, or launch a fresh machine.');
    let login: { username?: string; password?: string } = {};
    try { login = decryptCredentials(userId, `sunshine:${machineId}`, machine.connection_secret); } catch { /* a fresh login is generated */ }

    const op = await Operation.start({ userId, provider: machine.provider, action: 'restore', machineId, title: `Restore ${shape.label} in ${region.name}` });
    await setStatus(machineId, 'restoring');
    op.runInBackground(async () => {
      try {
        const provider = await providerFor(userId, machine.provider, op.reporter);
        if ((provider as any).projectId) op.projectId = (provider as any).projectId;
        if (regionId !== machine.region) await op.info(`Restoring in ${region.name} instead of ${machine.region} — your games come with it.`);
        if (shape.id !== machine.instance_type) await op.info(`Restoring as ${shape.label} instead of ${machine.instance_type} — same disk, games and settings.`);
        const restoredName = await nicknameAfter(userId, machine, { region: regionId, instanceType: shape.id });
        await query('UPDATE machines SET nickname = $2 WHERE id = $1', [machineId, restoredName]);
        const result = await provider.restoreFromSnapshot(cloudSnapId, { region: regionId, instanceType: shape.id }, {
          sunshineUsername: login.username, sunshinePassword: login.password,
          autoStopMinutes: machine.auto_stop_minutes ?? 15, spot: !!machine.spot,
          // A bigger size may suggest a bigger disk (DEV: 300 GB); a disk made from a snapshot can grow, never shrink.
          diskSizeGb: Math.max(Number(machine.disk_size_gb) || 0, shape.defaultDiskGb || 0) || undefined,
          displayDriver: machine.display_driver === 'grid' ? 'grid' : 'standard',
          nickname: restoredName,
          addons: machine.addons,
          streamHost: asStreamHost(machine.stream_host),
          bothHosts: !!machine.stream_hosts_both,
        });
        const costPerHour = (catalog.estimateHourly(shape.id, regionId, !!machine.spot) + (machine.display_driver === 'grid' ? catalog.bigScreen.extraPerHour : 0)) || Number(machine.cost_per_hour) || 0;
        await setStatus(machineId, 'running', {
          instance_id: result.instanceId, ip_address: result.ipAddress || null, region: regionId, cost_per_hour: costPerHour,
          instance_type: shape.id, ...(shape.defaultDiskGb && shape.defaultDiskGb > (Number(machine.disk_size_gb) || 0) ? { disk_size_gb: shape.defaultDiskGb } : {}),
          shelved_at: null, stopped_at: null, last_started: new Date(), last_error: null, last_synced_at: new Date(),
        });
        await op.success(`Machine is back${result.ipAddress ? ` at ${result.ipAddress}` : ''}. It runs its quick start-up check (a few minutes) before streaming.`);
        if (result.ipAddress && result.ipAddress !== machine.ip_address) await op.info('Its IP address is new; Moonlight may need the new address (the pairing itself is kept).');
        if (!opts.keepSnapshot) {
          try {
            await SnapshotService.deleteSnapshot(snap.id, userId);
            await op.info('The snapshot was deleted — the machine\'s own disk now holds everything, so it would only have been a second bill.');
          } catch (error) {
            await op.warn('Couldn\'t delete the old snapshot; remove it on the Costs page to stop paying for it.', (error as Error).message);
          }
        } else {
          await op.info('The snapshot is kept as a backup (it keeps a small monthly charge — delete it on the Costs page when you no longer need it).');
        }
        await op.info(`Billing: about USD ${costPerHour.toFixed(2)}/hour while running, plus the disk while it exists.`);
        return { instanceId: result.instanceId, ipAddress: result.ipAddress };
      } catch (error) {
        await setStatus(machineId, 'shelved', { last_error: null }).catch(() => {});
        throw error;
      }
    }, 'Machine restored.');
    return { operationId: op.id };
  }

  /** Turn auto-shelve on (N days stopped) or off (null). */
  static async setAutoShelve(userId: string, machineId: string, days: unknown): Promise<{ autoShelveDays: number | null }> {
    await loadOwnedMachine(machineId, userId);
    const value = validAutoShelve(days);
    await query('UPDATE machines SET auto_shelve_days = $1 WHERE id = $2', [value, machineId]);
    return { autoShelveDays: value };
  }

  /** Ask the cloud for the real state (e.g. after a change in the cloud console). */
  static async sync(userId: string, machineId: string): Promise<{ operationId: string }> {
    const machine = await loadOwnedMachine(machineId, userId);
    if (neverCreated(machine)) throw new MachineRequestError(409, 'This machine was never created at the cloud.', 'Delete it and launch a new one.');
    const op = await Operation.start({ userId, provider: machine.provider, action: 'sync', machineId, title: `Check the real state of ${machine.instance_type}` });
    op.runInBackground(async () => {
      const provider = await providerFor(userId, machine.provider, op.reporter);
      if ((provider as any).projectId) op.projectId = (provider as any).projectId;
      await op.info('Asking the cloud for the machine\'s current state…');
      const status = await provider.getInstanceStatus(machine.instance_id);
      await setStatus(machineId, status.status === 'terminated' ? 'missing' : status.status, {
        ip_address: status.ipAddress || machine.ip_address || null, last_synced_at: new Date(),
      });
      if (status.status === 'terminated') {
        await op.warn('The cloud says this machine no longer exists (deleted outside the app?). Delete it here to clean up.');
      } else {
        await op.success(`The cloud says: ${status.status}${status.ipAddress ? `, IP ${status.ipAddress}` : ''}.`);
      }
      return status;
    }, 'State refreshed.');
    return { operationId: op.id };
  }

  /** Update our record quietly after a failure, so the UI doesn't show a stale state. */
  private static async resyncQuietly(userId: string, machine: any): Promise<void> {
    try {
      const provider = await providerFor(userId, machine.provider);
      const status = await provider.getInstanceStatus(machine.instance_id);
      await setStatus(machine.id, status.status === 'terminated' ? 'missing' : status.status, {
        ip_address: status.ipAddress || machine.ip_address || null, last_synced_at: new Date(),
      });
    } catch {
      await setStatus(machine.id, 'unknown').catch(() => {});
    }
  }

  // ==========================================================================
  // Connecting
  // ==========================================================================

  /**
   * Everything needed to connect: IP, the Sunshine admin login, and the
   * progress of the on-machine setup (read from the serial console).
   */
  static async connection(userId: string, machineId: string) {
    const machine = await loadOwnedMachine(machineId, userId);
    let login: { username?: string; password?: string } = {};
    if (machine.connection_secret) {
      try {
        login = decryptCredentials(userId, `sunshine:${machineId}`, machine.connection_secret);
      } catch { /* shown as unavailable */ }
    }

    // Live progress from the serial console, with the last stages we saw as
    // a fallback: a failed or empty read (machine stopped, spot machine
    // reclaimed, API hiccup, console restarted) shows "last seen N%" rather
    // than dropping to 0%, and says why when the cloud knows.
    type Stage = { percent: number; key: string; message: string; detail?: string };
    const saved: Stage[] = Array.isArray(machine.setup_progress) ? machine.setup_progress : [];
    const savedAt: Date | null = machine.setup_progress_at ? new Date(machine.setup_progress_at) : null;
    let stages: Stage[] = [];
    let progressError: string | undefined;
    let live = false;
    let status: string = machine.status;
    let stopReason: string | null = null;
    let stoppedUnexpectedly = false; // we thought it was running; the cloud says otherwise
    if (!neverCreated(machine) && ['running', 'starting'].includes(machine.status)) {
      let provider: Awaited<ReturnType<typeof providerFor>> | null = null;
      try {
        provider = await providerFor(userId, machine.provider);
        stages = await provider.getSetupProgress(machine.instance_id);
        live = stages.length > 0;
      } catch (error) {
        progressError = error instanceof FriendlyCloudError ? error.friendly.title : cloudMessage(error);
        console.warn(`[Setup progress] ${machine.provider} ${machine.instance_id}: ${cloudMessage(error)}`);
        // Is it even running? If the cloud stopped it, record that and ask why.
        if (provider) {
          try {
            const now = await provider.getInstanceStatus(machine.instance_id);
            if (now.status !== 'running' && now.status !== 'starting') {
              status = now.status === 'terminated' ? 'missing' : now.status;
              stoppedUnexpectedly = status === 'stopped';
              await setStatus(machine.id, status, { last_synced_at: new Date(), ...(status === 'stopped' ? { stopped_at: new Date() } : {}) });
              stopReason = await provider.getStopReason(machine.instance_id).catch(() => null);
            }
          } catch { /* keep what we have */ }
        }
      }
    }
    if (live) {
      // After a restart (resume, spot reclaim) the console starts empty and
      // the setup prints "booted" again before skipping finished steps: merge
      // into the saved history instead of replacing it, so nothing regresses.
      const merged = mergeStages(saved, stages);
      const prev = saved[saved.length - 1];
      const last = merged[merged.length - 1];
      if (!prev || last.key !== prev.key || last.percent !== prev.percent || last.detail !== prev.detail || merged.length !== saved.length) {
        await query('UPDATE machines SET setup_progress = $2, setup_progress_at = NOW() WHERE id = $1', [machine.id, JSON.stringify(merged)]).catch(() => {});
      }
      stages = merged;
    } else if (saved.length) {
      stages = saved; // last known
    }
    const latest = stages[stages.length - 1];
    // The bar never goes backwards while the setup is still under way.
    const furthest = Math.max(0, ...stages.filter((x) => x.key !== 'failed').map((x) => x.percent));
    // Stopped with the setup unfinished: ask the cloud why (spot reclaim?).
    if (!stopReason && status === 'stopped' && latest && latest.key !== 'ready' && latest.key !== 'failed' && !neverCreated(machine)) {
      stopReason = await providerFor(userId, machine.provider)
        .then((p) => p.getStopReason(machine.instance_id))
        .catch((e) => { console.warn(`[Stop reason] ${machine.instance_id}: ${cloudMessage(e)}`); return null; });
    }
    const current = latest && latest.key !== 'failed' && latest.key !== 'ready' ? { ...latest, percent: Math.max(latest.percent, furthest) } : latest;
    const inProgress = !!current && current.key !== 'ready' && current.key !== 'failed';
    // Same stage for 30+ minutes while "running": the setup has most likely stalled.
    const stuck = live && inProgress && status === 'running' && !!savedAt
      && saved[saved.length - 1]?.key === current.key && Date.now() - savedAt.getTime() > 30 * 60_000;

    // Browser access (machines set up since it was added): is each port answering?
    const ip = machine.ip_address as string | null;
    // "Ready" from the console just now is good. A saved "ready" may be from before a restart, while the
    // machine is still booting: then it only counts once Sunshine answers.
    const setupDone = current?.key === 'ready';
    const starting = setupDone && !live && status === 'running' && !(ip && await portOpen(ip, SUNSHINE_ADMIN_PORT, 5_000));
    const probeable = !!ip && machine.status === 'running' && setupDone && !starting;
    const [desktopUp, playUp] = probeable
      ? await Promise.all([portOpen(ip!, BROWSER_PORTS.kasmvnc), portOpen(ip!, BROWSER_PORTS.moonlightWeb)])
      : [false, false];

    return {
      machineId,
      provider: machine.provider,
      status,
      ipAddress: machine.ip_address,
      sunshineUrl: machine.ip_address ? `https://${machine.ip_address}:47990` : null,
      browser: {
        checked: probeable,
        // "Use the desktop": KasmVNC, scaled to the browser window.
        desktop: { url: ip ? `https://${ip}:${BROWSER_PORTS.kasmvnc}/?resize=scale` : null, available: desktopUp },
        // "Play in browser" (experimental): Moonlight Web.
        play: { url: ip ? `https://${ip}:${BROWSER_PORTS.moonlightWeb}/` : null, available: playUp },
      },
      username: login.username,
      password: login.password,
      setup: {
        stages,
        current: current || null,
        ready: setupDone && !starting,
        // Setup was finished earlier, but the machine is only just booting: Sunshine isn't answering yet.
        starting,
        failed: current?.key === 'failed',
        error: progressError,
        // Not read live just now: these are the last stages we saw, at this time.
        stale: !live && stages.length > 0,
        lastSeenAt: live ? new Date().toISOString() : savedAt?.toISOString() || null,
        // Setup unfinished and the machine isn't running (or went quiet): offer "Resume setup".
        // (Also when there's no saved progress yet but a "running" machine turned out to be stopped.)
        interrupted: (inProgress && (status === 'stopped' || stuck || (!live && !!progressError))) || (!current && stoppedUnexpectedly),
        stuck,
        stopReason,
      },
    };
  }

  /**
   * ONE-CLICK MOONLIGHT PAIRING (the approach CloudyPad uses, minus SSH).
   *
   * Pairing proves to Sunshine that a Moonlight device is yours: Moonlight
   * shows a 4-digit PIN and waits; someone must type the same PIN into
   * Sunshine. Here the backend picks the PIN, the user runs
   *     moonlight pair <ip> --pin <PIN>
   * on their device, and the backend enters the PIN into Sunshine for them
   * (POST https://<ip>:47990/api/pin with the machine's admin login). Sunshine
   * only accepts a PIN while a device is waiting to pair, so we retry every
   * 3 seconds for up to 3 minutes.
   *
   * Sunshine uses a self-signed HTTPS certificate, so certificate checking is
   * turned off for THIS request only; the admin password still protects it.
   */
  /**
   * Switch a machine built with both hosts: tell the machine (its "stream-host" instance metadata item, which a watcher on it
   * follows within about 15 seconds, or at its next start when it is off) and remember it, so pairing follows the right flow.
   */
  static async switchStreamHost(userId: string, machineId: string, hostIn: unknown): Promise<{ streamHost: 'sunshine' | 'rubylight'; applies: 'soon' | 'at the next start' }> {
    if (hostIn !== 'sunshine' && hostIn !== 'rubylight') throw new MachineRequestError(400, 'The streaming host is "sunshine" or "rubylight".');
    const host: 'sunshine' | 'rubylight' = hostIn;
    const machine = await loadOwnedMachine(machineId, userId);
    if (machine.provider !== 'gcp' || !machine.stream_hosts_both) {
      throw new MachineRequestError(409, 'This machine was built with one streaming host, so it has nothing to switch to.', 'Launch a Google Cloud machine with both hosts to switch between them.');
    }
    if (!machine.instance_id || !['running', 'stopped'].includes(machine.status)) {
      throw new MachineRequestError(409, 'The machine must be running or stopped to switch its streaming host.', 'Wait for it to finish starting or stopping.');
    }
    if (asStreamHost(machine.stream_host) === host) return { streamHost: host, applies: machine.status === 'running' ? 'soon' : 'at the next start' };
    const provider = await providerFor(userId, machine.provider);
    await provider.setStreamHost(machine.instance_id, host);
    await query('UPDATE machines SET stream_host = $2 WHERE id = $1', [machineId, host]);
    return { streamHost: host, applies: machine.status === 'running' ? 'soon' : 'at the next start' };
  }

  static async pair(userId: string, machineId: string, suppliedPin?: string): Promise<{ operationId: string; pin: string; host: string }> {
    const machine = await loadOwnedMachine(machineId, userId);
    if (machine.status !== 'running' || !machine.ip_address) {
      throw new MachineRequestError(409, 'The machine must be running (with an IP address) to pair Moonlight.', 'Start it first, and wait for "Ready to stream" in Setup progress.');
    }
    let login: { username?: string; password?: string } = {};
    try {
      login = decryptCredentials(userId, `sunshine:${machineId}`, machine.connection_secret);
    } catch {
      throw new MachineRequestError(409, 'The Sunshine login for this machine is unavailable.', 'Pair manually through the Sunshine admin page instead.');
    }
    const host = machine.ip_address as string;
    // Too soon? Sunshine is the last thing the setup starts; before that Moonlight can only fail.
    if (!(await portOpen(host, SUNSHINE_ADMIN_PORT, 5_000))) {
      const saved: Array<{ percent: number; key: string; message: string }> = Array.isArray(machine.setup_progress) ? machine.setup_progress : [];
      const last = saved[saved.length - 1];
      throw last && last.key !== 'ready'
        ? new MachineRequestError(409, `The machine is still setting up (${last.percent}%: ${last.message}).`, 'Pair once Setup progress says "Ready to stream".')
        : new MachineRequestError(409, 'Sunshine isn\'t answering on this machine yet.', 'If it was just started, give it a few minutes and try again.');
    }
    // Rubylight pairs classic Moonlight only from its own network, so a cloud machine can only be paired from Nightjar.
    if (asStreamHost(machine.stream_host) === 'rubylight' && !suppliedPin) {
      throw new MachineRequestError(409, 'This machine runs Rubylight, which pairs with Nightjar (not Moonlight) over the internet.',
        'Switch your app to Nightjar, start pairing there (Add PC, then Pair), and type the PIN it shows.');
    }
    // Moonlight's command line takes a PIN GGGH picks. Nightjar shows its own PIN in the app: the person passes that one in.
    const pin = suppliedPin || String(crypto.randomInt(1000, 10000)); // 4 digits, 1000–9999

    const op = await Operation.start({ userId, provider: machine.provider, action: 'pair', machineId, title: `Pair Moonlight with ${host}` });
    op.runInBackground(async () => {
      await op.info(suppliedPin
        ? `Start pairing with ${host} in your app (Nightjar: Add PC, then Pair). The PIN you gave is ${pin}.`
        : `Run this on the device you play on:  moonlight pair ${host} --pin ${pin}`);
      await op.info('Waiting for the app to start pairing… (the backend will enter the PIN into the streaming host for you)');
      const deadline = Date.now() + 3 * 60 * 1000;
      let attempts = 0;
      let lastProblem = '';
      while (Date.now() < deadline) {
        attempts++;
        const result = await sendSunshinePin(host, login.username || '', login.password || '', pin);
        if (result.ok) {
          await op.success('Sunshine accepted the PIN — Moonlight is paired with this machine. You can now stream.');
          return { paired: true, attempts };
        }
        if (result.problem !== lastProblem) {
          lastProblem = result.problem;
          if (result.status === 401) {
            throw new FriendlyCloudError({
              code: 'SUNSHINE_LOGIN_REJECTED',
              title: 'Sunshine rejected the saved admin login',
              explanation: 'The username/password stored for this machine no longer match Sunshine\'s (it may have been changed on the machine).',
              fixes: ['Pair manually: open the Sunshine admin page, sign in, go to PIN and enter the PIN Moonlight shows.'],
            });
          }
          if (result.status === 307) {
            throw new FriendlyCloudError({
              code: 'SUNSHINE_NO_LOGIN',
              title: 'Sunshine on this machine has no login set',
              explanation: 'Its setup did not finish properly (machines set up between 29 October and 27 December 2026 have this fault), so it cannot be paired.',
              fixes: ['Update the machine\'s script and restart it (U in the terminal app, or "Update script" on the Machines page), then pair again once it is ready.'],
            });
          }
          if (result.problem) await op.info(`Still waiting… (${result.problem})`);
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
      throw new FriendlyCloudError({
        code: 'PAIRING_TIMEOUT',
        title: 'Moonlight didn\'t start pairing within 3 minutes',
        explanation: 'Sunshine only accepts the PIN while Moonlight is waiting to pair, and no pairing request arrived.',
        fixes: [
          `Run the command exactly as shown: moonlight pair ${host} --pin ${pin}`,
          'Check Moonlight is installed (moonlight-stream.org) and that the machine\'s setup reached "Ready to stream".',
          'Some Moonlight versions need the address written as ::ffff:' + host,
          'Then press "Pair Moonlight" again for a fresh PIN.',
        ],
      });
    }, 'Pairing finished.');
    return { operationId: op.id, pin, host };
  }

  /** Change the streaming preset (saved; applied by Sunshine's own settings page). */
  static async updateQuality(userId: string, machineId: string, newQuality: string) {
    const quality = String(newQuality || '').toLowerCase();
    if (!VALID_QUALITIES.includes(quality)) {
      throw new MachineRequestError(400, `Unknown streaming quality "${newQuality}".`, `Use one of: ${VALID_QUALITIES.join(', ')}.`);
    }
    const machine = await loadOwnedMachine(machineId, userId);
    const updated = await query('UPDATE machines SET streaming_quality = $1 WHERE id = $2 RETURNING *', [quality, machineId]);
    await query(
      `INSERT INTO quality_updates (machine_id, user_id, old_quality, new_quality, reason) VALUES ($1, $2, $3, $4, $5)`,
      [machineId, userId, machine.streaming_quality || 'high', quality, 'User-initiated quality update']
    ).catch(() => { /* audit table is optional */ });
    return updated.rows[0];
  }

  /** Is this machine in a state where a new action makes sense? */
  static isBusy(status: string): boolean {
    return BUSY_STATES.includes(status);
  }
}

/**
 * Thrown inside launch's background work after the failure has ALREADY been
 * recorded (so runInBackground doesn't record it a second time).
 */
class AlreadyRecorded extends Error {
  constructor() {
    super('already recorded');
    this.name = 'AlreadyRecorded';
  }
}
export { AlreadyRecorded };

/**
 * POST the PIN to Sunshine's API. Never throws: returns ok, or a short
 * description of why not (so the pairing loop can keep retrying).
 */
/**
 * Is ip:port accepting connections? (2.5 s; answers cached 60 s per address,
 * because the connection panel refreshes often.)
 */
/** Sunshine's admin page: answering means Sunshine is up. */
const SUNSHINE_ADMIN_PORT = 47990;
const portCache = new Map<string, { at: number; open: boolean }>();
function portOpen(ip: string, port: number, maxAgeMs = 60_000): Promise<boolean> {
  const key = `${ip}:${port}`;
  const hit = portCache.get(key);
  if (hit && Date.now() - hit.at < maxAgeMs) return Promise.resolve(hit.open);
  return new Promise((resolve) => {
    const socket = net.connect({ host: ip, port, timeout: 2500 });
    const done = (open: boolean) => { socket.destroy(); portCache.set(key, { at: Date.now(), open }); resolve(open); };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

/** One HTTPS call to Sunshine's admin API (self-signed certificate; the admin login protects it). */
function sunshineApi(host: string, username: string, password: string, method: 'GET' | 'POST', path: string, body?: unknown)
  : Promise<{ statusCode?: number; json: any; error?: NodeJS.ErrnoException | Error; timedOut?: boolean }> {
  return new Promise((resolve) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = https.request(
      {
        host, port: 47990, path, method,
        rejectUnauthorized: false, // Sunshine's certificate is self-signed (see pair())
        timeout: 8000,
        headers: {
          ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
          Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
        },
      },
      (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => {
          let json: any = null;
          try { json = JSON.parse(text); } catch { /* not JSON */ }
          resolve({ statusCode: res.statusCode, json });
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve({ json: null, timedOut: true }); });
    req.on('error', (e) => resolve({ json: null, error: e }));
    req.end(data);
  });
}

/**
 * Enter a pairing PIN into Sunshine. Newer Sunshine versions list waiting
 * pairing requests (GET /api/pin) and want the request's id with the PIN;
 * older ones (like the one in CloudyPad's container today) take just the PIN.
 */
export async function sendSunshinePin(host: string, username: string, password: string, pin: string): Promise<{ ok: boolean; status?: number; problem: string }> {
  const body: Record<string, string> = { pin, name: 'Gints Global Gaming Hubjob' };
  const pending = await sunshineApi(host, username, password, 'GET', '/api/pin');
  if (pending.statusCode === 200 && Array.isArray(pending.json?.pairings)) {
    if (!pending.json.pairings.length) return { ok: false, status: 200, problem: 'no device is waiting to pair yet' };
    body.pairing_id = pending.json.pairings[pending.json.pairings.length - 1].id; // the newest request
  } else {
    // Rubylight lists the waiting devices at /api/clients/pending and wants a request's two ids with the PIN.
    const rl = await sunshineApi(host, username, password, 'GET', '/api/clients/pending');
    if (rl.statusCode === 200 && Array.isArray(rl.json?.requests)) {
      if (!rl.json.requests.length) return { ok: false, status: 200, problem: 'no device is waiting to pair yet' };
      const newest = rl.json.requests[rl.json.requests.length - 1];
      body.uniqueid = String(newest.uniqueid || '');
      body.request_id = String(newest.request_id || '');
    }
  }
  const res = await sunshineApi(host, username, password, 'POST', '/api/pin', body);
  if (res.timedOut) return { ok: false, problem: 'Sunshine didn\'t answer (is setup finished?)' };
  if (res.error) return { ok: false, problem: `can't reach Sunshine yet (${(res.error as NodeJS.ErrnoException).code || res.error.message})` };
  const status = res.json?.status;
  // Sunshine answers {"status": true} or {"status": "true"} on success.
  if (res.statusCode === 200 && (status === true || status === 'true')) return { ok: true, problem: '' };
  return { ok: false, status: res.statusCode, problem: res.statusCode === 200 ? 'no device is waiting to pair yet' : `Sunshine answered HTTP ${res.statusCode}` };
}
