import { AGENT_PS1, BOOT_PS1, INSTALL_PS1 } from '../localAgent';

// The agents update themselves from GGGH, so a script Windows PowerShell 5.1 cannot read would stop every PC's agent.
describe('the Windows agent scripts', () => {
  for (const [name, text] of Object.entries({ AGENT_PS1, BOOT_PS1, INSTALL_PS1 })) {
    it(`${name} is plain ASCII with no backticks`, () => {
      expect([...text].filter((c) => c.charCodeAt(0) > 127)).toEqual([]);
      expect(text.includes('`')).toBe(false);
    });
  }

  it('points Mirror mode at the PC\'s real monitor, only while idle, and never over a hand-set value', () => {
    expect(AGENT_PS1).toContain('function Sync-OutputName');
    expect(AGENT_PS1).toContain('Currently available display devices:');
    expect(AGENT_PS1).toMatch(/if \(-not \$st -or -not \$st\.gpu -or \$st\.streaming\) \{ return \}/);
    expect(AGENT_PS1).toMatch(/if \(\$cur -and \$cur -ne \$mine\) \{ return \}/);
    expect(AGENT_PS1).toContain('Sync-OutputName $st');
  });

  it('can run Sunshine and Rubylight side by side and switch between them safely', () => {
    expect(INSTALL_PS1).toContain('[switch]$Alongside');
    expect(INSTALL_PS1).toContain("'--side-by-side'");
    expect(AGENT_PS1).toContain("'host-switch' {");
    expect(AGENT_PS1).toContain('function Do-HostSwitch');
    // refuses mid-stream unless told to, and starts the old host again if the new one will not start
    expect(AGENT_PS1).toMatch(/Someone is streaming from this PC/);
    expect(AGENT_PS1).toMatch(/was started again/);
    // one-value nvidia-smi reads stay arrays
    expect(AGENT_PS1).toContain("@(Smi 'encoder.stats.sessionCount')");
    expect(AGENT_PS1).toContain("@(Smi 'clocks.max.sm')");
    // the active host's own port and login are used
    expect(AGENT_PS1).toContain("'https://localhost:' + $ApiPort");
    expect(AGENT_PS1).toContain('$cfg.rubylightPassword');
  });
});
