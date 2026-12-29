/**
 * One cloud that never answers must not hold up the infrastructure map (it used to: the TUI map timed out after 45 s
 * because /api/inventory waited for every cloud with no limit).
 */
process.env.INVENTORY_CLOUD_TIMEOUT_MS = '150';

const listings: Record<string, () => Promise<any[]>> = {};
jest.mock('../CredentialService', () => ({
  listCredentialSummaries: async () => [{ provider: 'gcp' }, { provider: 'aws' }],
  providerFor: async (_user: string, provider: string) => ({ listResources: () => listings[provider]() }),
}));
jest.mock('../../config/database', () => ({ query: async () => ({ rows: [] }) }));

import { getInventory } from '../InventoryService';

const vm = (provider: string, id: string) => ({ provider, type: 'vm', id, instanceId: id, name: id, region: 'r', status: 'running', hourlyCost: 1 });

describe('the infrastructure map with a slow cloud', () => {
  it('answers without the slow cloud, says it is slow, and keeps the others', async () => {
    listings.gcp = async () => [vm('gcp', 'g1')];
    listings.aws = () => new Promise(() => { /* never answers */ });
    const t0 = Date.now();
    const inv: any = await getInventory('u-slow', true);
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(inv.items.some((i: any) => i.instanceId === 'g1')).toBe(true);
    const err = inv.errors.find((e: any) => e.provider === 'aws');
    expect(err).toBeTruthy();
    expect(JSON.stringify(err)).toMatch(/longer than|took/i);
    expect(inv.errors.find((e: any) => e.provider === 'gcp')).toBeUndefined();
  });

  it('shows a cloud\'s last good answer while it is slow', async () => {
    listings.gcp = async () => [vm('gcp', 'g1')];
    listings.aws = async () => [vm('aws', 'a1')];
    const first: any = await getInventory('u-stale', true);
    expect(first.items.some((i: any) => i.instanceId === 'a1')).toBe(true);
    listings.aws = () => new Promise(() => {});
    const second: any = await getInventory('u-stale', true); // refresh asked, aws stalls
    expect(second.items.some((i: any) => i.instanceId === 'a1')).toBe(true);
    expect(second.errors.find((e: any) => e.provider === 'aws')).toBeUndefined();
  });
});
