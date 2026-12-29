/**
 * The cloud machine's setup script. The Sunshine build is what every machine runs today and it can only be
 * tried on a real GPU machine, so its exact text is pinned: a change here must be deliberate (update the hashes
 * in the same commit as the change, and say why).
 * Last deliberate change: start-sunshine.sh now deletes a stale root-owned sunshine.conf before rendering it. Every build must also be valid bash.
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { buildSetupScript } from '../setupScript';

const base = { sunshineUsername: 'gggh', sunshinePassword: 'abcDEF123_-xyz' };
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const bashOk = (script: string) => { execFileSync('bash', ['-n'], { input: script, stdio: ['pipe', 'ignore', 'pipe'] }); return true; };

describe('the Sunshine setup script', () => {
  const pinned: Array<[string, Parameters<typeof buildSetupScript>[0], string]> = [
    ['default', base, '709194236e27d1221307b15632bc427964a0e1f60aa1bec374cc75f52699a422'],
    ['downloaded agent (AWS)', { ...base, agentUrl: 'https://example.test/api/agent/agent.py' }, 'e323a97ade99471b4fb5c596dcdbde92523188dc01e0cd147170aa16905c9154'],
    ['big screen, nickname, auto-stop', { ...base, displayDriver: 'grid', gridSource: 'gcp', serverName: 'My Rig', autoStopMinutes: 30 }, '2425913a81579dc2a356dd7b51c637afc271bc196fe99764a14eedb81a78140b'],
  ];

  it.each(pinned)('is unchanged: %s', (_name, opts, hash) => {
    expect(sha(buildSetupScript(opts))).toBe(hash);
  });

  it.each(pinned)('is valid bash: %s', (_name, opts) => {
    expect(bashOk(buildSetupScript(opts))).toBe(true);
  });

  // The Dockerfile is written by an UNQUOTED heredoc on the machine, so an unescaped $VAR in it is replaced by
  // nothing. Run that heredoc for real and look at what the Dockerfile ends up saying.
  it('writes the sunshine.conf fix into the Dockerfile with its variable intact', () => {
    const script = buildSetupScript(base);
    const start = script.indexOf('cat > "$SUN_DIR/project/Dockerfile" <<DOCKERFILE');
    const end = script.indexOf('\nDOCKERFILE', start) + '\nDOCKERFILE'.length;
    expect(start).toBeGreaterThan(0);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gggh-dockerfile-'));
    execFileSync('bash', ['-c', `SUN_DIR='${dir}'; mkdir -p "$SUN_DIR/project"\n${script.slice(start, end)}`], { stdio: ['ignore', 'ignore', 'pipe'] });
    const dockerfile = fs.readFileSync(path.join(dir, 'project', 'Dockerfile'), 'utf8');
    expect(dockerfile).toContain('rm -f "$CLOUDYPAD_CONF_DIR/sunshine/sunshine.conf"; envsubst <');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('refuses unsafe characters in the login', () => {
    expect(() => buildSetupScript({ ...base, sunshineUsername: "x'; rm -rf /" })).toThrow();
  });
});

describe('the Rubylight setup script (preview)', () => {
  const rl = () => buildSetupScript({ ...base, streamHost: 'rubylight' });
  const heredocs = (script: string) => {
    const a = script.indexOf('cat > "$SUN_DIR/project/start-rubylight.sh"');
    const b = script.indexOf('\nDOCKERFILE', script.indexOf('<<DOCKERFILE')) + '\nDOCKERFILE'.length;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gggh-rl-'));
    execFileSync('bash', ['-c', `SUN_DIR='${dir}'; mkdir -p "$SUN_DIR/project"\n${script.slice(a, b)}`], { stdio: ['ignore', 'ignore', 'pipe'] });
    const read = (f: string) => fs.readFileSync(path.join(dir, 'project', f), 'utf8');
    const out = { dockerfile: read('Dockerfile'), launcher: read('start-rubylight.sh') };
    fs.rmSync(dir, { recursive: true, force: true });
    return out;
  };

  it('is valid bash and has no placeholder left', () => {
    expect(bashOk(rl())).toBe(true);
    expect(rl()).not.toContain('__RL_');
  });

  it('is only used when asked for: anything else is exactly the Sunshine script', () => {
    const plain = buildSetupScript(base);
    expect(buildSetupScript({ ...base, streamHost: 'sunshine' })).toBe(plain);
    expect(buildSetupScript({ ...base, streamHost: 'something-else' })).toBe(plain);
    expect(buildSetupScript({ ...base, streamHost: undefined })).toBe(plain);
    expect(rl()).not.toBe(plain);
  });

  it('installs the pinned release after checking its checksum, and swaps the launcher', () => {
    const { dockerfile } = heredocs(rl());
    expect(dockerfile).toContain('https://github.com/RamazanKara/Rubylight/releases/download/v8.1.7/rubylight-8.1.7-linux-x86_64.deb');
    expect(dockerfile).toContain('9fe8b0dee23178a37496967ca1bcc21c2a11a913e01d4ae72c331f49a6b236a0  /tmp/rubylight.deb');
    expect(dockerfile).toMatch(/sha256sum -c -/);
    expect(dockerfile).toContain('COPY start-rubylight.sh /cloudy/bin/start-sunshine.sh');
    expect(dockerfile).toContain('test -x /usr/lib/rubylight/butterpollo');
    // the sunshine.conf fix still comes first (and keeps its variable)
    expect(dockerfile.indexOf('envsubst <')).toBeLessThan(dockerfile.indexOf('rubylight.deb'));
    expect(dockerfile).toContain('rm -f "$CLOUDYPAD_CONF_DIR/sunshine/sunshine.conf"; envsubst <');
  });

  it('writes a launcher that runs as the supervisord "sunshine" program would', () => {
    const { launcher } = heredocs(rl());
    execFileSync('bash', ['-n'], { input: launcher, stdio: ['pipe', 'ignore', 'pipe'] });
    expect(launcher.startsWith('#!/usr/bin/env bash')).toBe(true);
    expect(launcher).toContain('wait-x-availability.sh');
    expect(launcher).toContain('--creds "$SUNSHINE_WEB_USERNAME"');
    expect(launcher).toContain('exec /usr/lib/rubylight/butterpollo --config-dir "$CFG"');
    expect(launcher).toContain('origin_web_ui_allowed = wan'); // GGGH enters pairing PINs over the internet
    expect(launcher).toContain('CLOUDYPAD_DATA_DIR/rubylight'); // pairings live on the machine's disk
    expect(launcher).toContain('a["cmd"]'); // Rubylight wants "cmd" as text
  });

  it('fails the setup if the Rubylight build fails, instead of quietly becoming a Sunshine machine', () => {
    expect(rl()).toContain('fail 70 "could not build the Rubylight container');
    expect(rl()).not.toContain('using the standard container');
    expect(buildSetupScript(base)).toContain('using the standard container');
  });
});
