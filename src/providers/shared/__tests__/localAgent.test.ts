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

  it('keeps one kind of screen on: virtual only in Headless, the PC\'s own monitor only in Mirror', () => {
    expect(AGENT_PS1).toContain('function Do-EnforceScreens');
    expect(AGENT_PS1).toContain('function Enforce-Screens');
    expect(AGENT_PS1).toContain('Enforce-Screens $st');
    // Mirror only switches the virtual display off when a real monitor is on
    expect(AGENT_PS1).toMatch(/not \$phys\.Count/);
    // Headless refuses to blank everything when no virtual display is on
    expect(AGENT_PS1).toContain('no virtual display is on, so no screen was switched off');
    expect(AGENT_PS1).toMatch(/\$AgentVersion = '31'/);
  });

  it('stops older copies of the agent, so a retired one cannot undo Headless', () => {
    expect(AGENT_PS1).toContain('stopped an older copy of the agent');
    expect(INSTALL_PS1).toMatch(/gggh-agent\.ps1.*Stop-Process/);
  });

  it('lets Rubylight borrow Sunshine\'s ports while it is the active host, and gives them back', () => {
    expect(AGENT_PS1).toContain('function Rl-Borrow');
    expect(AGENT_PS1).toContain('function Rl-Return');
    expect(AGENT_PS1).toContain("if ($target -eq 'rubylight') { Rl-Borrow $new $sun } else { Rl-Return $old }");
    // a failed switch puts the old port arrangement back before the old host is started again
    expect(AGENT_PS1).toContain("if ($target -eq 'rubylight') { Rl-Return $new } else { Rl-Borrow $old $sun }");
  });

  it('makes a new Rubylight login when its saved one is lost, and the installer keeps it', () => {
    expect(AGENT_PS1).toContain('function Reset-RubylightLogin');
    expect(AGENT_PS1).toMatch(/Reset-RubylightLogin\) \{ continue \}/);
    expect(INSTALL_PS1).toContain('$existing.rubylightPassword');
  });

  it('leaves the screen size to Rubylight (Nightjar asks for it) and does not enforce screens', () => {
    expect(AGENT_PS1).toContain("function Run-Headless($c) {\n  if ($StreamHost -eq 'rubylight') { return @($true, $RlOwnsScreen) }");
    expect(AGENT_PS1).toContain("'display-set' { if ($StreamHost -eq 'rubylight')");
    expect(AGENT_PS1).toContain("if ($StreamHost -eq 'rubylight') { return }\n  $headless = (Test-Path $HeadlessFile)");
  });
});
