/**
 * Streaming host choice: the Rubylight pins reach every script that needs them, the scripts keep the
 * rules their shells need (the Windows agent is ASCII only, no backticks or "${" in a String.raw template),
 * and choosing Sunshine changes nothing.
 */
import { RUBYLIGHT, asStreamHost, asStreamClient, withRubylightPins } from '../streamHost';
import { AGENT_PS1, BOOT_PS1, INSTALL_PS1, VDISPLAY_PS1 } from '../localAgent';
import { AGENT_SH, INSTALL_SH } from '../localAgentUnix';

describe('streamHost values', () => {
  it('treats anything unknown as the default', () => {
    expect(asStreamHost(undefined)).toBe('sunshine');
    expect(asStreamHost('apollo')).toBe('sunshine');
    expect(asStreamHost('rubylight')).toBe('rubylight');
    expect(asStreamClient(null)).toBe('moonlight');
    expect(asStreamClient('nightjar')).toBe('nightjar');
  });

  it('pins a release with real-looking checksums', () => {
    expect(RUBYLIGHT.winSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(RUBYLIGHT.linuxDebSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(RUBYLIGHT.winUrl).toContain(`v${RUBYLIGHT.version}/rubylight-setup-${RUBYLIGHT.version}.exe`);
    expect(RUBYLIGHT.linuxDebUrl).toContain(`v${RUBYLIGHT.version}/rubylight-${RUBYLIGHT.version}-linux-x86_64.deb`);
    expect(RUBYLIGHT.winUrl.startsWith('https://github.com/RamazanKara/Rubylight/releases/download/')).toBe(true);
  });

  it('fills every placeholder', () => {
    const out = withRubylightPins('__RL_VERSION__ __RL_WIN_URL__ __RL_WIN_SHA256__ __RL_DEB_URL__ __RL_DEB_SHA256__');
    expect(out).not.toContain('__RL_');
  });
});

describe('the agent scripts', () => {
  const windows = { AGENT_PS1, BOOT_PS1, INSTALL_PS1, VDISPLAY_PS1 };
  const unix = { AGENT_SH, INSTALL_SH };

  it('leave no placeholder behind', () => {
    for (const [name, text] of Object.entries({ ...windows, ...unix })) expect([name, text.includes('__RL_')]).toEqual([name, false]);
  });

  it('keep the Windows scripts ASCII only, without backticks or dollar-brace', () => {
    for (const [name, text] of Object.entries(windows)) {
      expect([name, /[^\x00-\x7F]/.test(text)]).toEqual([name, false]);
      expect([name, text.includes('`')]).toEqual([name, false]);
      expect([name, text.includes('${')]).toEqual([name, false]);
    }
  });

  it('keep the Unix scripts free of backticks and dollar-brace', () => {
    for (const [name, text] of Object.entries(unix)) {
      expect([name, text.includes('`')]).toEqual([name, false]);
      expect([name, text.includes('${')]).toEqual([name, false]);
    }
  });

  it('install the pinned Rubylight, checked against its checksum', () => {
    expect(INSTALL_PS1).toContain(RUBYLIGHT.winSha256);
    expect(INSTALL_PS1).toContain(RUBYLIGHT.winUrl);
    expect(INSTALL_PS1).toContain('Get-AuthenticodeSignature');
    expect(INSTALL_SH).toContain(RUBYLIGHT.linuxDebSha256);
    expect(INSTALL_SH).toContain(RUBYLIGHT.linuxDebUrl);
  });

  it('still install Sunshine by default', () => {
    expect(INSTALL_PS1).toContain("[string]$StreamHost = ''");
    expect(INSTALL_PS1).toContain("$StreamHost = 'sunshine'");
    expect(INSTALL_PS1).toContain('LizardByte.Sunshine');
    expect(INSTALL_SH).toContain('STREAM_HOST=sunshine');
    expect(INSTALL_SH).toContain('STREAM_HOST=rubylight');
  });
});

import { COMBOS, comboFor, STREAM_HOSTS, STREAM_CLIENTS } from '../streamHost';

describe('the host and client pairings', () => {
  it('describes every pairing exactly once', () => {
    for (const h of STREAM_HOSTS) for (const c of STREAM_CLIENTS) {
      expect(COMBOS.filter((x) => x.host === h && x.client === c)).toHaveLength(1);
      expect(comboFor(h, c).note.length).toBeGreaterThan(20);
    }
    expect(COMBOS).toHaveLength(STREAM_HOSTS.length * STREAM_CLIENTS.length);
  });

  it('keeps the standard pairing as it was, and says Rubylight with Moonlight cannot be used on a cloud machine', () => {
    expect(comboFor('sunshine', 'moonlight')).toMatchObject({ status: 'works', cloud: true, local: true });
    expect(comboFor('rubylight', 'nightjar')).toMatchObject({ status: 'recommended', cloud: true });
    expect(comboFor('rubylight', 'moonlight')).toMatchObject({ status: 'limited', cloud: false, local: true });
  });
});
