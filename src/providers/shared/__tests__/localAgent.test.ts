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
});
