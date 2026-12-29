/**
 * Entering a pairing PIN into the streaming host on the machine, against a stand-in host on port 47990:
 * Sunshine lists waiting devices at GET /api/pin and wants a pairing_id; Rubylight lists them at
 * GET /api/clients/pending and wants uniqueid + request_id. Both are answered from the response shape.
 */
import https from 'https';
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import type { AddressInfo } from 'net';

jest.mock('../../config/database', () => ({ query: jest.fn(), getClient: jest.fn(), closePool: jest.fn(), pool: {} }));
jest.mock('../CredentialService', () => ({ providerFor: jest.fn(), decryptCredentials: jest.fn(), encryptionReady: () => true }));

import { sendSunshinePin } from '../MachineService';

type Mode = 'sunshine' | 'rubylight' | 'old-sunshine';
let server: https.Server;
let dir: string;
let posted: any[] = [];
let mode: Mode = 'sunshine';
let waiting = true;

const AUTH = 'Basic ' + Buffer.from('gggh:secret').toString('base64');

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'gggh-pin-'));
  execFileSync('openssl', ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1', '-subj', '/CN=localhost',
    '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem')], { stdio: 'ignore' });
  server = https.createServer({ key: readFileSync(path.join(dir, 'k.pem')), cert: readFileSync(path.join(dir, 'c.pem')) }, (req, res) => {
    const send = (code: number, obj: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.headers.authorization !== AUTH) return send(401, { status: false });
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/api/pin' && mode === 'sunshine') return send(200, { pairings: waiting ? [{ id: 'p-old' }, { id: 'p-new' }] : [] });
      if (req.method === 'GET' && req.url === '/api/clients/pending' && mode === 'rubylight') {
        return send(200, { status: true, requests: waiting ? [{ uniqueid: 'u-old', request_id: 'r-old' }, { uniqueid: 'u-new', request_id: 'r-new' }] : [] });
      }
      if (req.method === 'POST' && req.url === '/api/pin') {
        const d = JSON.parse(body || '{}'); posted.push(d);
        const ok = mode === 'sunshine' ? d.pairing_id === 'p-new' : mode === 'rubylight' ? d.uniqueid === 'u-new' && d.request_id === 'r-new' : true;
        return send(ok ? 200 : 400, { status: ok });
      }
      send(404, { status: false, error: 'unknown API endpoint' });
    });
  });
  await new Promise<void>((resolve) => server.listen(47990, '127.0.0.1', resolve));
  expect((server.address() as AddressInfo).port).toBe(47990);
});

afterAll(async () => { await new Promise((r) => server.close(r)); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { posted = []; waiting = true; mode = 'sunshine'; });

describe('sendSunshinePin', () => {
  it('pairs with Sunshine using the newest pairing id', async () => {
    expect((await sendSunshinePin('127.0.0.1', 'gggh', 'secret', '4821')).ok).toBe(true);
    expect(posted[0]).toMatchObject({ pin: '4821', pairing_id: 'p-new' });
  });

  it('pairs with Rubylight using the newest request ids', async () => {
    mode = 'rubylight';
    expect((await sendSunshinePin('127.0.0.1', 'gggh', 'secret', '4821')).ok).toBe(true);
    expect(posted[0]).toMatchObject({ pin: '4821', uniqueid: 'u-new', request_id: 'r-new' });
  });

  it('still pairs with an older Sunshine that takes just the PIN', async () => {
    mode = 'old-sunshine';
    expect((await sendSunshinePin('127.0.0.1', 'gggh', 'secret', '4821')).ok).toBe(true);
    expect(posted[0]).toEqual({ pin: '4821', name: 'Gints Global Gaming Hubjob' });
  });

  it.each<Mode>(['sunshine', 'rubylight'])('says nobody is waiting yet (%s)', async (m) => {
    mode = m; waiting = false;
    const r = await sendSunshinePin('127.0.0.1', 'gggh', 'secret', '4821');
    expect(r).toMatchObject({ ok: false, problem: 'no device is waiting to pair yet' });
    expect(posted).toHaveLength(0);
  });

  it('reports a rejected login', async () => {
    const r = await sendSunshinePin('127.0.0.1', 'gggh', 'wrong', '4821');
    expect(r.ok).toBe(false);
  });
});
