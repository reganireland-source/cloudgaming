/**
 * src/api/routes/streamSettings.ts: WHICH STREAMING APPS YOU USE
 *
 *   GET /api/stream-settings          { client, clients, hosts, rubylight }
 *   PUT /api/stream-settings          { client: 'moonlight' | 'nightjar' }
 *
 * The client is the app you play on. It decides which install, pair and launch
 * commands the web app and the terminal app show. (The host on each machine is
 * chosen per machine: at launch for a cloud machine, at install for a local PC.)
 */
import { Router, Request, Response } from 'express';
import { query } from '../../config/database';
import { STREAM_CLIENTS, STREAM_HOSTS, CLIENT_LABEL, HOST_LABEL, RUBYLIGHT, asStreamClient } from '../../providers/shared/streamHost';

const router = Router();

const payload = (client: string) => ({
  client: asStreamClient(client),
  clients: STREAM_CLIENTS.map((id) => ({ id, label: CLIENT_LABEL[id] })),
  hosts: STREAM_HOSTS.map((id) => ({ id, label: HOST_LABEL[id] })),
  rubylight: { version: RUBYLIGHT.version },
});

router.get('/', async (req: Request, res: Response) => {
  try {
    const r = await query('SELECT stream_client FROM users WHERE id = $1', [req.userId]);
    res.json(payload(r.rows[0]?.stream_client));
  } catch (error) {
    console.error('Stream settings error:', (error as Error).message);
    res.status(500).json({ error: 'Could not load your streaming settings' });
  }
});

router.put('/', async (req: Request, res: Response) => {
  const c = req.body?.client;
  if (!STREAM_CLIENTS.includes(c)) return res.status(400).json({ error: 'Choose moonlight or nightjar.' });
  try {
    await query('UPDATE users SET stream_client = $2 WHERE id = $1', [req.userId, c]);
    res.json(payload(c));
  } catch (error) {
    console.error('Stream settings save error:', (error as Error).message);
    res.status(500).json({ error: 'Could not save your streaming settings' });
  }
});

export default router;
