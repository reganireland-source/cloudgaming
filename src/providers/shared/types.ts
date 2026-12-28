/**
 * ============================================================================
 * src/providers/shared/types.ts — WHAT EVERY CLOUD MODULE MUST PROVIDE
 * ============================================================================
 *
 * Besides the CloudProvider class (Provider.ts), each cloud has two small
 * modules the rest of the app reads generically:
 *
 *   <cloud>/catalog.ts  → a ProviderCatalog: regions, machine shapes and
 *                          price estimates. Drives the launch form.
 *   <cloud>/checks.ts   → a ProviderSetupModule: which fields the Config
 *                          page asks for, and runChecks(), which validates
 *                          what the user typed and tests it live against the
 *                          cloud, returning a checklist with tips.
 *
 * Both are registered in src/providers/registry.ts.
 * ============================================================================
 */

export type ProviderName = 'aws' | 'azure' | 'gcp' | 'oracle';

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export interface CatalogRegion {
  id: string;             // the cloud's region id, e.g. 'ap-southeast-1'
  name: string;           // friendly name, e.g. 'Singapore'
  lat: number;            // approximate location, for "nearest to you"
  lng: number;
  gpus: string[];         // GPU models offered here, e.g. ['T4', 'A10G']
  egressPerGb: number;    // approx $/GB sent to the internet
}

export interface CatalogShape {
  id: string;             // stored in machines.instance_type
  label: string;          // e.g. 'T4 · 4 vCPU · 16 GB RAM'
  gpuModel: string;       // e.g. 'T4'
  vcpus: number;
  memoryGb: number;
  bestFor: string;        // one line of advice for the launch form
  /** A DEV tier machine: many cores and lots of memory for game development and testing. */
  dev?: boolean;
  /** A gaming machine big enough to also count as DEV (e.g. Oracle's 30-vCPU A10). */
  alsoDev?: boolean;
  /** Suggested boot disk for this machine (else the cloud's defaultDiskGb). */
  defaultDiskGb?: number;
}

/** A cloud catalog's machine as the app sees it (only the shared fields). */
export function toCatalogShape(s: CatalogShape): CatalogShape {
  return {
    id: s.id, label: s.label, gpuModel: s.gpuModel, vcpus: s.vcpus, memoryGb: s.memoryGb, bestFor: s.bestFor,
    ...(s.dev ? { dev: true } : {}), ...(s.alsoDev ? { alsoDev: true } : {}), ...(s.defaultDiskGb ? { defaultDiskGb: s.defaultDiskGb } : {}),
  };
}

export interface ProviderCatalog {
  provider: ProviderName;
  label: string;              // 'Google Cloud'
  supportsSpot: boolean;      // can the launch form offer "spot" pricing?
  spotLabel: string;          // what this cloud calls it ('Spot VM', 'Preemptible'...)
  defaultRegion: string;
  defaultDiskGb: number;
  minDiskGb: number;
  regions: CatalogRegion[];
  shapes: CatalogShape[];
  /** Estimated $/hour (0 if unknown). */
  estimateHourly(shapeId: string, regionId: string, spot: boolean): number;
  /** Approx $/GB/month for the machine's disk while it exists (also when stopped). */
  diskPerGbMonth: number;
  /** Approx $/GB/month for a snapshot, billed on the data actually stored (not the disk's size). */
  snapshotPerGbMonth: number;
  /** Can a shelved machine come back in a DIFFERENT region? (GCP: snapshots are global; AWS: copied automatically.) */
  restoreAnyRegion: boolean;
  priceNote: string;          // e.g. 'Estimates from list prices; excludes tax.'
  /**
   * EXPERIMENTAL "big screen" (GRID driver, screens up to 4096x2160): can this
   * cloud do it, what extra it costs per hour (USD, estimate), and the catch.
   */
  bigScreen: { available: boolean; extraPerHour: number; note: string; notOnGpus?: string[] };  // notOnGpus: GPU models without a GRID option
}

// ---------------------------------------------------------------------------
// Credentials: form fields + live checks
// ---------------------------------------------------------------------------

export interface CredentialField {
  key: string;            // name in the submitted object, e.g. 'accessKeyId'
  label: string;          // 'Access key ID'
  type: 'text' | 'password' | 'textarea' | 'file-text';
  //   'file-text' = a textarea that ALSO offers "Upload file" (read in the browser)
  required: boolean;
  placeholder?: string;
  help?: string;          // one line under the field: where to find this value
  accept?: string;        // for file-text: e.g. '.json' or '.pem'
  secret?: boolean;       // never echoed back; masked in the UI
}

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skip';

export interface CredentialCheck {
  id: string;             // e.g. 'format', 'signin', 'gpu-quota'
  label: string;          // 'Key file format'
  status: CheckStatus;    // pass ✓, warn ⚠ (saved anyway), fail ✗ (not saved), skip –
  message: string;        // what we found
  tip?: string;           // what to do about it
  consoleUrl?: string;    // link that fixes it
  consoleLabel?: string;
}

export interface CheckOutcome {
  ok: boolean;                        // true = no 'fail' checks → safe to save
  checks: CredentialCheck[];
  summary: string;                    // one line, e.g. '5 passed, 1 warning'
  secret?: unknown;                   // the cleaned-up credentials to encrypt & store
  metadata: Record<string, unknown>;  // NON-secret summary for the UI (ids, emails, key id...)
}

export interface ProviderSetupModule {
  fields: CredentialField[];
  /** Short intro shown above the form. */
  intro: string;
  /**
   * Validate the submitted values and test them live. Must NEVER throw for
   * user mistakes — report them as 'fail' checks with tips instead.
   * @param input  raw form values (strings), keyed by CredentialField.key
   * @param opts.region region to check GPU quotas / availability in
   */
  runChecks(input: Record<string, string>, opts: { region?: string }): Promise<CheckOutcome>;
}

/** Helper: build the outcome (ok + summary) from a list of checks. */
export function outcome(checks: CredentialCheck[], secret: unknown, metadata: Record<string, unknown>): CheckOutcome {
  const count = (s: CheckStatus) => checks.filter((c) => c.status === s).length;
  const fails = count('fail');
  const warns = count('warn');
  const parts = [`${count('pass')} passed`];
  if (warns) parts.push(`${warns} warning${warns === 1 ? '' : 's'}`);
  if (fails) parts.push(`${fails} failed`);
  return { ok: fails === 0, checks, summary: parts.join(', '), secret: fails === 0 ? secret : undefined, metadata };
}

// ---------------------------------------------------------------------------
// Setup progress (read from the machine's serial console)
// ---------------------------------------------------------------------------

export interface SetupStage {
  percent: number;
  key: string;       // e.g. 'drivers', 'ready', 'failed'
  message: string;
  /** Live sub-status while this stage runs (e.g. the container's newest log line). */
  detail?: string;
}

// ---------------------------------------------------------------------------
// Inventory: everything the app has created in a user's cloud account
// ---------------------------------------------------------------------------
// Returned by CloudProvider.listResources() and drawn on the infrastructure
// map. One entry per resource (machine, disk, network, firewall, public IP,
// snapshot, resource group...). Costs are ESTIMATES in US dollars.

export type InventoryType =
  | 'vm' | 'disk' | 'snapshot' | 'network' | 'subnet' | 'firewall'
  | 'public-ip' | 'nic' | 'gateway' | 'route-table' | 'resource-group' | 'other';

export interface InventoryItem {
  provider: ProviderName;
  type: InventoryType;
  id: string;               // the cloud's own id/name for it (unique within the provider)
  name: string;             // friendly name shown on the map
  region: string;           // catalog region id, e.g. 'asia-southeast1' / 'ap-southeast-1' / 'southeastasia'; 'global' if not regional
  zone?: string;            // zone / availability zone / availability domain, if any
  status: string;           // cloud's state in plain words: 'running', 'stopped', 'available', 'in-use', 'ready', 'creating'...
  instanceId?: string;      // for type 'vm': the id format we store in machines.instance_id (e.g. 'zone/name'), so it can be matched
  attachedTo?: string;      // for disks/IPs/NICs: the instanceId (our format) of the VM it belongs to, if any
  sizeGb?: number;          // disks/snapshots
  hourlyCost?: number;      // while it runs (VMs)
  monthlyCost?: number;     // standing cost even when stopped (disks, snapshots, reserved IPs)
  orphan?: boolean;         // true = costs money but isn't attached to any machine (leftover)
  orphanReason?: string;    // plain-English why, e.g. 'Disk not attached to any machine'
  consoleUrl?: string;      // link to it in the cloud console
  createdAt?: string;       // ISO timestamp, if known
}

// ---------------------------------------------------------------------------
// Actual charges, as billed by the cloud (not the app's estimates)
// ---------------------------------------------------------------------------
// Returned by each provider's getBillingActuals(). Amounts are in the
// cloud's BILLING currency (currency), exactly as the cloud reports them —
// e.g. SGD for a Singapore billing account. Clouds report with a delay
// (roughly 8-24 hours), so the latest day is usually incomplete.

export interface BillingDay { date: string; amount: number }  // date = YYYY-MM-DD (UTC)

/** One bill from the cloud (what you owe, and when). */
export interface CloudInvoice {
  id: string;
  /** Billing period, e.g. "2026-09". */
  period?: string;
  issued?: string;       // YYYY-MM-DD
  due?: string;          // YYYY-MM-DD
  amount: number | null; // total, in `currency`
  currency: string;
  /** Still to pay, where the cloud says (null/undefined = not reported). */
  balance?: number | null;
  status?: string;       // e.g. "Paid", "Due", "Past due"
}

/** Invoices plus any notes (e.g. "this cloud has no invoice API"). */
export interface CloudInvoices { invoices: CloudInvoice[]; notes?: string[]; consoleUrl?: string; consoleLabel?: string }

export interface BillingActuals {
  currency: string;
  /** What `daily` covers: only what this app created ('app'), a compartment, or the whole account. */
  scope: 'app' | 'compartment' | 'account';
  scopeNote: string;
  daily: BillingDay[];
  /** The whole account's daily totals, when `daily` is narrower than the account. */
  accountDaily?: BillingDay[];
  notes?: string[];
  /** The cloud's own line items for the period, biggest first (service × SKU), in `currency`. */
  breakdown?: BillingItem[];
}

export interface BillingItem {
  service: string;
  item: string;            // SKU / usage type, as the cloud names it
  amount: number;          // after credits, in the billing currency
  usage?: number | null;   // e.g. 41.2
  unit?: string | null;    // e.g. "hour", "gibibyte"
  category: 'compute' | 'gpu' | 'licence' | 'storage' | 'network' | 'other';
}

// ---------------------------------------------------------------------------
// Quota increase requests (services/QuotaRequestService.ts)
// ---------------------------------------------------------------------------
/** One quota increase to ask a cloud for. */
export interface QuotaAsk {
  key: string;          // the quota key the Regions grid uses (metric / quota code / family)
  region: string;       // '' = project-wide (Google "GPUs (all regions)")
  want: number;         // the new total, not the extra
  email: string;        // Google only
  reason: string;       // Google only
  existingId?: string;  // Google: the earlier request for this quota, which this one replaces
}
/** Exactly what is sent: shown to you before you confirm. */
export interface QuotaCall { api: string; body: Record<string, unknown> }
/** May the saved key send it? null = the cloud won't say in advance. */
export interface QuotaPermission { can: boolean | null; why: string; fix?: string[] }
/** The cloud's answer. id null = it gave none (the request is then found in its history). */
export interface QuotaSent { id: string | null; status: string }
