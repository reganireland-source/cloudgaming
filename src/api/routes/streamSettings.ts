/**
 * src/api/routes/streamSettings.ts: WHICH STREAMING SOFTWARE YOU USE
 *
 *   GET /api/stream-settings   { client, host, clients, hosts, combos, current, rubylight }
 *   PUT /api/stream-settings   { client?: 'moonlight' | 'nightjar', host?: 'sunshine' | 'rubylight' }
 *
 * client = the app you play on. It decides which install, pair and launch commands the web app and the
 *          terminal app show.
 * host   = the software you prefer on a NEW machine or PC. It only pre-fills the add-PC and launch forms;
 *          each machine keeps the host it was set up with (machines.stream_host, or what a local PC's agent reports).
 * Any pairing can be chosen. `combos` says how well each works and where, and `current` is the one you have now.
 * Nothing is defaulted to Rubylight or Nightjar until they have been tried more.
 */
import { Router, Request, Response } from 'express';
import { query } from '../../config/database';
import { STREAM_CLIENTS, STREAM_HOSTS, CLIENT_LABEL, HOST_LABEL, rubylightPins, COMBOS, comboFor, asStreamClient, asStreamHost } from '../../providers/shared/streamHost';

const router = Router();

const payload = (client: unknown, host: unknown) => {
  const c = asStreamClient(client), h = asStreamHost(host);
  return {
    client: c,
    host: h,
    clients: STREAM_CLIENTS.map((id) => ({ id, label: CLIENT_LABEL[id] })),
    hosts: STREAM_HOSTS.map((id) => ({ id, label: HOST_LABEL[id] })),
    combos: COMBOS,
    current: comboFor(h, c),
    rubylight: { version: rubylightPins().version },
  };
};

router.get('/', async (req: Request, res: Response) => {
  try {
    const r = await query('SELECT stream_client, stream_host FROM users WHERE id = $1', [req.userId]);
    res.json(payload(r.rows[0]?.stream_client, r.rows[0]?.stream_host));
  } catch (error) {
    console.error('Stream settings error:', (error as Error).message);
    res.status(500).json({ error: 'Could not load your streaming settings' });
  }
});

router.put('/', async (req: Request, res: Response) => {
  const { client, host } = req.body || {};
  if (client === undefined && host === undefined) return res.status(400).json({ error: 'Choose a client (moonlight or nightjar) and/or a host (sunshine or rubylight).' });
  if (client !== undefined && !STREAM_CLIENTS.includes(client)) return res.status(400).json({ error: 'The app you play on is moonlight or nightjar.' });
  if (host !== undefined && !STREAM_HOSTS.includes(host)) return res.status(400).json({ error: 'The streaming software is sunshine or rubylight.' });
  try {
    // Only what was sent changes; the other choice stays as it was.
    const r = await query(
      `UPDATE users SET stream_client = COALESCE($2, stream_client), stream_host = COALESCE($3, stream_host)
        WHERE id = $1 RETURNING stream_client, stream_host`,
      [req.userId, client ?? null, host ?? null],
    );
    res.json(payload(r.rows[0]?.stream_client, r.rows[0]?.stream_host));
  } catch (error) {
    console.error('Stream settings save error:', (error as Error).message);
    res.status(500).json({ error: 'Could not save your streaming settings' });
  }
});

export default router;
