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

describe('the both-hosts setup script (Google Cloud switch)', () => {
  const both = (host: 'sunshine' | 'rubylight' = 'sunshine') => buildSetupScript({ ...base, bothHosts: true, streamHost: host });

  it('is valid bash with no placeholder left, for either starting host', () => {
    for (const h of ['sunshine', 'rubylight'] as const) {
      expect(bashOk(both(h))).toBe(true);
      expect(/__RL_|__CG_|__SUN/.test(both(h))).toBe(false);
    }
  });

  it('leaves the standard Sunshine script exactly as it was', () => {
    expect(buildSetupScript(base)).not.toContain('hostwatch');
    expect(buildSetupScript({ ...base, bothHosts: false })).toBe(buildSetupScript(base));
  });

  it('builds both hosts into one container, with a dispatcher in front of them', () => {
    const script = both();
    const a = script.indexOf('cat > "$SUN_DIR/project/start-rubylight.sh"');
    const b = script.indexOf('\nDOCKERFILE', script.indexOf('<<DOCKERFILE')) + '\nDOCKERFILE'.length;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gggh-both-'));
    execFileSync('bash', ['-c', `SUN_DIR='${dir}'; mkdir -p "$SUN_DIR/project"\n${script.slice(a, b)}`], { stdio: ['ignore', 'ignore', 'pipe'] });
    const read = (f: string) => fs.readFileSync(path.join(dir, 'project', f), 'utf8');
    const dockerfile = read('Dockerfile');
    expect(dockerfile).toContain('cp /cloudy/bin/start-sunshine.sh /cloudy/bin/start-sunshine-orig.sh');
    expect(dockerfile).toContain('COPY start-dispatch.sh /cloudy/bin/start-dispatch.sh');
    expect(dockerfile).toContain('COPY start-rubylight.sh /cloudy/bin/start-rubylight.sh');
    expect(dockerfile).toContain('9fe8b0dee23178a37496967ca1bcc21c2a11a913e01d4ae72c331f49a6b236a0  /tmp/rubylight.deb');
    expect(dockerfile.indexOf('envsubst <')).toBeLessThan(dockerfile.indexOf('start-sunshine-orig.sh'));
    // the dispatcher runs the host named in the marker file, Sunshine when it says anything else
    const dispatch = read('start-dispatch.sh');
    fs.rmSync(dir, { recursive: true, force: true });
    execFileSync('bash', ['-n'], { input: dispatch, stdio: ['pipe', 'ignore', 'pipe'] });
    const run = (marker: string | null, rubylightPresent = true) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gggh-disp-'));
      const stub = (name: string) => { const f = path.join(d, name); fs.writeFileSync(f, `#!/bin/sh\necho ${name}\n`, { mode: 0o755 }); return f; };
      const sun = stub('sunshine-orig'), rl = stub('rubylight'), bin = stub('butterpollo');
      if (marker !== null) fs.writeFileSync(path.join(d, 'stream-host'), marker + '\n');
      const text = dispatch
        .replace('/cloudy/bin/start-rubylight.sh', rl).replace('/cloudy/bin/start-rubylight.sh', rl)
        .replace('/usr/lib/rubylight/butterpollo', rubylightPresent ? bin : path.join(d, 'missing')).replace('/usr/lib/rubylight/butterpollo', rubylightPresent ? bin : path.join(d, 'missing'))
        .replace('/cloudy/bin/start-sunshine-orig.sh', sun);
      const out = execFileSync('bash', ['-c', text], { env: { ...process.env, CLOUDYPAD_DATA_DIR: d } }).toString().trim();
      fs.rmSync(d, { recursive: true, force: true });
      return out;
    };
    expect(run('rubylight')).toBe('rubylight');
    expect(run('sunshine')).toBe('sunshine-orig');
    expect(run(null)).toBe('sunshine-orig');
    expect(run('garbage')).toBe('sunshine-orig');
    expect(run('rubylight', false)).toBe('sunshine-orig'); // Rubylight not there: never a machine with no host
  });

  it('starts the host the instance metadata names, installs the watcher, and the watcher can roll back', () => {
    const script = both('rubylight');
    expect(script).toContain("H0='rubylight'");
    expect(script).toContain('instance/attributes/stream-host');
    expect(script.indexOf('H0=')).toBeLessThan(script.indexOf('docker compose up'));
    expect(script.indexOf('cloudgaming-hostwatch.service')).toBeLessThan(script.indexOf('stage 100 ready'));
    expect(script).toContain('back on $prev'); // the old host is put back if the new one does not answer
    expect(script).toContain('docker restart cloudy');
  });
});
