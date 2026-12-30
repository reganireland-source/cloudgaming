import { parseSums, isNewer, pinsFromSums } from '../rubylightLatest';
import { RUBYLIGHT, rubylightPins, setRubylightPins, withRubylightPins } from '../streamHost';
import { AGENT_PS1 } from '../localAgent';
import { AGENT_SH } from '../localAgentUnix';

const h = (c: string) => c.repeat(64);

describe('Rubylight: always the newest release', () => {
  it('reads checksum lists', () => {
    const m = parseSums(`${h('a')}  rubylight-setup-8.2.1.exe\n${h('B')} *other.zip\nnot a line\n`);
    expect(m.get('rubylight-setup-8.2.1.exe')).toBe(h('a'));
    expect(m.get('other.zip')).toBe(h('b'));
    expect(m.size).toBe(2);
  });

  it('compares release numbers the way people do', () => {
    expect(isNewer('8.2.1', '8.1.7')).toBe(true);
    expect(isNewer('8.10.0', '8.9.9')).toBe(true);
    expect(isNewer('8.1.7', '8.1.7')).toBe(false);
    expect(isNewer('8.1.6', '8.1.7')).toBe(false);
    expect(isNewer('x', '8.1.7')).toBe(false);
  });

  it('builds the pins from the two lists, and refuses a list that is missing the installer or the .deb', async () => {
    const win = `${h('1')}  rubylight-8.2.1-windows-x64.zip\n${h('2')}  rubylight-setup-8.2.1.exe\n`;
    const lin = async () => `${h('3')}  rubylight-8.2.1-linux-x86_64.deb\n`;
    const p = await pinsFromSums(win, lin);
    expect(p).toEqual({
      version: '8.2.1',
      winUrl: 'https://github.com/RamazanKara/Rubylight/releases/download/v8.2.1/rubylight-setup-8.2.1.exe',
      winSha256: h('2'),
      linuxDebUrl: 'https://github.com/RamazanKara/Rubylight/releases/download/v8.2.1/rubylight-8.2.1-linux-x86_64.deb',
      linuxDebSha256: h('3'),
    });
    expect(await pinsFromSums(`${h('1')}  something-else.zip\n`, lin)).toBeNull();
    expect(await pinsFromSums(win, async () => `${h('3')}  rubylight-8.2.0-linux-x86_64.deb\n`)).toBeNull();
  });

  it('fills scripts with the live release, and starts on the pinned one', () => {
    expect(rubylightPins().version).toBe(RUBYLIGHT.version);
    setRubylightPins({ version: '9.0.0', winUrl: 'https://x/w.exe', winSha256: h('4'), linuxDebUrl: 'https://x/l.deb', linuxDebSha256: h('5') });
    try {
      const out = withRubylightPins('v __RL_VERSION__ w __RL_WIN_URL__ __RL_WIN_SHA256__ d __RL_DEB_URL__ __RL_DEB_SHA256__');
      expect(out).toContain('v 9.0.0');
      expect(out).toContain(h('4'));
      expect(out).toContain(h('5'));
      expect(out).not.toMatch(/__RL_/);
    } finally { setRubylightPins({ ...RUBYLIGHT }); }
  });

  it('the PC agents ask Rubylight to update itself, only when it is idle and its own updater says so', () => {
    expect(AGENT_PS1).toContain('Update-Rubylight');
    expect(AGENT_PS1).toContain('/api/updates/install');
    expect(AGENT_PS1).toContain('if ($st -and $st.streaming) { return }');
    expect(AGENT_SH).toContain('update_rubylight');
    expect(AGENT_SH).toContain('/api/updates/install');
  });
});
