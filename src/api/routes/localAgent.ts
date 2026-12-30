/**
 * ============================================================================
 * src/api/routes/localAgent.ts — THE PC'S AGENT AND THE MOONLIGHT COMMAND
 * ============================================================================
 *
 * PUBLIC routes (no sign-in) that check a Bearer token instead. Mounted at
 * /api/local-agent:
 *
 *   GET  /virtual-display.ps1  installs a virtual display driver (for Headless mode; no secrets)
 *   GET  /install.ps1   the installer (no secrets in it; the token is passed on its command line)
 *   GET  /agent.ps1     the agent (it fetches newer copies of itself from here, checked against a SHA-256 GGGH sends)
 *   GET  /install.sh    the same for macOS / Linux (run as root; token on its command line)
 *   GET  /agent.sh      the macOS / Linux agent (self-updates the same way)
 *   GET  /boot.ps1      the small wrapper that keeps the agent running and rolls a bad update back
 *   POST /heartbeat     agent: "still here" during long jobs
 *   POST /report        agent: { commandId, kind, data } what it measured
 *   POST /live          agent: { samples: [...] } during a recording
 *   POST /poll          agent: "here is my status; any work?" — waits up to ~25 s → { commands, pollSeconds }
 *   POST /result        agent: { id, ok, message }
 *   GET  /address      generated Moonlight command (launcher token): { host } to try from outside the home network
 *   POST /screen        generated Moonlight command (launcher token): { action: 'set'|'headless'|'restore', width?, height?, fps? }
 * ============================================================================
 */

import { Router, Request, Response } from 'express';
import { agentPoll, agentResult, launcherScreen, launcherSession, agentHeartbeat, agentReport, agentLive, launcherAddress } from '../../services/LocalMachineService';
import { AGENT_SH, INSTALL_SH_TEMPLATE } from '../../providers/shared/localAgentUnix';
import { AGENT_PS1, BOOT_PS1, INSTALL_PS1_TEMPLATE, VDISPLAY_PS1 } from '../../providers/shared/localAgent';

import { withRubylightPins } from '../../providers/shared/streamHost';
import { ensureRubylightFresh } from '../../providers/shared/rubylightLatest';

const router = Router();
const bearer = (req: Request) => String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');

router.get('/install.ps1', async (_req, res) => { await ensureRubylightFresh(); res.type('text/plain').send(withRubylightPins(INSTALL_PS1_TEMPLATE)); });
router.get('/virtual-display.ps1', (_req, res) => { res.type('text/plain').send(VDISPLAY_PS1); });
router.get('/agent.ps1', (_req, res) => { res.type('text/plain').send(AGENT_PS1); });
router.get('/install.sh', async (_req, res) => { await ensureRubylightFresh(); res.type('text/plain').send(withRubylightPins(INSTALL_SH_TEMPLATE)); });
router.get('/agent.sh', (_req, res) => { res.type('text/plain').send(AGENT_SH); });
router.get('/boot.ps1', (_req, res) => { res.type('text/plain').send(BOOT_PS1); });

router.post('/poll', async (req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store');
  try {
    // Behind Railway's edge, req.ip can be the edge itself: prefer the client address it passes on.
    const real = String(req.headers['x-real-ip'] || '').trim() || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    const out = await agentPoll(bearer(req), req.body, undefined, undefined, real || req.ip);
    if (!out) return res.status(401).json({ error: 'Unknown token. Run the install command from GGGH again.' });
    res.json(out);
  } catch (e) {
    console.error('local-agent poll:', e);
    res.status(500).json({ error: 'Try again shortly.' });
  }
});

router.post('/result', async (req: Request, res: Response) => {
  try {
    const ok = await agentResult(bearer(req), String(req.body?.id || ''), req.body?.ok === true, req.body?.message);
    res.status(ok ? 200 : 404).json({ ok });
  } catch (e) {
    console.error('local-agent result:', e);
    res.status(500).json({ error: 'Try again shortly.' });
  }
});

router.post('/heartbeat', async (req: Request, res: Response) => {
  try { res.status((await agentHeartbeat(bearer(req))) ? 200 : 401).json({ ok: true }); } catch { res.status(500).json({ error: 'Try again shortly.' }); }
});

router.post('/report', async (req: Request, res: Response) => {
  try {
    const id = await agentReport(bearer(req), String(req.body?.commandId || ''), String(req.body?.kind || ''), req.body?.data);
    res.status(id ? 200 : 400).json(id ? { id } : { error: 'Report refused (unknown command, kind, or too large).' });
  } catch (e) { console.error('local-agent report:', e); res.status(500).json({ error: 'Try again shortly.' }); }
});

router.post('/live', async (req: Request, res: Response) => {
  try { res.status((await agentLive(bearer(req), req.body?.samples)) ? 200 : 401).json({ ok: true }); } catch { res.status(500).json({ error: 'Try again shortly.' }); }
});

router.get('/address', async (req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store');
  try {
    const out = await launcherAddress(bearer(req));
    if (!out) return res.status(401).json({ error: 'Unknown token.' });
    res.json(out);
  } catch { res.status(500).json({ error: 'Try again shortly.' }); }
});

router.post('/session', async (req: Request, res: Response) => {
  try {
    const out = await launcherSession(bearer(req), req.body || {});
    res.status(out ? 200 : 401).json(out || { error: 'Unknown token.' });
  } catch { res.status(500).json({ error: 'Try again shortly.' }); }
});

router.post('/screen', async (req: Request, res: Response) => {
  res.set('Cache-Control', 'no-store');
  try {
    const a = req.body?.action;
    const action = a === 'restore' || a === 'set' || a === 'headless' ? a : null;
    if (!action) return res.status(400).json({ error: 'action must be "set", "headless" or "restore".' });
    const out = await launcherScreen(bearer(req), action, req.body || {}, action === 'headless' ? 40_000 : action === 'set' ? 25_000 : 15_000);
    if (!out) return res.status(401).json({ error: 'Unknown token.' });
    res.json(out);
  } catch (e) {
    const msg = (e as any)?.status ? (e as Error).message : 'Try again shortly.';
    res.status((e as any)?.status || 500).json({ error: msg });
  }
});

export default router;
