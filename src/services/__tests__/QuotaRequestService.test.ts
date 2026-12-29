/**
 * The quota-request flow with the database and the clouds faked:
 * the duplicate guard, a refused permission, a cloud that errors, the stale
 * "sending" cleanup, and an open request the cloud has forgotten.
 */
const mockQuery = jest.fn();
const mockProvider = {
  quotaPermission: jest.fn(),
  quotaCall: jest.fn(() => ({ method: 'POST', url: 'https://example.test', body: {} })),
  sendQuotaRequest: jest.fn(),
  getQuotaRequests: jest.fn(),
};
const mockAccess = jest.fn();
const mockHistory = jest.fn();

jest.mock('../../config/database', () => ({ query: (...a: unknown[]) => mockQuery(...a) }));
jest.mock('../CredentialService', () => ({ providerFor: async () => mockProvider }));
jest.mock('../../providers/errors', () => ({ toFriendlyError: (e: any) => ({ title: String(e?.message || e) }) }));
jest.mock('../RegionAccessService', () => ({
  getRegionAccess: (...a: unknown[]) => mockAccess(...a),
  getQuotaRequestHistory: (...a: unknown[]) => mockHistory(...a),
  forgetRegionAccess: jest.fn(),
}));

import { sendQuotaRequest, listQuotaRequests, suggestedAsk, QuotaRequestError } from '../QuotaRequestService';

const report = {
  clouds: [{
    provider: 'aws', label: 'AWS', connected: true,
    regions: [{ region: 'us-east-1', quotaDetail: [{ key: 'L-DB2E81BA', label: 'G and VT vCPUs', unit: 'vCPUs', limit: 0, used: 0, pending: [] }] }],
  }],
};
const input = { region: 'us-east-1', key: 'L-DB2E81BA', want: 8, from: 'tui' };
const row = (over: Record<string, unknown> = {}) => ({
  id: 'r1', cloud_id: 'c1', region: 'us-east-1', quota_key: 'L-DB2E81BA', label: 'G and VT vCPUs', requested: 8, granted: null,
  state: 'open', status: 'sent', created_at: new Date(Date.now() - 2 * 3600_000), updated_at: new Date(), sent_from: 'tui',
  reason: null, previous_limit: 0, events: [], ...over,
});

beforeEach(() => {
  jest.resetAllMocks();
  mockProvider.quotaCall.mockReturnValue({ method: 'POST', url: 'https://example.test', body: {} });
  mockAccess.mockResolvedValue(report);
  mockProvider.quotaPermission.mockResolvedValue({ can: true, why: '' });
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM users')) return { rows: [{ email: 'a@example.test' }] };
    if (sql.includes('INSERT INTO quota_requests')) return { rows: [{ id: 'r1' }] };
    if (sql.includes("SET state = 'open'")) return { rows: [row({ state: 'open' })] };
    return { rows: [] };
  });
});

describe('suggestedAsk', () => {
  it('asks for one more GPU or a few more vCPUs', () => {
    expect(suggestedAsk('GPUs', 0)).toBe(1);
    expect(suggestedAsk('GPUs', 2)).toBe(3);
    expect(suggestedAsk('vCPUs', 0)).toBe(8);
    expect(suggestedAsk('vCPUs', 8)).toBe(12);
  });
});

describe('sendQuotaRequest', () => {
  it('records the request, sends it and returns it open', async () => {
    mockProvider.sendQuotaRequest.mockResolvedValue({ id: 'c1', status: 'PENDING' });
    const rec = await sendQuotaRequest('u1', 'aws', input);
    expect(rec.state).toBe('open');
    expect(rec.tracked).toBe(true);
    expect(mockProvider.sendQuotaRequest).toHaveBeenCalledTimes(1);
  });

  it('refuses to ask for no more than the current limit', async () => {
    await expect(sendQuotaRequest('u1', 'aws', { ...input, want: 0 })).rejects.toMatchObject({ status: 400 });
    expect(mockProvider.sendQuotaRequest).not.toHaveBeenCalled();
  });

  it('refuses Oracle (no API)', async () => {
    await expect(sendQuotaRequest('u1', 'oracle', input)).rejects.toMatchObject({ status: 400 });
  });

  it('stops with 403 and the fix when the saved key may not send', async () => {
    mockProvider.quotaPermission.mockResolvedValue({ can: false, why: 'Missing servicequotas:RequestServiceQuotaIncrease' });
    const err: any = await sendQuotaRequest('u1', 'aws', input).catch((e) => e);
    expect(err).toBeInstanceOf(QuotaRequestError);
    expect(err.status).toBe(403);
    expect(err.extra.permission.can).toBe(false);
    expect(mockProvider.sendQuotaRequest).not.toHaveBeenCalled();
  });

  it('answers 409 when a request for the quota is already waiting', async () => {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM users')) return { rows: [{ email: 'a@example.test' }] };
      if (sql.includes('INSERT INTO quota_requests')) throw Object.assign(new Error('dup'), { code: '23505' });
      return { rows: [] };
    });
    await expect(sendQuotaRequest('u1', 'aws', input)).rejects.toMatchObject({ status: 409 });
    expect(mockProvider.sendQuotaRequest).not.toHaveBeenCalled();
  });

  it('marks the row failed and answers 502 when the cloud refuses', async () => {
    mockProvider.sendQuotaRequest.mockRejectedValue(new Error('Too many requests'));
    await expect(sendQuotaRequest('u1', 'aws', input)).rejects.toMatchObject({ status: 502 });
    const failed = mockQuery.mock.calls.find(([sql]) => String(sql).includes("SET state = 'failed', status = $2"));
    expect(failed).toBeTruthy();
  });

  it('rejects a quota GGGH does not know', async () => {
    await expect(sendQuotaRequest('u1', 'aws', { ...input, key: 'nope' })).rejects.toMatchObject({ status: 400 });
  });
});

describe('listQuotaRequests', () => {
  const history = (requests: any[], readable = true) => ({ readable, requests, checkedAt: new Date().toISOString() });
  const rowsQuery = (rows: any[]) => mockQuery.mockImplementation(async (sql: string) => {
    if (sql.startsWith('SELECT * FROM quota_requests') || sql.includes('SELECT * FROM quota_requests')) return { rows };
    if (sql.includes("SET state = 'cancelled'")) return { rows: [row({ state: 'cancelled' })] };
    if (sql.includes('SET state = $2')) return { rows: [row({ state: 'approved', granted: 8 })] };
    return { rows: [] };
  });

  it('brings an open request up to date from the cloud', async () => {
    rowsQuery([row()]);
    mockHistory.mockResolvedValue(history([{ id: 'c1', key: 'L-DB2E81BA', region: 'us-east-1', requested: 8, granted: 8, state: 'approved', status: 'APPROVED', created: new Date().toISOString() }]));
    const r = await listQuotaRequests('u1', 'aws');
    expect(r.requests).toHaveLength(1);
    expect(r.requests[0].state).toBe('approved');
  });

  it('cancels an open request the cloud stopped listing, so it no longer blocks a new ask', async () => {
    rowsQuery([row()]);
    mockHistory.mockResolvedValue(history([]));
    const r = await listQuotaRequests('u1', 'aws');
    expect(r.requests[0].state).toBe('cancelled');
  });

  it('keeps a recent open request even if the cloud does not list it yet', async () => {
    rowsQuery([row({ created_at: new Date() })]);
    mockHistory.mockResolvedValue(history([]));
    const r = await listQuotaRequests('u1', 'aws');
    expect(r.requests[0].state).toBe('open');
  });

  it('does not cancel anything when the cloud list could not be read', async () => {
    rowsQuery([row()]);
    mockHistory.mockResolvedValue(history([], false));
    const r = await listQuotaRequests('u1', 'aws');
    expect(r.requests[0].state).toBe('open');
  });

  it('shows requests made in the cloud console as untracked', async () => {
    rowsQuery([]);
    mockHistory.mockResolvedValue(history([{ id: 'x', key: 'k', region: 'r', requested: 1, state: 'open', status: 's' }]));
    const r = await listQuotaRequests('u1', 'aws');
    expect(r.requests[0].tracked).toBe(false);
  });
});
