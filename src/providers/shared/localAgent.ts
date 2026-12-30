/**
 * src/providers/shared/localAgent.ts — THE WINDOWS PC'S SIDE OF "LOCAL MACHINES" (PowerShell)
 *
 * INSTALL_PS1  pasted once into an ELEVATED PowerShell on the PC (the app shows the
 *              command, with the agent's token on its command line; the script itself
 *              holds no secret). It installs Sunshine (winget) if missing, gives it a
 *              login only the PC knows, saves the agent's token where only SYSTEM and
 *              Administrators can read it, turns on Wake-on-LAN, and registers two
 *              scheduled tasks: "GGGH Agent" (SYSTEM, at boot) and "GGGH Display"
 *              (runs in the signed-in user's session, only when the agent asks).
 *
 * AGENT_PS1    the agent. It connects OUT to GGGH (HTTPS long-poll), reports status and
 *              does ONE of a fixed list of things per command: refresh, sleep, restart,
 *              shutdown, sunshine-restart, sunshine-pin, display-set, display-restore,
 *              script (only if the app has it switched on for this PC).
 *              "-Mode display" is the second task: it changes the screen (only a user
 *              session may), reading display\request.json and writing display\result.json.
 *
 *              Since version 2 it also: diagnoses (settings, network, GPU, Sunshine log, Windows
 *              errors), records per-second samples while you stream (sent live), fetches logs, and
 *              runs a short list of reversible tuning actions (power plan, GPU clock lock, a few
 *              Sunshine settings with a backup). It updates ITSELF: GGGH tells it when the copy it
 *              serves differs (by SHA-256); the agent downloads it, checks the hash and that it
 *              parses, keeps the old one as .bak, and exits so BOOT_PS1 starts the new one.
 *
 * BOOT_PS1     the tiny wrapper the "GGGH Agent" task really runs: restarts the agent when it
 *              stops and, if a freshly updated agent crashes 3 times in a row, puts the previous
 *              one back. It can be updated the same way.
 *
 * Windows PowerShell 5.1 compatible (the one every Windows 11 has). ASCII ONLY (5.1 reads a
 * download without a byte-order mark as ANSI, which would garble anything else). No backticks
 * or "${" anywhere (String.raw template).
 */

import crypto from 'crypto';
import { withRubylightPins } from './streamHost';


export const AGENT_PS1 = String.raw`# GGGH agent for a local Windows PC. Connects out to GGGH; opens nothing.
param([string]$Mode = 'service', [string]$Sid = '', [int]$Port = 22, [string]$TargetHost = '127.0.0.1')
$ErrorActionPreference = 'Stop'
$AgentVersion = '31'
$Dir = Join-Path $env:ProgramData 'GGGH'
$DispDir = Join-Path $Dir 'display'
$Log = Join-Path $Dir 'agent.log'
$AgentFile = Join-Path $Dir 'gggh-agent.ps1'
$BootFile = Join-Path $Dir 'gggh-boot.ps1'
$VirtRe = 'Virtual|MttVDD|IddSample|IDD|Indirect|Parsec'   # how a virtual display shows up in Windows
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Log($m) {
  try {
    Add-Content -Path $Log -Value ('{0} {1}' -f (Get-Date -Format 's'), $m)
    if ((Get-Item $Log).Length -gt 400KB) { Move-Item $Log ($Log + '.old') -Force }
  } catch { }
}

# ---------------------------------------------------------------------------
# One SSH connection through GGGH (runs as its own small process: -Mode tunnel).
# Dials out to GGGH over a WebSocket and joins it to this PC's own SSH server.
# ---------------------------------------------------------------------------
if ($Mode -eq 'tunnel') {
  Log ('ssh tunnel ' + $Sid.Substring(0, 8) + ' starting')
  try {
  Add-Type -ReferencedAssemblies 'System.dll' -TypeDefinition @'
using System;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Threading;
using System.Threading.Tasks;
public static class GgghTunnel {
  public static string Err = "";
  public static string Stage = "start";
  public static int Run(string url, string bearer, string host, int port) {
    ClientWebSocket ws = new ClientWebSocket();
    TcpClient tcp = new TcpClient();
    try {
      ws.Options.SetRequestHeader("Authorization", "Bearer " + bearer);
      ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(15);
      Stage = "opening the connection to GGGH";
      if (!ws.ConnectAsync(new Uri(url), CancellationToken.None).Wait(15000)) { Err = "could not open the connection to GGGH"; return 2; }
      Stage = "connecting to the SSH server";
      tcp.Connect(host, port);
      Stage = "relaying";
      NetworkStream ns = tcp.GetStream();
      Task up = Task.Run(() => {
        byte[] buf = new byte[16384];
        while (ws.State == WebSocketState.Open) {
          WebSocketReceiveResult r = ws.ReceiveAsync(new ArraySegment<byte>(buf), CancellationToken.None).Result;
          if (r.MessageType == WebSocketMessageType.Close) break;
          ns.Write(buf, 0, r.Count);
        }
      });
      Task down = Task.Run(() => {
        byte[] buf = new byte[16384];
        int n;
        while ((n = ns.Read(buf, 0, buf.Length)) > 0) {
          ws.SendAsync(new ArraySegment<byte>(buf, 0, n), WebSocketMessageType.Binary, true, CancellationToken.None).Wait();
        }
      });
      Task.WaitAny(up, down);
      return 0;
    } catch (Exception ex) {
      Err = Stage + ": " + ex.GetBaseException().Message;
      return 3;
    } finally {
      try { tcp.Close(); } catch (Exception) { }
      try { ws.Abort(); } catch (Exception) { }
    }
  }
}
'@
  $cfg0 = Get-Content (Join-Path $Dir 'agent.json') -Raw | ConvertFrom-Json
  $wsUrl = ($cfg0.api -replace '^http', 'ws') + '/local-agent/tunnel/' + $Sid
  $rc = [GgghTunnel]::Run($wsUrl, [string]$cfg0.token, $TargetHost, $Port)
  Log ('ssh tunnel ' + $Sid.Substring(0, 8) + ' to ' + $TargetHost + ':' + $Port + ' ended (code ' + $rc + ') ' + [GgghTunnel]::Err)
  } catch { Log ('ssh tunnel ' + $Sid.Substring(0, 8) + ' FAILED: ' + $_.Exception.Message) }
  exit 0
}

# ---------------------------------------------------------------------------
# Screen (runs in the signed-in user's session: -Mode display)
# ---------------------------------------------------------------------------
if ($Mode -eq 'display') {
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
public struct DispMode {
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
  public short dmSpecVersion; public short dmDriverVersion; public short dmSize; public short dmDriverExtra;
  public int dmFields;
  public int dmPositionX; public int dmPositionY; public int dmDisplayOrientation; public int dmDisplayFixedOutput;
  public short dmColor; public short dmDuplex; public short dmYResolution; public short dmTTOption; public short dmCollate;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
  public short dmLogPixels; public int dmBitsPerPel; public int dmPelsWidth; public int dmPelsHeight;
  public int dmDisplayFlags; public int dmDisplayFrequency;
  public int dmICMMethod; public int dmICMIntent; public int dmMediaType; public int dmDitherType;
  public int dmReserved1; public int dmReserved2; public int dmPanningWidth; public int dmPanningHeight;
}
[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
public struct DispDev {
  public int cb;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
  public int StateFlags;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
  [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
}
public static class Disp {
  [DllImport("user32.dll", CharSet = CharSet.Ansi)] public static extern bool EnumDisplaySettings(string dev, int mode, ref DispMode dm);
  [DllImport("user32.dll", CharSet = CharSet.Ansi)] public static extern int ChangeDisplaySettingsEx(string dev, ref DispMode dm, IntPtr hwnd, int flags, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Ansi, EntryPoint = "ChangeDisplaySettingsExA")] public static extern int Commit(string dev, IntPtr dm, IntPtr hwnd, int flags, IntPtr lp);
  [DllImport("user32.dll", CharSet = CharSet.Ansi)] public static extern bool EnumDisplayDevices(string dev, int i, ref DispDev dd, int flags);
  // Every display that has a monitor on it, found by name (DISPLAY1..max). Asking Windows for "all adapters"
  // (a null device name) fails with error 87 on some PCs, but asking about a named display works everywhere.
  // One line each: name, monitor name, monitor id, monitor state flags (1 = on the desktop now).
  public static string[] Monitors(int max) {
    List<string> r = new List<string>();
    for (int n = 1; n <= max; n++) {
      string name = "\\\\.\\DISPLAY" + n;
      DispDev d = new DispDev();
      d.cb = Marshal.SizeOf(typeof(DispDev));
      if (EnumDisplayDevices(name, 0, ref d, 0)) r.Add(name + "\t" + d.DeviceString + "\t" + d.DeviceID + "\t" + d.StateFlags);
    }
    return r.ToArray();
  }
}
'@
  # PowerShell turns $null into "" for a text argument; Windows wants a real NULL for "the current screen" and for "apply" (it answers -5 / error 87 to ""), hence [NullString]::Value.
  function New-Mode { $dm = New-Object DispMode; $dm.dmSize = [int16][Runtime.InteropServices.Marshal]::SizeOf([type]'DispMode'); return $dm }
  function Get-Current { $dm = New-Mode; [void][Disp]::EnumDisplaySettings([NullString]::Value, -1, [ref]$dm); return $dm }
  function Get-Modes($dev) {
    $list = @(); $i = 0
    while ($true) {
      $dm = New-Mode
      if ($dev) { $got = [Disp]::EnumDisplaySettings($dev, $i, [ref]$dm) } else { $got = [Disp]::EnumDisplaySettings([NullString]::Value, $i, [ref]$dm) }
      if (-not $got) { break }
      if ($dm.dmBitsPerPel -ge 24) { $list += [pscustomobject]@{ w = $dm.dmPelsWidth; h = $dm.dmPelsHeight; f = $dm.dmDisplayFrequency } }
      $i++
    }
    return $list | Sort-Object w, h, f -Unique
  }
  function Apply-Mode($w, $h, $f) {
    $dm = Get-Current
    $dm.dmPelsWidth = $w; $dm.dmPelsHeight = $h; $dm.dmDisplayFrequency = $f
    $dm.dmFields = $dm.dmFields -bor 0x80000 -bor 0x100000 -bor 0x400000
    return [Disp]::ChangeDisplaySettingsEx([NullString]::Value, [ref]$dm, [IntPtr]::Zero, 0, [IntPtr]::Zero)
  }
  function Pick($modes, $w, $h, $fps) {
    $exact = @($modes | Where-Object { $_.w -eq $w -and $_.h -eq $h })
    if ($exact.Count) { return [pscustomobject]@{ mode = ($exact | Sort-Object @{e={[Math]::Abs($_.f - $fps)}}, @{e={-$_.f}} | Select-Object -First 1); exact = $true } }
    $ar = $w / $h
    $same = @($modes | Where-Object { [Math]::Abs(($_.w / $_.h) - $ar) -lt 0.02 })
    if (-not $same.Count) { return $null }
    $up = @($same | Where-Object { $_.w -ge $w })
    $pool = if ($up.Count) { $up | Sort-Object w, @{e={[Math]::Abs($_.f - $fps)}} } else { $same | Sort-Object @{e={-$_.w}}, @{e={[Math]::Abs($_.f - $fps)}} }
    return [pscustomobject]@{ mode = ($pool | Select-Object -First 1); exact = $false }
  }

  # Every display Windows knows of: the real monitors and any virtual one.
  function Get-Screens {
    $list = @()
    foreach ($line in [Disp]::Monitors(32)) {
      $p = $line -split ([string][char]9)
      $dm = New-Mode
      [void][Disp]::EnumDisplaySettings($p[0], -1, [ref]$dm)
      $on = ((([int]$p[3]) -band 1) -ne 0)
      $list += [pscustomobject]@{
        name = $p[0]; desc = $p[1]; devid = $p[2]
        attached = $on; primary = ($on -and $dm.dmPositionX -eq 0 -and $dm.dmPositionY -eq 0)
        x = $dm.dmPositionX; y = $dm.dmPositionY; w = $dm.dmPelsWidth; h = $dm.dmPelsHeight; f = $dm.dmDisplayFrequency
      }
    }
    return $list
  }
  # Place one display (or, with w = h = 0, take it off the desktop). Takes effect at Commit.
  function Set-Dev($name, $x, $y, $w, $h, $f, $extra) {
    $dm = New-Mode
    [void][Disp]::EnumDisplaySettings($name, -1, [ref]$dm)
    $dm.dmPositionX = $x; $dm.dmPositionY = $y; $dm.dmPelsWidth = $w; $dm.dmPelsHeight = $h
    $fields = 0x20 -bor 0x80000 -bor 0x100000
    if ($w -gt 0) { $dm.dmBitsPerPel = 32; $fields = $fields -bor 0x40000 }
    if ($f -gt 0) { $dm.dmDisplayFrequency = $f; $fields = $fields -bor 0x400000 }
    $dm.dmFields = $fields
    return [Disp]::ChangeDisplaySettingsEx($name, [ref]$dm, [IntPtr]::Zero, (0x1 -bor 0x10000000 -bor $extra), [IntPtr]::Zero)
  }
  function Commit-Screens { return [Disp]::Commit([NullString]::Value, [IntPtr]::Zero, [IntPtr]::Zero, 0, [IntPtr]::Zero) }

  $topoPath = Join-Path $DispDir 'topology.json'
  # Headless: the virtual display becomes the only screen, at the receiver's size.
  function Do-Headless($w, $h, $fps) {
    $screens = @(Get-Screens)
    $v = $screens | Where-Object { $_.desc -match $VirtRe -or $_.devid -match 'ROOT.DISPLAY|MttVDD|MTT1337' } | Select-Object -First 1
    if (-not $v) {
      $seen = ''
      foreach ($x in $screens) { $seen += ('{0} [{1}] [{2}] {3}; ' -f $x.name, $x.desc, $x.devid, $(if ($x.attached) { 'on' } else { 'off' })) }
      $sess = -1; try { $sess = [Diagnostics.Process]::GetCurrentProcess().SessionId } catch { }
      return @($false, ('No virtual display found. This helper listed {0} displays (Windows session {1}, user {2}): {3}If one of these is the Virtual Display Driver, send this line to Claude. Otherwise install one from GGGH Settings, Virtual display.' -f @($screens).Count, $sess, $env:USERNAME, $seen))
    }
    $others = @($screens | Where-Object { $_.name -ne $v.name -and $_.attached })
    if (-not (Test-Path $topoPath)) {
      $keep = @($screens | Where-Object { $_.attached } | ForEach-Object { @{ name = $_.name; x = $_.x; y = $_.y; w = $_.w; h = $_.h; f = $_.f; primary = $_.primary } })
      (@{ screens = $keep; virtualName = $v.name; virtualWasAttached = [bool]$v.attached } | ConvertTo-Json -Depth 4 -Compress) | Set-Content $topoPath -Encoding ASCII
    }
    $pick = Pick (Get-Modes $v.name) $w $h $fps
    if (-not $pick) { return @($false, ('The virtual display offers no {0}x{1} mode, or one of the same shape. Add it to the virtual display driver''s resolution list, then try again.' -f $w, $h)) }
    $m = $pick.mode
    $rc = Set-Dev $v.name 0 0 $m.w $m.h $m.f 0x10
    if ($rc -ne 0) { [void](Do-RestoreTopology); return @($false, ('Windows would not use the virtual display at {0}x{1} (code {2}); the screens were left as they were.' -f $m.w, $m.h, $rc)) }
    foreach ($p in $others) { [void](Set-Dev $p.name 0 0 0 0 0 0) }
    $rc = Commit-Screens
    if ($rc -ne 0) { [void](Do-RestoreTopology); return @($false, ('Windows refused the screen change (code {0}); the screens were put back.' -f $rc)) }
    $after = @(Get-Screens | Where-Object { $_.name -eq $v.name -and $_.attached })
    if (-not $after.Count) { [void](Do-RestoreTopology); return @($false, 'The virtual display did not switch on; the screens were put back.') }
    if ($pick.exact) { return @($true, ('Headless: the PC''s own screens are off and the virtual display is {0}x{1} at {2} Hz.' -f $m.w, $m.h, $m.f)) }
    return @($true, ('Headless, but no exact {0}x{1}: the virtual display uses {2}x{3} at {4} Hz.' -f $w, $h, $m.w, $m.h, $m.f))
  }
  # Each mode runs ONE kind of screen. Headless: the virtual display only. Mirror: the PC's own monitor(s) only.
  # If Windows or the driver has switched the other kind back on, take it off again. Sizes are left alone.
  function Do-EnforceScreens($mode) {
    $screens = @(Get-Screens)
    $on = @($screens | Where-Object { $_.attached })
    $isV = { param($x) ($x.desc -match $VirtRe -or $x.devid -match 'ROOT.DISPLAY|MttVDD|MTT1337') }
    $virt = @($on | Where-Object { & $isV $_ })
    $phys = @($on | Where-Object { -not (& $isV $_) })
    if ($mode -eq 'headless') {
      if (-not $virt.Count) { return @($false, 'no virtual display is on, so no screen was switched off') }
      $keep = @($virt | Where-Object { $_.primary })[0]
      if (-not $keep) { $keep = $virt[0] }
      $gone = @($on | Where-Object { $_.name -ne $keep.name })
      if (-not $gone.Count) { return @($true, 'ok') }
      [void](Set-Dev $keep.name 0 0 $keep.w $keep.h $keep.f 0x10)
    } else {
      # Mirror: only when a real monitor is on (a PC with none keeps its virtual display).
      $gone = @($virt)
      if (-not $gone.Count -or -not $phys.Count) { return @($true, 'ok') }
      $pk = @($phys | Where-Object { $_.primary })[0]
      if (-not $pk) { $pk = $phys[0]; [void](Set-Dev $pk.name 0 0 $pk.w $pk.h $pk.f 0x10) }
    }
    foreach ($p in $gone) { [void](Set-Dev $p.name 0 0 0 0 0 0) }
    $rc = Commit-Screens
    if ($rc -ne 0) { return @($false, ('Windows refused to switch the extra screens off (code {0}).' -f $rc)) }
    $names = ($gone | ForEach-Object { '{0} ({1}x{2})' -f $_.desc, $_.w, $_.h }) -join ', '
    return @($true, ($(if ($mode -eq 'headless') { 'Headless' } else { 'Mirror' }) + ': switched off a screen that had come back: ' + $names))
  }
  # Put the real screens back exactly where they were. $null = nothing to put back.
  function Do-RestoreTopology {
    if (-not (Test-Path $topoPath)) { return $null }
    $t = Get-Content $topoPath -Raw | ConvertFrom-Json
    $saved = @($t.screens)
    $order = @($saved | Where-Object { $_.primary }) + @($saved | Where-Object { -not $_.primary })
    foreach ($s in $order) { $x = $(if ($s.primary) { 0x10 } else { 0 }); [void](Set-Dev $s.name ([int]$s.x) ([int]$s.y) ([int]$s.w) ([int]$s.h) ([int]$s.f) $x) }
    if (-not $t.virtualWasAttached) { [void](Set-Dev $t.virtualName 0 0 0 0 0 0) }
    $rc = Commit-Screens
    if ($rc -eq 0) { Remove-Item $topoPath -Force; return @($true, 'The PC''s own screens are back on.') }
    return @($false, ('Windows refused to put the screens back (code {0}).' -f $rc))
  }

  $resultPath = Join-Path $DispDir 'result.json'
  $req = Get-Content (Join-Path $DispDir 'request.json') -Raw | ConvertFrom-Json
  $ok = $false; $msg = ''
  try {
    $orig = Join-Path $DispDir 'original.json'
    if ($req.action -eq 'restore') {
      $parts = @(); $ok = $true
      $tr = Do-RestoreTopology
      if ($tr) { $parts += $tr[1]; if (-not $tr[0]) { $ok = $false } }
      if (Test-Path $orig) {
        $o = Get-Content $orig -Raw | ConvertFrom-Json
        $rc = Apply-Mode ([int]$o.w) ([int]$o.h) ([int]$o.f)
        if ($rc -eq 0) { Remove-Item $orig -Force; $parts += ('Screen put back to {0}x{1} at {2} Hz.' -f $o.w, $o.h, $o.f) } else { $ok = $false; $parts += ('Windows refused to put the screen back (code {0}).' -f $rc) }
      }
      if (-not $parts.Count) { $parts += 'The screen was already as you left it.' }
      $msg = $parts -join ' '
    } elseif ($req.action -eq 'enforce') {
      $r = Do-EnforceScreens ([string]$req.mode)
      $ok = [bool]$r[0]; $msg = [string]$r[1]
    } elseif ($req.action -eq 'headless') {
      $r = Do-Headless ([int]$req.width) ([int]$req.height) ([int]$req.fps)
      $ok = [bool]$r[0]; $msg = [string]$r[1]
    } else {
      $w = [int]$req.width; $h = [int]$req.height; $fps = [int]$req.fps
      $cur = Get-Current
      if ($cur.dmPelsWidth -eq $w -and $cur.dmPelsHeight -eq $h) { $ok = $true; $msg = ('The screen is already {0}x{1}.' -f $w, $h) }
      else {
        $pick = Pick (Get-Modes $null) $w $h $fps
        if (-not $pick) {
          $msg = ('This PC offers no {0}x{1} screen mode, or one of the same shape. Add a custom resolution in the NVIDIA Control Panel (or use a virtual display), then try again.' -f $w, $h)
        } else {
          if (-not (Test-Path $orig)) { (@{ w = $cur.dmPelsWidth; h = $cur.dmPelsHeight; f = $cur.dmDisplayFrequency } | ConvertTo-Json -Compress) | Set-Content $orig -Encoding ASCII }
          $m = $pick.mode
          $rc = Apply-Mode $m.w $m.h $m.f
          if ($rc -eq 0) {
            $ok = $true
            if ($pick.exact) { $msg = ('Screen set to {0}x{1} at {2} Hz.' -f $m.w, $m.h, $m.f) }
            else { $msg = ('No exact {0}x{1}; used the closest mode of the same shape, {2}x{3} at {4} Hz.' -f $w, $h, $m.w, $m.h, $m.f) }
          } else { $msg = ('Windows refused {0}x{1} (code {2}).' -f $m.w, $m.h, $rc) }
        }
      }
    }
  } catch { $msg = ('Screen change failed: {0}' -f $_.Exception.Message) }
  (@{ id = $req.id; ok = $ok; message = $msg } | ConvertTo-Json -Compress) | Set-Content $resultPath -Encoding UTF8
  exit 0
}

# ---------------------------------------------------------------------------
# The agent (SYSTEM, at boot, started by gggh-boot.ps1)
# ---------------------------------------------------------------------------
$cfg = Get-Content (Join-Path $Dir 'agent.json') -Raw | ConvertFrom-Json
$Headers = @{ Authorization = ('Bearer ' + $cfg.token) }
# The streaming hosts on this PC: Sunshine and/or Rubylight. One is ACTIVE (the one GGGH talks to, pairs with and reads).
# Alone, Rubylight uses Sunshine's ports and admin API; installed beside Sunshine ("side by side") it has its own service and
# its own base port (48589 or the next free range), which is read from its settings. With both installed, the marker file
# active-host.txt says which one is on (the host-switch command changes it). Called at start and before each status.
$ActiveHostFile = Join-Path $Dir 'active-host.txt'
$RlPortFile = Join-Path $Dir 'rubylight-port.txt'   # Rubylight's own port, kept while it borrows Sunshine's
$script:InstalledHosts = @('sunshine')
$script:BasePort = 47989
$script:ApiPort = 47990
$script:RubyPort = 0

function Get-ConfPort($conf, $fallback) {
  try {
    foreach ($l in @(Get-Content $conf -ErrorAction Stop)) { if ($l -match '^\s*port\s*=\s*(\d{4,5})\s*$') { return [int]$Matches[1] } }
  } catch { }
  return $fallback
}

function Get-SunshineInfo {
  $exe = Join-Path (Join-Path $env:ProgramFiles 'Sunshine') 'sunshine.exe'
  if (-not (Test-Path $exe) -or -not (Get-Service -Name 'SunshineService' -ErrorAction SilentlyContinue)) { return $null }
  $dir = Join-Path $env:ProgramFiles 'Sunshine'
  return @{ svc = 'SunshineService'; exe = $exe; conf = (Join-Path $dir 'config\sunshine.conf'); log = (Join-Path $dir 'config\sunshine.log'); port = 47989 }
}

function Get-RubylightInfo($otherInstalled) {
  $svc = 'ApolloService'
  try { $svc = [string](Get-ItemProperty 'HKLM:\SOFTWARE\Rubylight' -Name ServiceName -ErrorAction Stop).ServiceName } catch { }
  if (-not $svc) { $svc = 'ApolloService' }
  $exe = Join-Path $env:ProgramFiles 'Rubylight\butterpollo.exe'
  $cfgDir = Join-Path $env:ProgramData 'Butterpollo\config'
  try {
    $cim = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $svc) -ErrorAction Stop
    if ($cim -and $cim.PathName) {
      if ($cim.PathName -match '"?([^"]*)\\butterpollo-service\.exe') { $c = Join-Path $Matches[1] 'butterpollo.exe'; if (Test-Path $c) { $exe = $c } }
      if ($cim.PathName -match '--config-dir\s+"([^"]+)"') { $cfgDir = $Matches[1] } elseif ($cim.PathName -match '--config-dir\s+(\S+)') { $cfgDir = $Matches[1] }
    }
  } catch { }
  if (-not (Test-Path $exe) -or -not (Get-Service -Name $svc -ErrorAction SilentlyContinue)) { return $null }
  $conf = Join-Path $cfgDir 'sunshine.conf'
  $fb = 47989; if ($otherInstalled) { $fb = 48589 }
  return @{ svc = $svc; exe = $exe; conf = $conf; log = (Join-Path $cfgDir 'logs\butterpollo.log'); port = (Get-ConfPort $conf $fb) }
}

function Set-StreamHost {
  $sun = Get-SunshineInfo
  $rl = Get-RubylightInfo ([bool]$sun)
  $inst = @(); if ($sun) { $inst += 'sunshine' }; if ($rl) { $inst += 'rubylight' }
  $script:InstalledHosts = $inst
  $script:RubyPort = $(if ($rl) { [int]$rl.port } else { 0 })
  $pick = 'sunshine'
  if ($inst.Count -eq 2) {
    $m = ''; try { $m = (Get-Content $ActiveHostFile -Raw -ErrorAction Stop).Trim() } catch { }
    if ($m -eq 'rubylight' -or $m -eq 'sunshine') { $pick = $m }
    else {
      # no marker yet: whichever one is running
      try { if ((Get-Service -Name $rl.svc).Status -eq 'Running' -and (Get-Service -Name $sun.svc).Status -ne 'Running') { $pick = 'rubylight' } } catch { }
    }
  } elseif ($rl) { $pick = 'rubylight' }
  if ($pick -eq 'rubylight' -and $rl) {
    $script:StreamHost = 'rubylight'; $script:HostLabel = 'Rubylight'; $script:SunshineService = $rl.svc
    $script:SunshineExe = $rl.exe; $script:SunshineConf = $rl.conf; $script:SunshineLog = $rl.log
    $script:BasePort = [int]$rl.port
  } else {
    $dir = Join-Path $env:ProgramFiles 'Sunshine'
    $script:StreamHost = 'sunshine'; $script:HostLabel = 'Sunshine'; $script:SunshineService = 'SunshineService'
    $script:SunshineExe = Join-Path $dir 'sunshine.exe'
    $script:SunshineConf = Join-Path $dir 'config\sunshine.conf'
    $script:SunshineLog = Join-Path $dir 'config\sunshine.log'
    $script:BasePort = 47989
  }
  $script:ApiPort = $script:BasePort + 1
}
Set-StreamHost
$HighPerf = '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c'
$script:lastBeat = Get-Date

function Post($path, $obj, $timeout) {
  $bytes = [Text.Encoding]::UTF8.GetBytes(($obj | ConvertTo-Json -Depth 9 -Compress))
  return Invoke-RestMethod -Method Post -Uri ($cfg.api + '/local-agent/' + $path) -Headers $Headers -ContentType 'application/json' -Body $bytes -TimeoutSec $timeout
}

# "Still here", from inside long jobs, so the PC does not show as offline meanwhile.
function Beat {
  if (((Get-Date) - $script:lastBeat).TotalSeconds -ge 15) {
    $script:lastBeat = Get-Date
    try { [void](Post 'heartbeat' @{} 10) } catch { }
  }
}

function Hash-Of($path) { try { return (Get-FileHash -Path $path -Algorithm SHA256).Hash.ToLower() } catch { return '' } }

function N($v) {
  $d = 0.0
  if ([double]::TryParse([string]$v, [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$d)) { return $d }
  return $null
}

# One nvidia-smi query; the values in the order asked, or $null when the driver rejects a field.
function Smi($fields) {
  try {
    $o = & nvidia-smi ('--query-gpu=' + $fields) --format=csv,noheader,nounits 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $o) { return $null }
    return @((($o | Select-Object -First 1) -split ',\s*'))
  } catch { return $null }
}

# Encoder / decoder load in percent (nvidia-smi dmon prints: gpu sm mem enc dec ...). Takes about a second.
function Smi-Enc {
  try {
    $o = & nvidia-smi dmon -c 1 -s u 2>$null
    $line = @($o | Where-Object { $_ -and $_.Trim() -notmatch '^#' }) | Select-Object -Last 1
    if (-not $line) { return $null }
    $t = @($line.Trim() -split '\s+')
    if ($t.Count -ge 5) { return @{ enc = (N $t[3]); dec = (N $t[4]) } }
  } catch { }
  return $null
}

function Get-NetInfo {
  $r = @{}
  try {
    $c = Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway -and $_.NetAdapter.Status -eq 'Up' } | Select-Object -First 1
    if ($c) {
      $r.name = $c.InterfaceAlias
      $r.lanIp = @($c.IPv4Address)[0].IPAddress
      $r.gateway = @($c.IPv4DefaultGateway)[0].NextHop
      $r.mac = $c.NetAdapter.MacAddress
      $r.linkMbps = [int]($c.NetAdapter.Speed / 1000000)
      $r.wired = ($c.NetAdapter.PhysicalMediaType -notmatch 'Native 802.11|Wireless')
      $r.desc = $c.NetAdapter.InterfaceDescription
    }
  } catch { }
  return $r
}

function Ping-Gateway($gw, $count) {
  $res = @{ sent = $count; lost = 0; avgMs = 0; maxMs = 0 }
  if (-not $gw) { $res.sent = 0; return $res }
  $p = New-Object Net.NetworkInformation.Ping
  $times = @()
  for ($i = 0; $i -lt $count; $i++) {
    try { $r = $p.Send($gw, 1000); if ($r.Status -eq 'Success') { $times += [int]$r.RoundtripTime } else { $res.lost++ } } catch { $res.lost++ }
    Start-Sleep -Milliseconds 150
  }
  if ($times.Count) { $res.avgMs = [Math]::Round(($times | Measure-Object -Average).Average, 1); $res.maxMs = ($times | Measure-Object -Maximum).Maximum }
  return $res
}

# Slower readings, taken at most every 20 seconds: busiest core, disk latency, GPU programs, ping to the
# streaming device, what Sunshine is streaming, PCIe link. Every part is optional; a failure just leaves it out.
function Last-Match($lines, $pattern) {
  $m = $null
  foreach ($l in $lines) { if ($l -match $pattern) { $m = $Matches[1] } }
  return $m
}

# The game's own frame rate, from Intel's PresentMon (open source; it listens to Windows' own frame events and
# doesn't touch the game). Fetched once, pinned to one version and checksum. Only runs while somebody streams:
# each round records 10 seconds in the background, and the next round reads them, so nothing here waits.
$PmExe = Join-Path $Dir 'PresentMon-2.6.1-x64.exe'
$PmUrl = 'https://github.com/GameTechDev/PresentMon/releases/download/v2.6.1/PresentMon-2.6.1-x64.exe'
$PmSha = '809c339627136cb618b1c702a330045614d90bed42a9a4c74f0d817d8142845a'
$PmCsv = Join-Path $Dir 'frames.csv'
# Programs that draw to the screen but aren't the game.
$PmSkip = '^(dwm|csrss|explorer|sunshine|butterpollo|rubylight|steam|steamwebhelper|chrome|msedge|msedgewebview2|firefox|zen|brave|opera|discord|slack|spotify|teams|ms-teams|search(host|app)|startmenuexperiencehost|shellexperiencehost|shellhost|textinputhost|applicationframehost|systemsettings|lockapp|widgets|taskmgr|windowsterminal|powershell|code|obs64|rtss.*|gamebar.*|nvidia.*|nvcontainer|epicgameslauncher|epicwebhelper|battle\.net|galaxyclient|eadesktop|ealauncher|ubisoftconnect|upc|<.*)(\.exe)?$'

function Ensure-PresentMon {
  # Checked before every run: this service has full rights, so it only ever starts this exact file.
  if ((Hash-Of $PmExe) -eq $PmSha) { return $true }
  if ($script:pmTried -and ((Get-Date) - $script:pmTried).TotalHours -lt 6) { return $false }
  $script:pmTried = Get-Date
  $new = $PmExe + '.new'
  try {
    Invoke-WebRequest -UseBasicParsing -Uri $PmUrl -OutFile $new -TimeoutSec 60
    if ((Hash-Of $new) -ne $PmSha) { throw 'the download does not match its checksum' }
    Move-Item $new $PmExe -Force
    Log 'frame rates: PresentMon 2.6.1 installed'
    return $true
  } catch {
    Remove-Item $new -Force -ErrorAction SilentlyContinue
    Log ('frame rates: could not get PresentMon: ' + $_.Exception.Message)
    return $false
  }
}

# PresentMon's CSV as one game: n name, f average fps, p1 1% low, lo slowest second, ft worst frame (ms), sc stutters a minute.
function Read-Frames($lines) {
  $lines = @($lines)
  if ($lines.Count -lt 30) { return $null }
  $h = @(([string]$lines[0]).Trim() -split ',')
  $ia = -1; $ip = -1; $is = -1; $ib = -1
  for ($i = 0; $i -lt $h.Count; $i++) {
    if ($h[$i] -eq 'Application') { $ia = $i } elseif ($h[$i] -eq 'ProcessID') { $ip = $i } elseif ($h[$i] -eq 'SwapChainAddress') { $is = $i } elseif ($h[$i] -eq 'msBetweenPresents') { $ib = $i }
  }
  if ($ia -lt 0 -or $ip -lt 0 -or $is -lt 0 -or $ib -lt 0) { return $null }
  $by = @{}
  for ($i = 1; $i -lt $lines.Count; $i++) {
    $c = ([string]$lines[$i]) -split ','
    if ($c.Count -le $ib -or $c[$ia] -match $PmSkip) { continue }
    $ms = N $c[$ib]
    if ($null -eq $ms -or $ms -le 0) { continue }
    $k = $c[$ia] + '|' + $c[$ip] + '|' + $c[$is]
    if (-not $by.ContainsKey($k)) { $by[$k] = New-Object 'System.Collections.Generic.List[double]' }
    $by[$k].Add($ms)
  }
  $best = $null
  foreach ($k in @($by.Keys)) { if ($null -eq $best -or $by[$k].Count -gt $by[$best].Count) { $best = $k } }
  if ($null -eq $best -or $by[$best].Count -lt 30) { return $null }
  $t = $by[$best].ToArray()
  $sum = 0.0; $sec = 0.0; $n = 0; $low = $null
  foreach ($v in $t) {
    $sum += $v; $sec += $v; $n++
    if ($sec -ge 1000) { $r = 1000.0 * $n / $sec; if ($null -eq $low -or $r -lt $low) { $low = $r }; $sec = 0.0; $n = 0 }
  }
  $z = $t.Clone(); [Array]::Sort($z)
  $med = $z[[int][Math]::Floor($z.Length / 2)]
  $p99 = $z[[int][Math]::Floor(($z.Length - 1) * 0.99)]
  $st = 0; foreach ($v in $t) { if ($v -gt 2.5 * $med -and $v -gt $med + 8) { $st++ } }
  return @{
    n = (($best -split '\|')[0] -replace '\.exe$', ''); f = [Math]::Round(1000.0 * $t.Length / $sum, 1); p1 = [Math]::Round(1000.0 / $p99, 1)
    lo = $(if ($null -ne $low) { [Math]::Round($low, 1) } else { $null }); ft = [Math]::Round($z[$z.Length - 1], 1); sc = [Math]::Round($st * 60000.0 / $sum, 1)
  }
}

function Get-GameFps($streaming) {
  $out = $null
  if ($script:pm) {
    if (-not $script:pm.HasExited) {
      if (((Get-Date) - $script:pmAt).TotalSeconds -lt 60) { return $script:pmLast }
      try { $script:pm.Kill() } catch { }
    } elseif ($streaming -and (Test-Path $PmCsv)) {
      try { $out = Read-Frames ([IO.File]::ReadAllLines($PmCsv)) } catch { Log ('frame rates: ' + $_.Exception.Message) }
    }
    $script:pm = $null
  }
  $script:pmLast = $out
  if ($streaming -and (Ensure-PresentMon)) {
    Remove-Item $PmCsv -Force -ErrorAction SilentlyContinue
    $a = '--output_file "{0}" --timed 10 --terminate_after_timed --stop_existing_session --session_name GGGH --no_console_stats --no_track_gpu --no_track_input --v1_metrics' -f $PmCsv
    $script:pm = Start-Process -FilePath $PmExe -ArgumentList $a -WindowStyle Hidden -PassThru
    $script:pmAt = Get-Date
  }
  return $out
}

function Get-Extras($streaming) {
  $x = @{}
  try { $gf = Get-GameFps $streaming; if ($gf) { $x.game = $gf } } catch { Log ('frame rates: ' + $_.Exception.Message) }
  if ($streaming) {
    # What can hold the game or the stream back: encoder load, GPU clocks and why they are held down, the screen's refresh rate.
    try { $e = Smi-Enc; if ($e -and $null -ne $e.enc) { $x.encPct = $e.enc } } catch { }
    try { $q = Smi 'clocks.gr,clocks.max.gr'; if ($q -and $q.Count -ge 2) { $x.gpuClock = @((N $q[0]), (N $q[1])) } } catch { }
    try { $q = @(Smi 'clocks_throttle_reasons.active'); if ($q -and [string]$q[0] -match '^0x[0-9a-fA-F]+$') { $x.throttle = [string]$q[0] } } catch { }
    try { $hz = [int](Get-CimInstance Win32_VideoController -ErrorAction Stop | Measure-Object -Property CurrentRefreshRate -Maximum).Maximum; if ($hz -gt 0) { $x.screenHz = $hz } } catch { }
  }
  try {
    $cores = @(Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -ErrorAction Stop | Where-Object { $_.Name -ne '_Total' })
    if ($cores.Count) { $x.cores = $cores.Count; $x.topCore = [int](($cores | Measure-Object -Property PercentProcessorTime -Maximum).Maximum) }
  } catch { }
  try {
    $cs = (Get-Counter -Counter '\PhysicalDisk(_Total)\Avg. Disk sec/Read', '\PhysicalDisk(_Total)\Avg. Disk sec/Write', '\PhysicalDisk(_Total)\Current Disk Queue Length' -ErrorAction Stop).CounterSamples
    if (@($cs).Count -ge 3) { $x.diskLat = @([Math]::Round($cs[0].CookedValue * 1000, 1), [Math]::Round($cs[1].CookedValue * 1000, 1), [int]$cs[2].CookedValue) }
  } catch { }
  try {
    $mem = @{}; $eng = @{}
    foreach ($m in @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -ErrorAction Stop)) {
      if ($m.Name -match '^pid_(\d+)_') { $k = $Matches[1]; if (-not $mem.ContainsKey($k)) { $mem[$k] = 0.0 }; $mem[$k] += [double]$m.DedicatedUsage }
    }
    foreach ($e in @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -ErrorAction Stop)) {
      if ($e.Name -match '^pid_(\d+)_') { $k = $Matches[1]; if (-not $eng.ContainsKey($k) -or $eng[$k] -lt [double]$e.UtilizationPercentage) { $eng[$k] = [double]$e.UtilizationPercentage } }
    }
    $rows = @()
    foreach ($k in @($mem.Keys)) {
      $nm = '?'; try { $nm = (Get-Process -Id ([int]$k) -ErrorAction Stop).ProcessName } catch { }
      $pc = $null; if ($eng.ContainsKey($k)) { $pc = [Math]::Round($eng[$k], 0) }
      $rows += ,@($nm, [int]($mem[$k] / 1MB), $pc)
    }
    if ($rows.Count) { $x.gpuProcs = @($rows | Sort-Object { -$_[1] } | Select-Object -First 4) }
  } catch { }
  try {
    $q = Smi 'pcie.link.gen.current,pcie.link.gen.max,pcie.link.width.current,pcie.link.width.max'
    if ($q -and $q.Count -ge 4) { $x.pcie = @{ lg = (N $q[0]); lx = (N $q[1]); lw = (N $q[2]); lm = (N $q[3]) } }
    $f = @(Smi 'fan.speed'); if ($f) { $fv = N $f[0]; if ($null -ne $fv) { $x.fan = $fv } }
  } catch { }
  try {
    $lines = @(Tail-Lines $SunshineLog 600 120000)
    $b = Last-Match $lines 'Streaming bitrate is (\d+)'
    $st = @{}
    if ($b) { $st.b = [Math]::Round([double]$b / 1e6, 1) }
    $en = Last-Match $lines 'Creating encoder \[([A-Za-z0-9_]+)\]'; if ($en) { $st.e = $en }
    $cd = Last-Match $lines 'Color depth: (\d+)-bit'; if ($cd) { $st.d = $cd }
    $rs = Last-Match $lines '(\d{3,5}x\d{3,5})'; if ($rs) { $st.r = $rs }
    $fr = Last-Match $lines '(?:[Ff]rame ?rate|fps)[^0-9]{0,12}(\d{2,3})'; if ($fr) { $st.f = [int]$fr }
    if ($st.Count) { $x.stream = $st }
  } catch { }
  # The streaming device: seen on Sunshine's ports; ping it a few times while somebody is streaming.
  try {
    $c = @(Get-NetTCPConnection -LocalPort ($BasePort - 5), $BasePort, ($BasePort + 21) -ErrorAction Stop | Where-Object { $_.RemoteAddress -match '^\d{1,3}(\.\d{1,3}){3}$' -and $_.RemoteAddress -notmatch '^(127\.|0\.)' } | Select-Object -First 1)
    if ($c.Count) { $script:clientIp = $c[0].RemoteAddress }
    if (-not $streaming) { $script:clientIp = $null }
    if ($script:clientIp) {
      $p = New-Object Net.NetworkInformation.Ping; $t = @(); $lost = 0
      for ($i = 0; $i -lt 4; $i++) {
        try { $r = $p.Send($script:clientIp, 800); if ($r.Status -eq 'Success') { $t += [double]$r.RoundtripTime } else { $lost++ } } catch { $lost++ }
        Start-Sleep -Milliseconds 150
      }
      if ($t.Count) {
        $avg = ($t | Measure-Object -Average).Average
        $x.rtt = @{ r = [Math]::Round($avg, 1); j = [Math]::Round((($t | ForEach-Object { [Math]::Abs($_ - $avg) } | Measure-Object -Average).Average), 1); l = [Math]::Round(100 * $lost / 4, 0) }
      } else { $x.rtt = @{ o = 1 } }
    }
  } catch { }
  return $x
}

function Get-Status {
  Set-StreamHost
  $s = @{ agentVersion = $AgentVersion; host = $env:COMPUTERNAME; canUpdate = $true; agentSha = (Hash-Of $AgentFile); bootSha = (Hash-Of $BootFile) }
  try {
    $n = Get-NetInfo
    if ($n.lanIp) { $s.lanIp = $n.lanIp; $s.mac = $n.mac; $s.wired = $n.wired; $s.link = ('{0} Mbit/s' -f $n.linkMbps) }
  } catch { }
  try {
    $os = Get-CimInstance Win32_OperatingSystem
    $s.os = $os.Caption
    $s.uptimeHours = [Math]::Round(((Get-Date) - $os.LastBootUpTime).TotalHours, 1)
    $s.ramGb = [Math]::Round($os.TotalVisibleMemorySize / 1MB, 1)
    $s.ramFreeGb = [Math]::Round($os.FreePhysicalMemory / 1MB, 1)
    $s.cpuPercent = [int](Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
  } catch { }
  try {
    $q = & nvidia-smi --query-gpu=name,utilization.gpu,temperature.gpu,encoder.stats.sessionCount,memory.used,memory.total,driver_version,power.draw,power.limit,encoder.stats.averageFps,encoder.stats.averageLatency --format=csv,noheader,nounits 2>$null
    if ($q) {
      $p = @(($q | Select-Object -First 1) -split ',\s*')
      $s.gpu = @{ name = $p[0]; util = [int]$p[1]; tempC = [int]$p[2]; encoders = [int]$p[3]; vramUsedMb = [int]$p[4]; vramTotalMb = [int]$p[5]; driver = $p[6]; powerW = (N $p[7]); powerLimitW = (N $p[8]); encFps = (N $p[9]); encUs = (N $p[10]) }
      $s.streaming = ([int]$p[3] -gt 0)
    }
  } catch { }
  # Network rate since the last status (physical adapters that are up), and the system drive.
  try {
    $ad = @(Get-NetAdapter -Physical -ErrorAction Stop | Where-Object { $_.Status -eq 'Up' } | Get-NetAdapterStatistics -ErrorAction Stop)
    $tx = [double]($ad | Measure-Object -Property SentBytes -Sum).Sum; $rx = [double]($ad | Measure-Object -Property ReceivedBytes -Sum).Sum
    $now = Get-Date
    if ($script:netAt -and ($now - $script:netAt).TotalSeconds -ge 5) {
      $secs = ($now - $script:netAt).TotalSeconds
      if ($tx -ge $script:netTx) { $s.txMbps = [Math]::Round((($tx - $script:netTx) * 8 / 1e6) / $secs, 2) }
      if ($rx -ge $script:netRx) { $s.rxMbps = [Math]::Round((($rx - $script:netRx) * 8 / 1e6) / $secs, 2) }
    }
    $s.txGb = [Math]::Round($tx / 1GB, 3)
    $er = [double](($ad | Measure-Object -Property OutboundPacketErrors, ReceivedPacketErrors -Sum | Measure-Object -Property Sum -Sum).Sum)
    $dr2 = [double](($ad | Measure-Object -Property OutboundDiscardedPackets, ReceivedDiscardedPackets -Sum | Measure-Object -Property Sum -Sum).Sum)
    if ($null -ne $script:netErrPrev -and $er -ge $script:netErrPrev -and $dr2 -ge $script:netDropPrev) { $s.netErr = @([int]($er - $script:netErrPrev), [int]($dr2 - $script:netDropPrev), 0) }
    $script:netErrPrev = $er; $script:netDropPrev = $dr2
    if (-not $script:netAt -or ($now - $script:netAt).TotalSeconds -ge 5) { $script:netAt = $now; $script:netTx = $tx; $script:netRx = $rx }
  } catch { }
  try { $dr = Get-PSDrive -Name ($env:SystemDrive.TrimEnd(':')) -ErrorAction Stop; $s.diskUsedGb = [Math]::Round($dr.Used / 1GB, 0); $s.diskTotalGb = [Math]::Round(($dr.Used + $dr.Free) / 1GB, 0) } catch { }
  $s.ssh = Get-SshInfo
  # The internet address this PC's connection shows to the world (asked of an outside service, every 10 minutes).
  if (-not $script:ipAt -or ((Get-Date) - $script:ipAt).TotalMinutes -ge 10) {
    try { $script:myIp = ([string](Invoke-RestMethod -Uri 'https://api.ipify.org' -TimeoutSec 5)).Trim() } catch { }
    $script:ipAt = Get-Date
  }
  if ($script:myIp -match '^\d{1,3}(\.\d{1,3}){3}$') { $s.myIp = $script:myIp }
  try {
    $s.away = @{ upnp = ''; webUi = ''; profile = '' }
    if (Test-Path $SunshineConf) {
      foreach ($l in @(Get-Content $SunshineConf -ErrorAction SilentlyContinue)) {
        if ($l -match '^\s*upnp\s*=\s*(\S+)') { $s.away.upnp = $Matches[1] }
        if ($l -match '^\s*origin_web_ui_allowed\s*=\s*(\S+)') { $s.away.webUi = $Matches[1] }
      }
    }
    $np = @(Get-NetConnectionProfile -ErrorAction Stop | Where-Object { $_.IPv4Connectivity -ne 'Disconnected' } | Select-Object -First 1)
    if ($np.Count) { $s.away.profile = [string]$np[0].NetworkCategory }
  } catch { }
  $vi = Get-VirtualInfo
  $s.display = @{ mode = $(if (Test-Path $HeadlessFile) { 'headless' } else { 'mirror' }); virtual = [bool]$vi.virtual; virtualState = [string]$vi.state; seen = @($vi.seen) }
  try { $sv = Get-Service -Name $SunshineService -ErrorAction Stop; $s.sunshine = $sv.Status.ToString() } catch { $s.sunshine = 'NotInstalled' }
  $s.streamHost = $StreamHost
  $s.hosts = @{ installed = @($InstalledHosts); active = $StreamHost; sunshinePort = 47989; rubylightPort = $RubyPort }
  try {
    if (-not $script:extrasAt -or ((Get-Date) - $script:extrasAt).TotalSeconds -ge 20) {
      $script:extras = Get-Extras ($s.streaming -eq $true)
      $script:extrasAt = Get-Date
    }
    foreach ($k in @($script:extras.Keys)) { $s[$k] = $script:extras[$k] }
  } catch { }
  return $s
}

function Report($id, $ok, $msg) {
  try { [void](Post 'result' @{ id = $id; ok = $ok; message = $msg } 20) } catch { Log ('could not report a result: ' + $_.Exception.Message) }
}

function Send-Report($commandId, $kind, $data) {
  $r = Post 'report' @{ commandId = $commandId; kind = $kind; data = $data } 60
  return $r.id
}

# Never send anything that looks like a secret.
function Scrub($line) {
  if ([string]$line -match '(?i)(password|passwd|secret|token|authorization|cookie|api[_-]?key)') { return '[line hidden: looks like a secret]' }
  return [string]$line
}

function Tail-Lines($path, $n, $maxChars) {
  if (-not (Test-Path $path)) { return @() }
  $lines = @(Get-Content -Path $path -Tail $n -ErrorAction SilentlyContinue | ForEach-Object { Scrub $_ })
  $total = 0; $keep = New-Object System.Collections.ArrayList
  for ($i = $lines.Count - 1; $i -ge 0; $i--) {
    $total += $lines[$i].Length + 1
    if ($total -gt $maxChars) { break }
    [void]$keep.Insert(0, $lines[$i])
  }
  return @($keep)
}

# ---------------------------------------------------------------------------
# Diagnose: one snapshot of everything that matters for streaming
# ---------------------------------------------------------------------------
function Do-Diagnose($c) {
  $d = @{ at = (Get-Date).ToUniversalTime().ToString('s') + 'Z'; agentVersion = $AgentVersion }
  try { $os = Get-CimInstance Win32_OperatingSystem; $d.os = @{ caption = $os.Caption; build = $os.BuildNumber; uptimeHours = [Math]::Round(((Get-Date) - $os.LastBootUpTime).TotalHours, 1) }; $d.ram = @{ totalGb = [Math]::Round($os.TotalVisibleMemorySize / 1MB, 1); freeGb = [Math]::Round($os.FreePhysicalMemory / 1MB, 1) } } catch { }
  try { $cp = Get-CimInstance Win32_Processor | Select-Object -First 1; $d.cpu = @{ name = $cp.Name.Trim(); cores = $cp.NumberOfCores; threads = $cp.NumberOfLogicalProcessors; percent = [int]$cp.LoadPercentage } } catch { }
  try {
    $line = (& powercfg /getactivescheme) | Out-String
    $guid = ''; if ($line -match '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})') { $guid = $Matches[1].ToLower() }
    $nm = ''; if ($line -match '\(([^)]+)\)') { $nm = $Matches[1] }
    $d.power = @{ active = $nm; guid = $guid }
  } catch { }
  try { $d.hags = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\GraphicsDrivers' -Name HwSchMode -ErrorAction Stop).HwSchMode } catch { }
  # Network
  $n = Get-NetInfo
  if ($n.name) {
    $nic = @{ name = $n.name; desc = $n.desc; linkMbps = $n.linkMbps; wired = $n.wired }
    try { $st = Get-NetAdapterStatistics -Name $n.name; $nic.stats = @{ rxDiscard = [int64]$st.ReceivedDiscardedPackets; rxErr = [int64]$st.ReceivedPacketErrors; txDiscard = [int64]$st.OutboundDiscardedPackets; txErr = [int64]$st.OutboundPacketErrors } } catch { }
    try { $nic.adv = @(Get-NetAdapterAdvancedProperty -Name $n.name -ErrorAction Stop | Where-Object { $_.DisplayName -match 'Energy|Green|Interrupt|Flow|Speed|Jumbo|Wake' } | ForEach-Object { @{ n = $_.DisplayName; v = [string]$_.DisplayValue } }) } catch { }
    $d.nic = $nic
    $d.gateway = Ping-Gateway $n.gateway 12
  }
  # GPU
  $f = 'name,driver_version,pstate,clocks.sm,clocks.max.sm,clocks.mem,clocks.max.mem,power.draw,power.limit,temperature.gpu,utilization.gpu,utilization.memory,pcie.link.gen.current,pcie.link.width.current,memory.used,memory.total,encoder.stats.sessionCount,encoder.stats.averageFps,encoder.stats.averageLatency'
  $p = Smi ($f + ',clocks_throttle_reasons.active')
  $hasThrottle = $true
  if (-not $p) { $p = Smi $f; $hasThrottle = $false }
  if ($p) {
    $d.gpu = @{ name = $p[0]; driver = $p[1]; pstate = $p[2]; smClock = (N $p[3]); smClockMax = (N $p[4]); memClock = (N $p[5]); memClockMax = (N $p[6]); powerW = (N $p[7]); powerLimitW = (N $p[8]); tempC = (N $p[9]); util = (N $p[10]); utilMem = (N $p[11]); pcieGen = (N $p[12]); pcieWidth = (N $p[13]); vramUsedMb = (N $p[14]); vramTotalMb = (N $p[15]); encSessions = (N $p[16]); encFps = (N $p[17]); encLatencyMs = (N $p[18]) }
    if ($hasThrottle) { $d.gpu.throttle = $p[19] }
    $e = Smi-Enc; if ($e) { $d.gpu.utilEnc = $e.enc; $d.gpu.utilDec = $e.dec }
  }
  # Screens
  try { $d.pnpDisplay = @(Get-PnpDevice -Class Display -ErrorAction Stop | ForEach-Object { @{ name = $_.FriendlyName; id = $_.InstanceId; status = [string]$_.Status } }) } catch { }
  try { $d.displays = @(Get-CimInstance Win32_VideoController | Where-Object { $_.CurrentHorizontalResolution } | ForEach-Object { @{ name = $_.Name; w = [int]$_.CurrentHorizontalResolution; h = [int]$_.CurrentVerticalResolution; hz = [int]$_.CurrentRefreshRate } }) } catch { }
  try { $d.monitors = @(Get-CimInstance -Namespace 'root\wmi' -ClassName WmiMonitorBasicDisplayParams -ErrorAction Stop).Count } catch { }
  # Sunshine
  $sun = @{}
  try { if (Test-Path $SunshineExe) { $sun.version = [string](& $SunshineExe --version 2>&1 | Select-Object -First 1) } } catch { }
  $sun.host = $StreamHost
  try { $sv = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $SunshineService); if ($sv) { $sun.service = $sv.State; $sun.startType = $sv.StartMode; $sun.account = $sv.StartName } else { $sun.service = 'NotInstalled' } } catch { }
  if (Test-Path $SunshineConf) { $sun.config = @(Get-Content $SunshineConf -ErrorAction SilentlyContinue | Where-Object { $_.Trim() -and $_.Trim() -notmatch '^#' } | ForEach-Object { Scrub $_ }) }
  $sun.logTail = Tail-Lines $SunshineLog 250 60000
  $d.sunshine = $sun
  # Programs
  try {
    $pp = @(Get-CimInstance Win32_PerfFormattedData_PerfProc_Process | Where-Object { $_.Name -ne '_Total' -and $_.Name -ne 'Idle' } | Sort-Object PercentProcessorTime -Descending | Select-Object -First 8)
    $d.procs = @($pp | ForEach-Object { @{ name = ($_.Name -replace '#\d+$', ''); cpu = [int]$_.PercentProcessorTime; memMb = [int]($_.WorkingSetPrivate / 1MB) } })
  } catch { }
  try {
    $watch = @('nvsphelper64', 'nvcontainer', 'nvidia share', 'gamebar', 'gamebarpresencewriter', 'obs64', 'discord', 'rtss')
    $d.overlays = @(Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $_.ProcessName.ToLower() } | Where-Object { $watch -contains $_ } | Sort-Object -Unique)
  } catch { }
  # Windows errors from the last day (graphics, hardware, hangs)
  try {
    $ev = @(Get-WinEvent -FilterHashtable @{ LogName = @('System', 'Application'); Level = @(1, 2); StartTime = (Get-Date).AddHours(-24) } -MaxEvents 300 -ErrorAction Stop)
    $d.events = @($ev | Group-Object { '{0}|{1}' -f $_.ProviderName, $_.Id } | Sort-Object Count -Descending | Select-Object -First 10 | ForEach-Object { @{ provider = $_.Group[0].ProviderName; id = $_.Group[0].Id; count = $_.Count; sample = (([string]$_.Group[0].Message) -replace '\s+', ' ').Trim() } })
  } catch { $d.events = @() }
  $id = Send-Report $c.id 'diagnose' $d
  return @($true, 'Diagnostics collected. Open the Diagnose tab to read them.')
}

# ---------------------------------------------------------------------------
# Record: per-second samples while you stream, sent live and saved
# ---------------------------------------------------------------------------
function Do-Record($c) {
  $sec = [int]$c.args.seconds
  $n = Get-NetInfo
  $gw = $n.gateway
  $ping = $null; if ($gw) { $ping = New-Object Net.NetworkInformation.Ping }
  $S = @{ gpuUtil = @(); encUtil = @(); smClock = @(); powerW = @(); tempC = @(); cpu = @(); rxMbps = @(); txMbps = @(); pingMs = @(); streaming = @() }
  $throttle = @{}; $lost = 0; $smMax = $null; $batch = @(); $prev = $null; $prevAt = $null
  $fields = 'utilization.gpu,clocks.sm,power.draw,temperature.gpu,encoder.stats.sessionCount,clocks.max.sm,clocks_throttle_reasons.active'
  $hasThrottle = $true
  for ($i = 0; $i -lt $sec; $i++) {
    $tick = Get-Date
    $x = @{}
    $p = Smi $fields
    if (-not $p -and $hasThrottle) { $hasThrottle = $false; $fields = 'utilization.gpu,clocks.sm,power.draw,temperature.gpu,encoder.stats.sessionCount,clocks.max.sm'; $p = Smi $fields }
    if ($p) {
      $x.gpuUtil = N $p[0]; $x.smClock = N $p[1]; $x.powerW = N $p[2]; $x.tempC = N $p[3]
      $x.streaming = $(if ((N $p[4]) -gt 0) { 1 } else { 0 })
      if ($null -eq $smMax) { $smMax = N $p[5] }
      if ($hasThrottle -and $p.Count -gt 6) { $throttle[$p[6]] = $true }
    }
    $e = Smi-Enc; if ($e) { $x.encUtil = $e.enc }
    try { $x.cpu = [int](Get-CimInstance Win32_PerfFormattedData_PerfOS_Processor -Filter "Name='_Total'").PercentProcessorTime } catch { }
    try {
      $st = Get-NetAdapterStatistics -Name $n.name; $now = Get-Date
      if ($prev) { $dt = ($now - $prevAt).TotalSeconds; if ($dt -gt 0) { $x.rxMbps = [Math]::Round((($st.ReceivedBytes - $prev.ReceivedBytes) * 8 / 1000000) / $dt, 1); $x.txMbps = [Math]::Round((($st.SentBytes - $prev.SentBytes) * 8 / 1000000) / $dt, 1) } }
      $prev = $st; $prevAt = $now
    } catch { }
    if ($ping) { try { $r = $ping.Send($gw, 800); if ($r.Status -eq 'Success') { $x.pingMs = [int]$r.RoundtripTime } else { $lost++ } } catch { $lost++ } }
    foreach ($k in @($S.Keys)) { if ($null -ne $x[$k]) { $S[$k] += $x[$k] } }   # a copy of the keys: a hashtable can't be changed while it is walked
    $x.t = $i
    $batch += $x
    if ($batch.Count -ge 2) { try { [void](Post 'live' @{ samples = $batch } 10) } catch { }; $batch = @() }
    $script:lastBeat = Get-Date
    $left = 1000 - ((Get-Date) - $tick).TotalMilliseconds
    if ($left -gt 0) { Start-Sleep -Milliseconds ([int]$left) }
  }
  if ($batch.Count) { try { [void](Post 'live' @{ samples = $batch } 10) } catch { } }
  $data = @{ at = (Get-Date).ToUniversalTime().ToString('s') + 'Z'; seconds = $sec; series = $S; throttle = @($throttle.Keys); smClockMax = $smMax; pingLost = $lost; nic = $n.name }
  [void](Send-Report $c.id 'record' $data)
  return @($true, ('Recorded {0} seconds. Open the Diagnose tab to read the result.' -f $sec))
}

function Do-Logs($c) {
  $n = [int]$c.args.lines
  $d = @{ at = (Get-Date).ToUniversalTime().ToString('s') + 'Z'; sunshine = (Tail-Lines $SunshineLog $n 150000); agent = (Tail-Lines $Log 200 30000) }
  [void](Send-Report $c.id 'logs' $d)
  return @($true, ('Collected {0} Sunshine log lines and the agent log.' -f @($d.sunshine).Count))
}

# ---------------------------------------------------------------------------
# Tuning actions (each reversible, each logged by GGGH)
# ---------------------------------------------------------------------------
function Do-PowerPlan($plan) {
  $prevFile = Join-Path $Dir 'power-prev.txt'
  $cur = ''; if (((& powercfg /getactivescheme) | Out-String) -match '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})') { $cur = $Matches[1].ToLower() }
  if ($plan -eq 'restore') {
    $back = '381b4222-f694-41f0-9685-ff5bb260df2e'
    if (Test-Path $prevFile) { $back = (Get-Content $prevFile -Raw).Trim() }
    & powercfg /setactive $back | Out-Null
    return @(($LASTEXITCODE -eq 0), ('Power plan put back ({0}).' -f $back))
  }
  if ($cur -eq $HighPerf) { return @($true, 'The power plan is already High performance.') }
  if ($cur) { Set-Content -Path $prevFile -Value $cur -Encoding ASCII }
  & powercfg /setactive $HighPerf 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) {
    $dup = (& powercfg -duplicatescheme $HighPerf) | Out-String
    if ($dup -match '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})') { & powercfg /setactive $Matches[1] | Out-Null }
  }
  return @(($LASTEXITCODE -eq 0), 'Power plan set to High performance. Use "Put it back" to undo.')
}

function Do-GpuClocks($action) {
  if ($action -eq 'reset') { $o = (& nvidia-smi -rgc 2>&1) | Out-String; return @(($LASTEXITCODE -eq 0), ('GPU clocks unlocked. ' + $o.Trim())) }
  $p = @(Smi 'clocks.max.sm')
  if (-not $p.Count) { return @($false, 'Could not read the GPU maximum clock.') }
  $max = [int](N $p[0]); $min = [int]($max * 0.85)
  $o = (& nvidia-smi -lgc ('{0},{1}' -f $min, $max) 2>&1) | Out-String
  return @(($LASTEXITCODE -eq 0), ('GPU clocks locked to {0}-{1} MHz until the PC restarts (or you unlock them). {2}' -f $min, $max, $o.Trim()))
}

function Do-SunshineConfig($key, $value, $noRestart) {
  if (-not (Test-Path $SunshineConf)) { return @($false, ('{0} config file not found.' -f $HostLabel)) }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  Copy-Item $SunshineConf ($SunshineConf + '.gggh-' + $stamp) -Force
  Get-ChildItem -Path ($SunshineConf + '.gggh-*') | Sort-Object Name -Descending | Select-Object -Skip 5 | Remove-Item -Force -ErrorAction SilentlyContinue
  $lines = @(Get-Content $SunshineConf -ErrorAction SilentlyContinue)
  $out = @(); $found = $false
  foreach ($l in $lines) {
    if ($l -match ('^\s*' + [regex]::Escape($key) + '\s*=')) { if (-not $found) { $out += ('{0} = {1}' -f $key, $value); $found = $true } } else { $out += $l }
  }
  if (-not $found) { $out += ('{0} = {1}' -f $key, $value) }
  [IO.File]::WriteAllLines($SunshineConf, [string[]]$out, (New-Object Text.UTF8Encoding $false))
  if (-not $noRestart) { Restart-Service -Name $SunshineService -Force }
  return @($true, ('{2} setting {0} = {1} saved and {2} restarted. The previous config is kept; "Restore previous config" undoes it.' -f $key, $value, $HostLabel))
}

function Do-SunshineConfigRestore {
  $b = Get-ChildItem -Path ($SunshineConf + '.gggh-*') -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -First 1
  if (-not $b) { return @($false, ('There is no earlier {0} config saved by GGGH.' -f $HostLabel)) }
  Copy-Item $b.FullName $SunshineConf -Force
  Remove-Item $b.FullName -Force
  Restart-Service -Name $SunshineService -Force
  return @($true, ('The previous {0} config is back and {0} restarted.' -f $HostLabel))
}

# ---------------------------------------------------------------------------
# Mirror mode streams the PC's real monitor. With a virtual display also attached, the host would otherwise pick one
# by itself (often the virtual one, at its own odd size), so the agent sets the host's output_name to the real monitor.
# Only when nobody is streaming (a change restarts the host), and never over a value somebody set by hand.
# ---------------------------------------------------------------------------
$OutNameFile = Join-Path $Dir 'output-name.json'
$NotPhysicalRe = 'VDD|MTT|Virtual|IddSample|Indirect|Parsec'
$script:lastOutSync = [datetime]::MinValue

function Get-ConfValue($key) {
  if (-not (Test-Path $SunshineConf)) { return '' }
  foreach ($l in @(Get-Content $SunshineConf -ErrorAction SilentlyContinue)) {
    if ($l -match ('^\s*' + [regex]::Escape($key) + '\s*=\s*(.*?)\s*$')) { return [string]$Matches[1] }
  }
  return ''
}

# The host lists the displays it can see at start ("Currently available display devices:" and a JSON array). Newest list wins.
function Get-PhysicalDeviceId {
  if (-not (Test-Path $SunshineLog)) { return $null }
  $txt = [string]::Join([Environment]::NewLine, @(Get-Content -Path $SunshineLog -Tail 6000 -ErrorAction SilentlyContinue))
  $at = $txt.LastIndexOf('Currently available display devices:')
  if ($at -lt 0) { return $null }
  $start = $txt.IndexOf('[', $at)
  if ($start -lt 0) { return $null }
  $depth = 0; $end = -1
  $stop = [Math]::Min($txt.Length, $start + 60000)
  for ($i = $start; $i -lt $stop; $i++) {
    $ch = $txt[$i]
    if ($ch -eq '[') { $depth++ } elseif ($ch -eq ']') { $depth--; if ($depth -eq 0) { $end = $i; break } }
  }
  if ($end -lt 0) { return $null }
  $devs = @()
  try { $devs = @($txt.Substring($start, $end - $start + 1) | ConvertFrom-Json) } catch { return $null }
  $phys = @($devs | Where-Object { $_.device_id -and $_.info -and (([string]$_.friendly_name + ' ' + [string]$_.edid.manufacturer_id) -notmatch $NotPhysicalRe) })
  if (-not $phys.Count) { return $null }
  $pri = @($phys | Where-Object { $_.info.primary })
  if ($pri.Count) { return [string]$pri[0].device_id }
  $best = @($phys | Sort-Object { [int]$_.info.resolution.width * [int]$_.info.resolution.height } -Descending)[0]
  return [string]$best.device_id
}

function Remove-ConfKey($key) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  Copy-Item $SunshineConf ($SunshineConf + '.gggh-' + $stamp) -Force
  $out = @(Get-Content $SunshineConf -ErrorAction SilentlyContinue | Where-Object { $_ -notmatch ('^\s*' + [regex]::Escape($key) + '\s*=') })
  [IO.File]::WriteAllLines($SunshineConf, [string[]]$out, (New-Object Text.UTF8Encoding $false))
}

function Sync-OutputName($st) {
  if (-not $st -or -not $st.gpu -or $st.streaming) { return }
  if (((Get-Date) - $script:lastOutSync).TotalMinutes -lt 3) { return }
  $script:lastOutSync = Get-Date
  if (-not (Test-Path $SunshineConf)) { return }
  $cur = Get-ConfValue 'output_name'
  $mine = ''
  if (Test-Path $OutNameFile) { try { $mine = [string](Get-Content $OutNameFile -Raw | ConvertFrom-Json).value } catch { } }
  if ($cur -and $cur -ne $mine) { return }
  if (Test-Path $HeadlessFile) {
    if ($cur) {
      Remove-ConfKey 'output_name'
      Remove-Item $OutNameFile -Force -ErrorAction SilentlyContinue
      Restart-Service -Name $SunshineService -Force
      Log ('headless: cleared output_name so ' + $HostLabel + ' uses the virtual display')
    }
    return
  }
  $id = Get-PhysicalDeviceId
  if (-not $id -or $cur -eq $id) { return }
  $r = Do-SunshineConfig 'output_name' $id $false
  if ($r[0]) {
    (@{ value = $id } | ConvertTo-Json -Compress) | Set-Content $OutNameFile -Encoding ASCII
    Log ('mirror: ' + $HostLabel + ' now streams the PC''s own monitor (output_name ' + $id + ')')
  } else { Log ('mirror: could not set output_name: ' + [string]$r[1]) }
}

# Switch the active streaming host (both are installed). The other one is stopped and set to start by hand, so only one answers
# on this PC; if the new one does not come up, the old one is started again. Refuses during a stream unless force is set.
function Wait-Service($name, $want, $secs) {
  for ($i = 0; $i -lt ($secs * 2); $i++) {
    try { if ((Get-Service -Name $name -ErrorAction Stop).Status.ToString() -eq $want) { return $true } } catch { }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

# Only one host runs at a time, so Rubylight takes over Sunshine's ports while it is the active host: the router and firewall
# forwards set up for Sunshine then serve Rubylight too, and nothing more has to be opened. Its own port is put back when you switch away.
function Set-ConfPort($conf, $port) {
  $out = @(); $done = $false
  foreach ($l in @(Get-Content $conf -ErrorAction SilentlyContinue)) {
    if ($l -match '^\s*port\s*=') { if (-not $done) { $out += ('port = ' + $port); $done = $true } } else { $out += $l }
  }
  if (-not $done) { $out += ('port = ' + $port) }
  try { Copy-Item $conf ($conf + '.gggh-' + (Get-Date -Format 'yyyyMMdd-HHmmss')) -Force } catch { }
  [IO.File]::WriteAllLines($conf, [string[]]$out, (New-Object Text.UTF8Encoding $false))
}
function Rl-Borrow($rl, $sun) {
  if (-not (Test-Path $rl.conf)) { return }
  $own = Get-ConfPort $rl.conf 0
  if ($own -and $own -ne [int]$sun.port) { [string]$own | Set-Content $RlPortFile -Encoding ASCII }
  Set-ConfPort $rl.conf ([int]$sun.port)
  try {
    if (-not (Get-NetFirewallRule -DisplayName 'GGGH Rubylight' -ErrorAction SilentlyContinue)) {
      New-NetFirewallRule -DisplayName 'GGGH Rubylight' -Direction Inbound -Action Allow -Program $rl.exe -Profile Any | Out-Null
    }
  } catch { Log ('firewall rule for Rubylight: ' + $_.Exception.Message) }
}
function Rl-Return($rl) {
  if (-not (Test-Path $RlPortFile)) { return }
  $own = 0; try { $own = [int]((Get-Content $RlPortFile -Raw).Trim()) } catch { }
  if ($own -ge 1024 -and (Test-Path $rl.conf)) { Set-ConfPort $rl.conf $own }
  Remove-Item $RlPortFile -Force -ErrorAction SilentlyContinue
}

function Do-HostSwitch($target, $force) {
  if ($target -ne 'sunshine' -and $target -ne 'rubylight') { return @($false, 'The host to switch to is sunshine or rubylight.') }
  $sun = Get-SunshineInfo
  $rl = Get-RubylightInfo ([bool]$sun)
  if (-not $sun -or -not $rl) { return @($false, 'Only one streaming host is installed on this PC, so there is nothing to switch to. Install the other one beside it first.') }
  $name = $(if ($target -eq 'rubylight') { 'Rubylight' } else { 'Sunshine' })
  $new = $(if ($target -eq 'rubylight') { $rl } else { $sun })
  $old = $(if ($target -eq 'rubylight') { $sun } else { $rl })
  $oldName = $(if ($target -eq 'rubylight') { 'Sunshine' } else { 'Rubylight' })
  $newRunning = $false; $oldRunning = $false
  try { $newRunning = ((Get-Service -Name $new.svc).Status.ToString() -eq 'Running'); $oldRunning = ((Get-Service -Name $old.svc).Status.ToString() -eq 'Running') } catch { }
  if ($StreamHost -eq $target -and $newRunning -and -not $oldRunning) { return @($true, ('{0} is already the active host.' -f $name)) }
  if (-not $force) {
    $e = @(Smi 'encoder.stats.sessionCount')   # @() keeps a single value an array
    if ($e.Count -and [int](N $e[0]) -gt 0) { return @($false, 'Someone is streaming from this PC. Switching ends the stream: switch again when it is over, or confirm that you want to end it.') }
  }
  try {
    Set-Service -Name $old.svc -StartupType Manual
    Stop-Service -Name $old.svc -Force -ErrorAction SilentlyContinue
    [void](Wait-Service $old.svc 'Stopped' 25)
    if ($target -eq 'rubylight') { Rl-Borrow $new $sun } else { Rl-Return $old }
    Set-Service -Name $new.svc -StartupType Automatic
    Start-Service -Name $new.svc
    if (-not (Wait-Service $new.svc 'Running' 40)) { throw ('{0} did not start.' -f $name) }
  } catch {
    $why = $_.Exception.Message
    try {
      if ($target -eq 'rubylight') { Rl-Return $new } else { Rl-Borrow $old $sun }
      Set-Service -Name $old.svc -StartupType Automatic; Start-Service -Name $old.svc -ErrorAction SilentlyContinue; Set-Service -Name $new.svc -StartupType Manual
    } catch { }
    return @($false, ('Could not switch to {0} ({1}). {2} was started again.' -f $name, $why, $oldName))
  }
  $target | Set-Content $ActiveHostFile -Encoding ASCII
  Set-StreamHost
  $script:lastOutSync = [datetime]::MinValue
  $answers = $false
  for ($i = 0; $i -lt 20; $i++) {
    Beat
    try { $r = Sunshine-Api 'GET' '/api/configLocale' $null; if (([string]$r -split '\|')[-1] -match '^(200|401)$') { $answers = $true; break } } catch { }
    Start-Sleep -Seconds 1
  }
  $msg = ('{0} is now the active streaming host; {1} is stopped (it starts only when you switch back).' -f $name, $oldName)
  if ($target -eq 'rubylight' -and $script:BasePort -ne 47989) {
    $lan = ''; try { $lan = [string](Get-NetInfo).lanIp } catch { }
    $msg += (' Rubylight uses its own port: in Nightjar or Moonlight add this PC as {0}:{1}.' -f $lan, $script:BasePort)
  }
  if (-not $answers) { $msg += (' ({0} was slow to answer; give it a minute.)' -f $name) }
  return @($true, $msg)
}

# Curl.exe (in every Windows 11) talks to Sunshine's self-signed HTTPS; the login goes in on stdin, not the command line.
function Sunshine-Api($method, $path, $bodyFile) {
  $lu = [string]$cfg.sunshineUser; $lp = [string]$cfg.sunshinePassword
  if ($StreamHost -eq 'rubylight' -and $cfg.rubylightPassword) { $lu = [string]$cfg.rubylightUser; $lp = [string]$cfg.rubylightPassword }
  $conf = 'user = "{0}:{1}"' -f $lu, $lp
  $args2 = @('-sk', '-m', '10', '-K', '-', '-X', $method, '-w', '|%{http_code}')
  if ($bodyFile) { $args2 += @('-H', 'Content-Type: application/json', '--data-binary', ('@' + $bodyFile)) }
  $args2 += ('https://localhost:' + $ApiPort + $path)
  return ($conf | & curl.exe @args2)
}

# Rubylight's login is the agent's own: if the saved one is gone or Rubylight refuses it (a reinstall rewrote agent.json), make a new
# one with Rubylight's own command line, save it and restart Rubylight so it takes effect.
function Reset-RubylightLogin {
  $sun = Get-SunshineInfo
  $rl = Get-RubylightInfo ([bool]$sun)
  if (-not $rl) { return $false }
  $b = New-Object byte[] 18; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
  $pw = [Convert]::ToBase64String($b).Replace('+', 'x').Replace('/', 'y').Replace('=', '')
  try { & $rl.exe '--config-dir' (Split-Path $rl.conf -Parent) '--creds' 'gggh' $pw | Out-Null } catch { Log ('rubylight login reset failed: ' + $_.Exception.Message); return $false }
  $cfg | Add-Member -NotePropertyName rubylightUser -NotePropertyValue 'gggh' -Force
  $cfg | Add-Member -NotePropertyName rubylightPassword -NotePropertyValue $pw -Force
  ($cfg | ConvertTo-Json -Compress) | Set-Content (Join-Path $Dir 'agent.json') -Encoding ASCII
  try { Restart-Service -Name $rl.svc -Force -ErrorAction Stop; [void](Wait-Service $rl.svc 'Running' 40) } catch { Log ('rubylight restart after the login reset: ' + $_.Exception.Message) }
  Start-Sleep -Seconds 6
  Log 'rubylight: made a new login for the agent'
  return $true
}

# Keep Rubylight on its latest release, with Rubylight's own signed updater (not by running installers from here).
# Only when it is the active host and nobody is streaming; "install" queues the update for the idle service, so it never
# interrupts a game. Checked about every 6 hours. If its answer is not what is expected, say so in the log and do nothing.
$script:rlUpdateAt = [datetime]::MinValue
function ConvertTo-Ver($v) { try { return [version](([string]$v -replace '^[vV]', '') -replace '[-+].*$', '') } catch { return $null } }
function Update-Rubylight($st) {
  if ($StreamHost -ne 'rubylight') { return }
  if (((Get-Date) - $script:rlUpdateAt).TotalHours -lt 6) { return }
  if ($st -and $st.streaming) { return }
  if (Test-Path $HeadlessFile) { return }
  $script:rlUpdateAt = Get-Date
  $tmp = Join-Path $env:TEMP ('gggh-rl-' + [guid]::NewGuid().ToString('N').Substring(0, 8) + '.json')
  try {
    Set-Content -Path $tmp -Value '{}' -Encoding ASCII
    [void](Sunshine-Api 'POST' '/api/updates/check' $tmp)
    Start-Sleep -Seconds 6
    $raw = [string](Sunshine-Api 'GET' '/api/updates' $null)
    $cut = $raw.LastIndexOf('|')
    if ($cut -lt 0 -or $raw.Substring($cut + 1) -ne '200') { Log ('rubylight updates: the update page answered ' + $(if ($cut -ge 0) { $raw.Substring($cut + 1) } else { 'nothing' })); return }
    $j = $raw.Substring(0, $cut) | ConvertFrom-Json
    $cur = ConvertTo-Ver $j.current_version; $lat = ConvertTo-Ver $j.latest_version
    if (-not $cur -or -not $lat) { Log ('rubylight updates: unrecognised answer: ' + $raw.Substring(0, [Math]::Min(300, $raw.Length))); return }
    if ($lat -le $cur) { return }
    if ([string]$j.phase -match '(?i)download|install|wait|pending|queue|apply') { Log ('rubylight updates: ' + $lat + ' is already on its way (' + $j.phase + ')'); return }
    Log ('rubylight updates: ' + $cur + ' -> ' + $lat + ', asking it to install when idle')
    $r2 = [string](Sunshine-Api 'POST' '/api/updates/install' $tmp)
    Log ('rubylight updates: install answered ' + $r2.Substring($r2.LastIndexOf('|') + 1))
  } finally { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
}

function Do-Pin($pin, $name) {
  $script:rlReset = $false
  $deadline = (Get-Date).AddSeconds(150)
  $tmp = Join-Path $Dir 'pin.json'
  $last = ('{0} did not answer.' -f $HostLabel)
  while ((Get-Date) -lt $deadline) {
    Beat
    try {
      $pending = Sunshine-Api 'GET' $(if ($StreamHost -eq 'rubylight') { '/api/clients/pending' } else { '/api/pin' }) $null
      $body = @{ pin = $pin; name = $name }
      $parts = $pending -split '\|'
      if ($parts[-1] -eq '401' -and $StreamHost -eq 'rubylight' -and -not $script:rlReset) {
        $script:rlReset = $true
        if (Reset-RubylightLogin) { continue }
      }
      if ($parts[-1] -eq '401') { return @($false, ('{0} rejected the login the agent saved. Re-run the install command to reset it.' -f $HostLabel)) }
      if ($parts[-1] -eq '200') {
        try {
          $j = $parts[0] | ConvertFrom-Json
          if ($StreamHost -eq 'rubylight') {
            if (-not @($j.requests).Count) { $last = 'No device is waiting to pair yet. Start pairing in the app now.'; Start-Sleep -Seconds 2; continue }
            $req = @($j.requests)[-1]
            $body.uniqueid = [string]$req.uniqueid
            $body.request_id = [string]$req.request_id
          } elseif ($j.pairings) {
            if (-not @($j.pairings).Count) { $last = 'No device is waiting to pair yet. Run the moonlight pair command now.'; Start-Sleep -Seconds 2; continue }
            $body.pairing_id = @($j.pairings)[-1].id
          }
        } catch { }
      }
      ($body | ConvertTo-Json -Compress) | Set-Content $tmp -Encoding ASCII
      $r = Sunshine-Api 'POST' '/api/pin' $tmp
      Remove-Item $tmp -Force -ErrorAction SilentlyContinue
      $rp = $r -split '\|'
      if ($rp[-1] -eq '200' -and $rp[0] -match '"status"\s*:\s*"?true"?') { return @($true, ('{0} accepted the PIN: the device is paired with this PC.' -f $HostLabel)) }
      $last = 'No device is waiting to pair yet. Run the moonlight pair command now.'
    } catch { $last = ('Could not reach {0}: ' -f $HostLabel) + $_.Exception.Message }
    Start-Sleep -Seconds 2
  }
  return @($false, ('Pairing timed out. ' + $last))
}

function Do-Display($c, $action) {
  New-Item -ItemType Directory -Force -Path $DispDir | Out-Null
  Remove-Item (Join-Path $DispDir 'result.json') -Force -ErrorAction SilentlyContinue
  $req = @{ id = $c.id; action = $action }
  if ($action -eq 'enforce') { $req.mode = [string]$c.args.mode }
  if ($action -eq 'set' -or $action -eq 'headless') { $req.width = [int]$c.args.width; $req.height = [int]$c.args.height; $req.fps = [int]$c.args.fps }
  ($req | ConvertTo-Json -Compress) | Set-Content (Join-Path $DispDir 'request.json') -Encoding UTF8
  Start-ScheduledTask -TaskName 'GGGH Display' | Out-Null
  for ($i = 0; $i -lt 70; $i++) {
    Start-Sleep -Milliseconds 500
    Beat
    $rp = Join-Path $DispDir 'result.json'
    if (Test-Path $rp) {
      try { $r = Get-Content $rp -Raw | ConvertFrom-Json; if ($r.id -eq $c.id) { return @([bool]$r.ok, [string]$r.message) } } catch { }
    }
  }
  return @($false, 'Nobody is signed in to Windows on the PC (or it is locked), so its screen could not be changed.')
}

# ---------------------------------------------------------------------------
# Mirror / Headless. Headless = the PC's own screens off, a virtual display at
# the receiver's size. headless.json marks it; the watchdog puts the screens
# back if the stream is over, GGGH is out of reach, or the PC has restarted.
# ---------------------------------------------------------------------------
$HeadlessFile = Join-Path $Dir 'headless.json'
$script:lastOk = Get-Date
$script:idleSince = $null
$script:lastWatch = [datetime]::MinValue
$script:vdCache = $null
$script:vdAt = [datetime]::MinValue

function Get-VirtualInfo {
  if ($null -eq $script:vdCache -or ((Get-Date) - $script:vdAt).TotalMinutes -ge 5) {
    $info = @{ virtual = $false; state = ''; seen = @() }
    try {
      $disp = @(Get-PnpDevice -Class Display -ErrorAction Stop)
      $info.seen = @($disp | ForEach-Object { ('{0} [{1}]' -f $(if ($_.FriendlyName) { $_.FriendlyName } else { $_.InstanceId }), $_.Status) } | Select-Object -First 8)
      # The driver's device can have no friendly name at all: a device that is not on the PCI bus (ROOT\DISPLAY) is the software one.
      $v = @($disp | Where-Object { $_.InstanceId -like 'ROOT\DISPLAY*' -or $_.FriendlyName -match $VirtRe })
      if ($v.Count) {
        $ok = @($v | Where-Object { $_.Status -eq 'OK' })
        if ($ok.Count) { $info.virtual = $true; $info.state = 'OK' } else { $info.state = [string]$v[0].Status }
      }
    } catch { $info.state = 'could not look: ' + $_.Exception.Message }
    $script:vdCache = $info
    $script:vdAt = Get-Date
  }
  return $script:vdCache
}

# The virtual display offers only the sizes listed in its vdd_settings.xml. When Headless is asked for one
# it lacks (3320x2160, say), add it at the refresh rates the file already uses (plus the requested one),
# then reload the driver so it reads the file. The original is kept once as .gggh-bak.
function Ensure-VddSize($w, $h, $fps) {
  $cfg = 'C:\VirtualDisplayDriver\vdd_settings.xml'
  if (-not (Test-Path $cfg) -or $w -lt 640 -or $h -lt 480 -or $w -gt 8192 -or $h -gt 8192) { return $null }
  try {
    [xml]$x = Get-Content $cfg -Raw
    $list = $x.SelectSingleNode('//resolutions')
    if (-not $list) { return $null }
    $have = @($list.SelectNodes('resolution') | Where-Object { [int]$_.width -eq $w -and [int]$_.height -eq $h })
    if ($have.Count) { return $null }
    $rates = @($list.SelectNodes('resolution') | ForEach-Object { [int]$_.refresh_rate } | Where-Object { $_ -gt 0 })
    if ($fps -ge 24 -and $fps -le 360) { $rates += $fps }
    $rates = @($rates | Sort-Object -Unique)
    if (-not $rates.Count) { $rates = @(60) }
    if (-not (Test-Path ($cfg + '.gggh-bak'))) { Copy-Item $cfg ($cfg + '.gggh-bak') -Force }
    foreach ($r in $rates) {
      $n = $x.CreateElement('resolution')
      foreach ($pair in @(@('width', $w), @('height', $h), @('refresh_rate', $r))) {
        $e = $x.CreateElement($pair[0]); $e.InnerText = [string]$pair[1]; [void]$n.AppendChild($e)
      }
      [void]$list.AppendChild($n)
    }
    $x.Save($cfg)
    $vd = @(Get-PnpDevice -Class Display -ErrorAction Stop | Where-Object { $_.InstanceId -like 'ROOT\DISPLAY*' })
    $vd | ForEach-Object { Disable-PnpDevice -InstanceId $_.InstanceId -Confirm:$false -ErrorAction SilentlyContinue }
    Start-Sleep -Seconds 2
    $vd | ForEach-Object { Enable-PnpDevice -InstanceId $_.InstanceId -Confirm:$false -ErrorAction SilentlyContinue }
    for ($i = 0; $i -lt 10; $i++) {
      Start-Sleep -Seconds 1; Beat
      if (@(Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -like 'ROOT\DISPLAY*' -and $_.Status -eq 'OK' }).Count) { break }
    }
    Start-Sleep -Seconds 2
    $script:vdCache = $null
    Log ('virtual display: added {0}x{1} at {2} Hz to vdd_settings.xml and reloaded the driver' -f $w, $h, ($rates -join '/'))
    return ('Added {0}x{1} to the virtual display''s size list. ' -f $w, $h)
  } catch {
    Log ('virtual display: could not add {0}x{1}: {2}' -f $w, $h, $_.Exception.Message)
    return $null
  }
}

$RlOwnsScreen = 'Rubylight sets the screen size itself from what Nightjar asks for, so GGGH leaves the display alone. Change the size in Nightjar: Settings, Video, Resolution.'
function Run-Headless($c) {
  if ($StreamHost -eq 'rubylight') { return @($true, $RlOwnsScreen) }
  $added = Ensure-VddSize ([int]$c.args.width) ([int]$c.args.height) ([int]$c.args.fps)
  $r = Do-Display $c 'headless'
  if ($added) { $r = @($r[0], ($added + [string]$r[1])) }
  if ($r[0]) {
    $pp = Do-PowerPlan 'high'
    $changed = ($pp[0] -and ([string]$pp[1] -notmatch 'already'))
    (@{ since = (Get-Date).ToString('s'); powerChanged = $changed } | ConvertTo-Json -Compress) | Set-Content $HeadlessFile -Encoding ASCII
    return @($true, ([string]$r[1] + $(if ($changed) { ' Power plan set to High performance while headless.' } else { '' })))
  }
  return $r
}

function Do-Restore($c) {
  $r = Do-Display $c 'restore'
  if ($r[0] -and (Test-Path $HeadlessFile)) {
    $back = $false
    try { $back = [bool](Get-Content $HeadlessFile -Raw | ConvertFrom-Json).powerChanged } catch { }
    Remove-Item $HeadlessFile -Force -ErrorAction SilentlyContinue
    if ($back) { $pp = Do-PowerPlan 'restore'; return @($true, ([string]$r[1] + ' Power plan put back.')) }
  }
  return $r
}

$script:lastEnforce = [datetime]::MinValue
$script:enforceFails = 0
function Enforce-Screens($st) {
  # Only on a PC with a GPU that is up and reporting. Headless: once a minute. Mirror: every 5 minutes, and only if a virtual display is installed.
  if (-not ($st -and $st.gpu)) { return }
  if ($StreamHost -eq 'rubylight') { return }
  $headless = (Test-Path $HeadlessFile)
  if (-not $headless -and -not ($st.display -and $st.display.virtual)) { return }
  $gap = $(if ($script:enforceFails -ge 3) { 600 } elseif ($headless) { 60 } else { 300 })
  if (((Get-Date) - $script:lastEnforce).TotalSeconds -lt $gap) { return }
  $script:lastEnforce = Get-Date
  $c = [pscustomobject]@{ id = [guid]::NewGuid().ToString(); args = [pscustomobject]@{ mode = $(if ($headless) { 'headless' } else { 'mirror' }) } }
  $r = Do-Display $c 'enforce'
  if (-not $r[0]) { $script:enforceFails++; Log ('screens: ' + [string]$r[1]) }
  else { $script:enforceFails = 0; if ([string]$r[1] -ne 'ok') { Log ([string]$r[1]) } }
}

function Watch-Headless($st) {
  if (-not (Test-Path $HeadlessFile)) { $script:idleSince = $null; return }
  $why = $null
  if (((Get-Date) - $script:lastOk).TotalMinutes -ge 5) { $why = 'GGGH has been out of reach for 5 minutes' }
  try {
    $boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime
    if ((Get-Item $HeadlessFile).LastWriteTime -lt $boot) { $why = 'the PC restarted while it was headless' }
  } catch { }
  if ($st -and $st.gpu) {
    if ($st.streaming) { $script:idleSince = $null }
    elseif ($null -eq $script:idleSince) { $script:idleSince = Get-Date }
    elseif (((Get-Date) - $script:idleSince).TotalMinutes -ge 10) { $why = 'nobody has been streaming for 10 minutes' }
  }
  if (-not $why) { return }
  if (((Get-Date) - $script:lastWatch).TotalSeconds -lt 60) { return }
  $script:lastWatch = Get-Date
  Log ('headless watchdog: putting the screens back because ' + $why)
  $r = Do-Restore ([pscustomobject]@{ id = [guid]::NewGuid().ToString() })
  Log ('headless watchdog: ' + [string]$r[1])
  if ($r[0]) { $script:idleSince = $null }
}

# ---------------------------------------------------------------------------
# SSH: make sure this PC has an SSH server and the account's keys, and open
# connections through GGGH (no router changes). Nothing already there is changed
# except adding missing keys.
# ---------------------------------------------------------------------------
function Get-ConsoleUser {
  try { $u = [string](Get-CimInstance Win32_ComputerSystem).UserName; if ($u) { return $u } } catch { }
  return ''
}

function Get-SshInfo {
  $i = @{ installed = $false; running = $false; port = 22; user = '' }
  try {
    $sv = Get-Service -Name 'sshd' -ErrorAction Stop
    $i.installed = $true; $i.running = ($sv.Status -eq 'Running')
    $cf = Join-Path $env:ProgramData 'ssh\sshd_config'
    if (Test-Path $cf) { $m = Select-String -Path $cf -Pattern '^\s*Port\s+(\d+)' | Select-Object -First 1; if ($m) { $i.port = [int]$m.Matches[0].Groups[1].Value } }
  } catch { }
  $cu = Get-ConsoleUser
  if ($cu) { $i.user = ($cu -split '\\')[-1] }
  return $i
}

function Do-SshSetup($keys) {
  $msgs = @()
  $sv = Get-Service -Name 'sshd' -ErrorAction SilentlyContinue
  if (-not $sv) {
    $cap = Get-WindowsCapability -Online -Name 'OpenSSH.Server*' -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $cap) { return @($false, 'This Windows has no OpenSSH Server to add (needs Windows 10 1809 or newer).') }
    $job = Start-Job -ScriptBlock { param($n) Add-WindowsCapability -Online -Name $n | Out-Null } -ArgumentList $cap.Name
    $t0 = Get-Date
    while ($job.State -eq 'Running' -and ((Get-Date) - $t0).TotalMinutes -lt 8) { Start-Sleep -Seconds 3; Beat }
    $sv = Get-Service -Name 'sshd' -ErrorAction SilentlyContinue
    if (-not $sv) { return @($false, 'Windows did not add the OpenSSH Server. Add it in Settings > System > Optional features, then try again.') }
    $msgs += 'OpenSSH Server added.'
  } else { $msgs += 'OpenSSH Server was already there.' }
  try { Set-Service -Name 'sshd' -StartupType Automatic } catch { }
  if ((Get-Service -Name 'sshd').Status -ne 'Running') { Start-Service -Name 'sshd'; $msgs += 'Started it.' }
  if (-not (Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue) -and -not (Get-NetFirewallRule -DisplayName 'GGGH SSH (home network)' -ErrorAction SilentlyContinue)) {
    New-NetFirewallRule -DisplayName 'GGGH SSH (home network)' -Direction Inbound -Protocol TCP -LocalPort 22 -RemoteAddress LocalSubnet -Action Allow | Out-Null
    $msgs += 'Allowed SSH from the home network only.'
  }
  $cu = Get-ConsoleUser
  $name = ($cu -split '\\')[-1]
  $list = @($keys | Where-Object { $_ })
  if (-not $list.Count) { $msgs += 'No SSH keys are saved in GGGH yet (Machines page, SSH access), so none were added.' }
  elseif (-not $name) { $msgs += 'Nobody is signed in to Windows, so the keys could not be added yet; try again once signed in.' }
  else {
    $admin = $false
    try { $admin = [bool](Get-LocalGroupMember -Group 'Administrators' -ErrorAction Stop | Where-Object { ($_.Name -split '\\')[-1] -ieq $name }) } catch { }
    if ($admin) { $file = Join-Path $env:ProgramData 'ssh\administrators_authorized_keys' }
    else {
      $prof = (Get-CimInstance Win32_UserProfile | Where-Object { $_.LocalPath -like ('*\' + $name) } | Select-Object -First 1).LocalPath
      if (-not $prof) { $prof = Join-Path 'C:\Users' $name }
      New-Item -ItemType Directory -Force -Path (Join-Path $prof '.ssh') | Out-Null
      $file = Join-Path $prof '.ssh\authorized_keys'
    }
    $have = @(); if (Test-Path $file) { $have = @(Get-Content $file | ForEach-Object { $_.Trim() }) }
    $add = @($list | Where-Object { $have -notcontains $_.Trim() })
    if ($add.Count) { Add-Content -Path $file -Value ($add | ForEach-Object { $_.Trim() }) -Encoding ASCII }
    if ($admin) { & icacls.exe $file '/inheritance:r' '/grant' 'Administrators:F' '/grant' 'SYSTEM:F' | Out-Null }
    $msgs += ('{0} key(s) added for {1} ({2} already there).' -f $add.Count, $name, ($list.Count - $add.Count))
  }
  return @($true, ($msgs -join ' '))
}

function Test-TcpPort($h, $p) {
  try {
    $c = New-Object Net.Sockets.TcpClient
    $iar = $c.BeginConnect($h, [int]$p, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(2000) -and $c.Connected
    $c.Close()
    return $ok
  } catch { return $false }
}

# Everything about SSH on this PC that decides whether a connection through GGGH works.
function Do-SshDiagnose {
  $o = @()
  $i = Get-SshInfo
  $o += ('SSH server: {0}; port {1}; signed-in user "{2}".' -f $(if ($i.running) { 'running' } elseif ($i.installed) { 'installed but STOPPED' } else { 'NOT installed' }), $i.port, $i.user)
  try { $o += ('Service start type: ' + (Get-Service sshd -ErrorAction Stop).StartType) } catch { }
  $cf = Join-Path $env:ProgramData 'ssh\sshd_config'
  if (Test-Path $cf) {
    $keep = @(Get-Content $cf | ForEach-Object { $_.Trim() } | Where-Object { $_ -match '^(Port|ListenAddress|AddressFamily|PasswordAuthentication|PubkeyAuthentication|AllowUsers|AllowGroups|DenyUsers|DenyGroups|AuthorizedKeysFile|Match)\b' })
    $o += ('sshd_config (relevant lines): ' + $(if ($keep.Count) { $keep -join ' | ' } else { 'none (all defaults)' }))
  } else { $o += 'No sshd_config found.' }
  $n = Get-NetInfo
  $o += ('Answers on 127.0.0.1:{0}: {1}' -f $i.port, (Test-TcpPort '127.0.0.1' $i.port))
  if ($n.lanIp) { $o += ('Answers on {0}:{1}: {2}' -f $n.lanIp, $i.port, (Test-TcpPort $n.lanIp $i.port)) }
  try {
    $ls = @(Get-NetTCPConnection -State Listen -LocalPort $i.port -ErrorAction Stop | ForEach-Object { $_.LocalAddress })
    $o += ('Listening on: ' + $(if ($ls.Count) { $ls -join ', ' } else { 'nothing on that port' }))
  } catch { $o += ('Nothing is listening on port ' + $i.port) }
  $cu = Get-ConsoleUser; $name = ($cu -split '\\')[-1]
  if ($name) {
    $admin = $false
    try { $admin = [bool](Get-LocalGroupMember -Group 'Administrators' -ErrorAction Stop | Where-Object { ($_.Name -split '\\')[-1] -ieq $name }) } catch { }
    $file = $(if ($admin) { Join-Path $env:ProgramData 'ssh\administrators_authorized_keys' } else { 'C:\Users\' + $name + '\.ssh\authorized_keys' })
    $cnt = 0; if (Test-Path $file) { $cnt = @(Get-Content $file | Where-Object { $_.Trim() }).Count }
    $o += ('User {0} is {1}; keys file {2}: {3} key(s).' -f $name, $(if ($admin) { 'an administrator (uses the administrators file)' } else { 'a normal user' }), $file, $cnt)
  } else { $o += 'Nobody is signed in to Windows, so the keys file could not be checked.' }
  try {
    # Login lines ("Failed password for regan", "Accepted publickey ...") are what matters here; they hold no secrets, so only long key-like strings are cut.
    $ev = @(Get-WinEvent -LogName 'OpenSSH/Operational' -MaxEvents 14 -ErrorAction Stop | ForEach-Object { (($_.TimeCreated.ToString('HH:mm:ss')) + ' ' + (($_.Message -replace '\s+', ' ') -replace '[A-Za-z0-9+/=]{30,}', '[cut]')) })
    $o += ('Recent SSH server log: ' + ($ev -join ' || '))
  } catch { $o += 'SSH server log: nothing readable.' }
  try {
    $tl = @(Get-Content $Log -Tail 200 -ErrorAction Stop | Where-Object { $_ -match 'ssh tunnel|tunnel-open|command tunnel' } | Select-Object -Last 10)
    $o += ('Agent log, SSH tunnels: ' + $(if ($tl.Count) { $tl -join ' || ' } else { 'no tunnel has been opened yet' }))
  } catch { }
  return @($true, ($o -join [Environment]::NewLine))
}

function Do-TunnelOpen($sid, $port) {
  if ($sid -notmatch '^[0-9a-f-]{36}$' -or $port -lt 1 -or $port -gt 65535) { return @($false, 'Bad tunnel request.') }
  # sshd may listen only on the LAN address (ListenAddress in sshd_config), so use whichever of loopback / LAN address answers.
  $target = '127.0.0.1'
  if (-not (Test-TcpPort '127.0.0.1' $port)) {
    $n = Get-NetInfo
    if ($n.lanIp -and (Test-TcpPort $n.lanIp $port)) { $target = $n.lanIp }
  }
  Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', $AgentFile, '-Mode', 'tunnel', '-Sid', $sid, '-Port', [string]$port, '-TargetHost', $target) -WindowStyle Hidden
  return @($true, 'SSH connection opened.')
}

# ---------------------------------------------------------------------------
# Away access: let the router open Sunshine's ports and keep its admin page off the internet.
# ---------------------------------------------------------------------------
function Do-AwayPrepare {
  $msgs = @(); $ok = $true
  try {
    $n = 0
    Get-NetConnectionProfile -ErrorAction Stop | Where-Object { $_.NetworkCategory -eq 'Public' -and $_.IPv4Connectivity -ne 'Disconnected' } | ForEach-Object { Set-NetConnectionProfile -InterfaceIndex $_.InterfaceIndex -NetworkCategory Private; $n++ }
    if ($n) { $msgs += 'Network set to Private (Public blocks Sunshine).' }
  } catch { $msgs += ('Could not check the network type: ' + $_.Exception.Message) }
  $r = Do-SunshineConfig 'origin_web_ui_allowed' 'lan' $true
  if (-not $r[0]) { $ok = $false; $msgs += [string]$r[1] } else { $msgs += 'Sunshine admin page limited to the home network.' }
  if ($ok) {
    $r = Do-SunshineConfig 'upnp' 'enabled'
    if (-not $r[0]) { $ok = $false; $msgs += [string]$r[1] } else { $msgs += 'Sunshine will ask the router to open its ports (UPnP).' }
  }
  return @($ok, ($msgs -join ' '))
}

# What the router and the network say about reaching this PC from outside.
function Do-AwayDiagnose {
  $o = @()
  try {
    $nat = New-Object -ComObject HNetCfg.NATUPnP
    $m = $nat.StaticPortMappingCollection
    if ($null -eq $m) { $o += 'UPnP: the router did not answer, so it is off or not supported. Ports have to be forwarded by hand.' }
    else {
      $items = @($m | ForEach-Object { ('{0}/{1} to {2}:{3}' -f $_.ExternalPort, $_.Protocol, $_.InternalClient, $_.InternalPort) })
      if ($items.Count) { $o += ('UPnP: the router answered and holds {0} port mapping(s): {1}' -f $items.Count, ($items -join ', ')) }
      else { $o += 'UPnP: the router answered but Sunshine has no port mappings in it (restart Sunshine, then check again).' }
    }
  } catch { $o += ('UPnP check failed: ' + $_.Exception.Message) }
  try {
    $ul = @(Select-String -Path $SunshineLog -Pattern 'upnp' -ErrorAction Stop | Select-Object -Last 5 | ForEach-Object { Scrub $_.Line })
    if ($ul.Count) { $o += ('Sunshine log, UPnP lines: ' + ($ul -join ' || ')) } else { $o += 'Sunshine log: no UPnP lines at all (is upnp set and Sunshine restarted?).' }
  } catch { $o += 'Sunshine log: could not read it.' }
  try {
    $tr = @(& tracert.exe -d -h 4 -w 800 1.1.1.1 2>&1 | ForEach-Object { ([string]$_).Trim() } | Where-Object { $_ -match '^\d+\s' })
    $o += ('First hops to the internet: ' + ($tr -join ' | '))
  } catch { $o += 'Route check failed.' }
  try {
    $v6 = @(Get-NetIPAddress -AddressFamily IPv6 -ErrorAction Stop | Where-Object { $_.IPAddress -notmatch '^(fe80|::1|fd|fc)' } | ForEach-Object { $_.IPAddress })
    if ($v6.Count) { $o += ('IPv6 addresses: ' + ($v6 -join ', ')) } else { $o += 'IPv6: none.' }
  } catch { }
  try {
    $fw = @(Get-NetFirewallRule -Enabled True -Direction Inbound -Action Allow -ErrorAction Stop | Where-Object { $_.DisplayName -match 'Sunshine|Rubylight|Butterpollo|Apollo' } | ForEach-Object { $_.DisplayName })
    $o += ('Windows firewall rules for Sunshine: ' + $(if ($fw.Count) { $fw -join ', ' } else { 'none found' }))
  } catch { }
  return @($true, ($o -join [Environment]::NewLine))
}

function Do-Script($text) {
  $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($text))
  $o = Join-Path $Dir 'script.out'; $e = Join-Path $Dir 'script.err'
  $p = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', $enc) -RedirectStandardOutput $o -RedirectStandardError $e -PassThru -WindowStyle Hidden
  $t0 = Get-Date
  while (-not $p.WaitForExit(3000)) {
    Beat
    if (((Get-Date) - $t0).TotalSeconds -gt 60) { try { $p.Kill() } catch { }; return @($false, 'The script ran for over 60 seconds and was stopped.') }
  }
  $out = (Get-Content $o -Raw -ErrorAction SilentlyContinue) + (Get-Content $e -Raw -ErrorAction SilentlyContinue)
  Remove-Item $o, $e -Force -ErrorAction SilentlyContinue
  if ($out.Length -gt 3500) { $out = $out.Substring(0, 3500) + ' ...(cut)' }
  return @(($p.ExitCode -eq 0), ('Exit code {0}. {1}' -f $p.ExitCode, $out))
}

function Run-Command($c) {
  Log ('command ' + $c.kind)
  try {
    switch ($c.kind) {
      'refresh' { $script:vdCache = $null; Report $c.id $true 'Status refreshed.' }
      'sunshine-restart' { Restart-Service -Name $SunshineService -Force; Report $c.id $true ('{0} restarted.' -f $HostLabel) }
      'sunshine-pin' { $r = Do-Pin ([string]$c.args.pin) ([string]$c.args.name); Report $c.id $r[0] $r[1] }
      'sunshine-config' { $r = Do-SunshineConfig ([string]$c.args.key) ([string]$c.args.value); Report $c.id $r[0] $r[1] }
      'sunshine-config-restore' { $r = Do-SunshineConfigRestore; Report $c.id $r[0] $r[1] }
      'display-set' { if ($StreamHost -eq 'rubylight') { Report $c.id $true $RlOwnsScreen } else { $r = Do-Display $c 'set'; Report $c.id $r[0] $r[1] } }
      'display-restore' { $r = Do-Restore $c; Report $c.id $r[0] $r[1] }
      'display-headless' { $r = Run-Headless $c; Report $c.id $r[0] $r[1] }
      'diagnose' { $r = Do-Diagnose $c; Report $c.id $r[0] $r[1] }
      'record' { $r = Do-Record $c; Report $c.id $r[0] $r[1] }
      'logs' { $r = Do-Logs $c; Report $c.id $r[0] $r[1] }
      'host-switch' { $r = Do-HostSwitch ([string]$c.args.host) ([bool]$c.args.force); Report $c.id $r[0] $r[1] }
      'power-plan' { $r = Do-PowerPlan ([string]$c.args.plan); Report $c.id $r[0] $r[1] }
      'gpu-clocks' { $r = Do-GpuClocks ([string]$c.args.action); Report $c.id $r[0] $r[1] }
      'script' { $r = Do-Script ([string]$c.args.script); Report $c.id $r[0] $r[1] }
      'ssh-setup' { $r = Do-SshSetup @($c.args.keys); Report $c.id $r[0] $r[1] }
      'tunnel-open' { $r = Do-TunnelOpen ([string]$c.args.sid) ([int]$c.args.port); Report $c.id $r[0] $r[1] }
      'away-prepare' { $r = Do-AwayPrepare; Report $c.id $r[0] $r[1] }
      'away-diagnose' { $r = Do-AwayDiagnose; Report $c.id $r[0] $r[1] }
      'ssh-diagnose' { $r = Do-SshDiagnose; Report $c.id $r[0] $r[1] }
      'sleep' { Report $c.id $true 'Going to sleep.'; Start-Sleep -Seconds 2; Start-Process -FilePath 'rundll32.exe' -ArgumentList 'powrprof.dll,SetSuspendState 0,1,0' }
      'restart' { Report $c.id $true 'Restarting.'; & shutdown.exe /r /t 5 /c 'Restart requested from GGGH' }
      'shutdown' { Report $c.id $true 'Shutting down.'; & shutdown.exe /s /t 5 /c 'Shutdown requested from GGGH' }
      default { Report $c.id $false ('Unknown command: ' + $c.kind) }
    }
  } catch { Report $c.id $false ('Failed: ' + $_.Exception.Message) }
}

# ---------------------------------------------------------------------------
# Updating itself. GGGH says which file differs and what its SHA-256 should be.
# Safety: the hash must match, the new file must PARSE, the old one is kept as
# .bak, and gggh-boot.ps1 puts it back if the new one keeps crashing.
# ---------------------------------------------------------------------------
function Try-Update($list) {
  $triedFile = Join-Path $Dir 'update.tried'
  $changedAgent = $false; $changedBoot = $false
  foreach ($u in @($list)) {
    $name = [string]$u.file; $sha = ([string]$u.sha256).ToLower()
    if ($name -ne 'agent' -and $name -ne 'boot') { continue }
    if (Test-Path $triedFile) {
      $t = (Get-Content $triedFile -Raw).Trim() -split '\|'
      if ($t[0] -eq $sha -and ((Get-Date) - [datetime]::FromBinary([int64]$t[1])).TotalHours -lt 6) { continue }
    }
    $target = $(if ($name -eq 'boot') { $BootFile } else { $AgentFile })
    $tmp = $target + '.new'
    try {
      Set-Content -Path $triedFile -Value ('{0}|{1}' -f $sha, (Get-Date).ToBinary()) -Encoding ASCII
      Invoke-WebRequest -UseBasicParsing -Uri ($cfg.api + '/local-agent/' + $name + '.ps1') -OutFile $tmp -TimeoutSec 60
      # A mismatch can just mean GGGH was mid-deploy (old and new copies running side by side): try again in about 5 minutes, not 6 hours.
      if ((Hash-Of $tmp) -ne $sha) { Log ('update ' + $name + ': the download did not match its fingerprint; ignored, will retry soon'); Set-Content -Path $triedFile -Value ('{0}|{1}' -f $sha, (Get-Date).AddMinutes(-355).ToBinary()) -Encoding ASCII; Remove-Item $tmp -Force -ErrorAction SilentlyContinue; continue }
      try { [void][scriptblock]::Create((Get-Content $tmp -Raw)) } catch { Log ('update ' + $name + ': the new file does not parse; ignored'); Remove-Item $tmp -Force -ErrorAction SilentlyContinue; continue }
      Copy-Item $target ($target + '.bak') -Force
      Move-Item $tmp $target -Force
      Set-Content -Path (Join-Path $Dir 'update.pending') -Value $sha -Encoding ASCII
      Log ('updated ' + $name)
      if ($name -eq 'agent') { $changedAgent = $true } else { $changedBoot = $true }
    } catch { Log ('update ' + $name + ' failed: ' + $_.Exception.Message); Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
  }
  if ($changedBoot) {
    # The running wrapper is the old one: restart the whole task so the new wrapper (and agent) take over.
    Log 'restarting to use the new wrapper'
    Stop-ScheduledTask -TaskName 'GGGH Agent'
    Start-ScheduledTask -TaskName 'GGGH Agent'
    exit 0
  }
  if ($changedAgent) { Log 'restarting to use the new agent'; exit 0 }
}

Log ('agent ' + $AgentVersion + ' starting')
# One agent per PC. A copy left over from an older install keeps polling with a retired token (401), and its watchdog
# then decides GGGH is out of reach and puts the screens back, undoing Headless. The newest agent stops the others.
try {
  $parentPid = 0
  try { $parentPid = [int](Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $PID)).ParentProcessId } catch { }
  foreach ($o in @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'")) {
    if ($o.ProcessId -ne $PID -and $o.ProcessId -ne $parentPid -and $o.CommandLine -and ($o.CommandLine -like '*gggh-agent.ps1*' -or $o.CommandLine -like '*gggh-boot.ps1*')) {
      Stop-Process -Id $o.ProcessId -Force -ErrorAction SilentlyContinue
      Log ('stopped an older copy of the agent (process ' + $o.ProcessId + ')')
    }
  }
} catch { Log ('could not look for older agent copies: ' + $_.Exception.Message) }
$fails = 0
while ($true) {
  $t0 = Get-Date
  try {
    $st = Get-Status
    $r = Post 'poll' $st 45
    $fails = 0
    $script:lastOk = Get-Date
    $pending = Join-Path $Dir 'update.pending'
    if (Test-Path $pending) { Remove-Item $pending -Force -ErrorAction SilentlyContinue }
    if (@($r.update).Count) { Try-Update $r.update }
    foreach ($c in @($r.commands)) { Run-Command $c }
    try { Watch-Headless $st } catch { Log ('headless watchdog failed: ' + $_.Exception.Message) }
    try { Enforce-Screens $st } catch { Log ('screen check failed: ' + $_.Exception.Message) }
    try { Sync-OutputName $st } catch { Log ('output sync failed: ' + $_.Exception.Message) }
    try { Update-Rubylight $st } catch { Log ('rubylight update check failed: ' + $_.Exception.Message) }
    if (((Get-Date) - $t0).TotalSeconds -lt 1.5) { Start-Sleep -Seconds 2 }
  } catch {
    $fails++
    $code = 0; try { $code = [int]$_.Exception.Response.StatusCode } catch { }
    Log ('poll failed ({0}): {1}' -f $code, $_.Exception.Message)
    try { Watch-Headless $null } catch { }
    if ($code -eq 401) { Start-Sleep -Seconds 60 } else { Start-Sleep -Seconds ([Math]::Min(60, 3 * $fails)) }
  }
}
`;

export const BOOT_PS1 = String.raw`# GGGH agent wrapper: keeps the agent running, and puts the previous version back if a fresh update keeps crashing.
$Dir = Join-Path $env:ProgramData 'GGGH'
$Agent = Join-Path $Dir 'gggh-agent.ps1'
$Bak = $Agent + '.bak'
$Pending = Join-Path $Dir 'update.pending'
$Log = Join-Path $Dir 'agent.log'
function Log($m) { try { Add-Content -Path $Log -Value ('{0} boot: {1}' -f (Get-Date -Format 's'), $m) } catch { } }
$fast = 0
while ($true) {
  $t0 = Get-Date
  try {
    $p = Start-Process -FilePath 'powershell.exe' -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "{0}"' -f $Agent) -WindowStyle Hidden -PassThru -Wait
  } catch { Log ('could not start the agent: ' + $_.Exception.Message) }
  $ran = ((Get-Date) - $t0).TotalSeconds
  if ($ran -lt 90) { $fast++ } else { $fast = 0 }
  if ($fast -ge 3 -and (Test-Path $Pending) -and (Test-Path $Bak)) {
    Copy-Item $Bak $Agent -Force
    Remove-Item $Pending -Force -ErrorAction SilentlyContinue
    Log 'the updated agent kept stopping: the previous version was put back'
    $fast = 0
  }
  Start-Sleep -Seconds 5
}
`;

export const INSTALL_PS1_TEMPLATE = String.raw`# GGGH local machine installer. Run in an ELEVATED PowerShell (Run as administrator).
param(
  [Parameter(Mandatory = $true)][string]$Token, [Parameter(Mandatory = $true)][string]$Api,
  [string]$StreamHost = '',
  [switch]$ReplaceHost,
  [switch]$Alongside
)
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { Write-Host 'Please run this in an elevated PowerShell: right-click Start, then "Terminal (Admin)".' -ForegroundColor Yellow; return }
if ($Token -notmatch '^cgl_[A-Za-z0-9_-]{20,}$') { Write-Host 'That token does not look right. Copy the whole command from GGGH.' -ForegroundColor Yellow; return }

$Dir = Join-Path $env:ProgramData 'GGGH'
$DispDir = Join-Path $Dir 'display'
New-Item -ItemType Directory -Force -Path $Dir, $DispDir | Out-Null
# The screen helper runs as the signed-in user and writes its answer here.
& icacls.exe $DispDir /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null

Write-Host '1/5 Downloading the GGGH agent...'
Invoke-WebRequest -UseBasicParsing -Uri ($Api + '/local-agent/agent.ps1') -OutFile (Join-Path $Dir 'gggh-agent.ps1')
Invoke-WebRequest -UseBasicParsing -Uri ($Api + '/local-agent/boot.ps1') -OutFile (Join-Path $Dir 'gggh-boot.ps1')

# No choice given (a new token for a PC that is already set up): keep the host that is there, Rubylight only if it is the one installed.
if (-not $StreamHost) { if ((Test-Path (Join-Path $env:ProgramFiles 'Rubylight\butterpollo.exe')) -and -not (Test-Path (Join-Path $env:ProgramFiles 'Sunshine\sunshine.exe'))) { $StreamHost = 'rubylight' } else { $StreamHost = 'sunshine' } }
if ($StreamHost -ne 'sunshine' -and $StreamHost -ne 'rubylight') { Write-Host 'StreamHost must be sunshine or rubylight.' -ForegroundColor Yellow; return }
$HostLabel = 'Sunshine'
$SunshineDir = Join-Path $env:ProgramFiles 'Sunshine'
$SunshineExe = Join-Path $SunshineDir 'sunshine.exe'
$SunshineService = 'SunshineService'
if ($StreamHost -eq 'rubylight') {
  # Rubylight: a Sunshine-compatible host (same ports and admin page). Pinned to one release, checked against its SHA-256
  # and its Windows signature before it runs.
  $HostLabel = 'Rubylight'
  $SunshineExe = Join-Path $env:ProgramFiles 'Rubylight\butterpollo.exe'
  if (-not (Test-Path $SunshineExe)) {
    if ((Test-Path (Join-Path $SunshineDir 'sunshine.exe')) -and -not $ReplaceHost -and -not $Alongside) {
      Write-Host 'Sunshine is already installed on this PC. Choose how to add Rubylight:' -ForegroundColor Yellow
      Write-Host '  keep both and switch between them (new pairing needed for Rubylight):  add  -Alongside  at the end' -ForegroundColor Yellow
      Write-Host '  replace Sunshine (keeps its settings and paired devices):               add  -ReplaceHost  at the end' -ForegroundColor Yellow
      return
    }
    Write-Host '2/5 Installing Rubylight __RL_VERSION__ (about 90 MB, this takes a few minutes)...'
    $setup = Join-Path $env:TEMP 'rubylight-setup-__RL_VERSION__.exe'
    Invoke-WebRequest -UseBasicParsing -Uri '__RL_WIN_URL__' -OutFile $setup
    $got = (Get-FileHash -Path $setup -Algorithm SHA256).Hash.ToLower()
    if ($got -ne '__RL_WIN_SHA256__') { Remove-Item $setup -Force -ErrorAction SilentlyContinue; Write-Host 'The Rubylight download did not match its published checksum, so it was not run.' -ForegroundColor Yellow; return }
    $sig = Get-AuthenticodeSignature -FilePath $setup
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'Ramazan Kara') { Remove-Item $setup -Force -ErrorAction SilentlyContinue; Write-Host 'The Rubylight installer is not signed by its publisher, so it was not run.' -ForegroundColor Yellow; return }
    $setupArgs = @('--quiet'); if ($Alongside) { $setupArgs += '--side-by-side' } elseif ($ReplaceHost) { $setupArgs += '--replace-host' }
    $proc = Start-Process -FilePath $setup -ArgumentList $setupArgs -Wait -PassThru
    Remove-Item $setup -Force -ErrorAction SilentlyContinue
    switch ($proc.ExitCode) {
      0 { }
      4 { Write-Host 'Another streaming host is on this PC. Run the command again with -Alongside (keep both) or -ReplaceHost.' -ForegroundColor Yellow; return }
      5 { Write-Host 'A stream or a game is still open. Close it and run the command again.' -ForegroundColor Yellow; return }
      6 { Write-Host 'Rubylight found no graphics card with a video encoder (NVIDIA NVENC, AMD AMF or Intel Quick Sync).' -ForegroundColor Yellow; return }
      default { Write-Host ('The Rubylight installer stopped with code {0}.' -f $proc.ExitCode) -ForegroundColor Yellow; return }
    }
    if (-not (Test-Path $SunshineExe)) { Write-Host 'Rubylight did not install. Try the installer from github.com/RamazanKara/Rubylight/releases, then run this command again.' -ForegroundColor Yellow; return }
  } else { Write-Host '2/5 Rubylight is already installed.' }
  try { $SunshineService = [string](Get-ItemProperty 'HKLM:\SOFTWARE\Rubylight' -Name ServiceName -ErrorAction Stop).ServiceName } catch { }
  if (-not $SunshineService) { $SunshineService = 'ApolloService' }
} elseif (-not (Test-Path $SunshineExe)) {
  Write-Host '2/5 Installing Sunshine (this takes a minute)...'
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { Write-Host 'winget was not found. Install "App Installer" from the Microsoft Store, or install Sunshine from github.com/LizardByte/Sunshine/releases, then run this command again.' -ForegroundColor Yellow; return }
  & winget install --id LizardByte.Sunshine -e --silent --accept-package-agreements --accept-source-agreements
  if (-not (Test-Path $SunshineExe)) { Write-Host 'Sunshine did not install. Try installing it by hand (github.com/LizardByte/Sunshine/releases), then run this command again.' -ForegroundColor Yellow; return }
} else { Write-Host '2/5 Sunshine is already installed.' }

Write-Host ('3/5 Setting the {0} login (only this PC knows it)...' -f $HostLabel)
$cfgPath = Join-Path $Dir 'agent.json'
if ($Alongside -and $StreamHost -eq 'rubylight') {
  # Both hosts stay installed. Sunshine remains the active one (its login and pairings are untouched); Rubylight gets its own
  # login, is stopped, and starts only when GGGH switches to it.
  $ex = $null
  if (Test-Path $cfgPath) { try { $ex = Get-Content $cfgPath -Raw | ConvertFrom-Json } catch { } }
  if (-not $ex -or -not $ex.sunshinePassword -or ($ex.streamHost -and $ex.streamHost -ne 'sunshine')) {
    Write-Host 'Install the agent with Sunshine first (the normal command, with no extra switches), then run this one to add Rubylight beside it.' -ForegroundColor Yellow
    return
  }
  $rl = $null
  try { $rl = Get-CimInstance Win32_Service -Filter ("Name='{0}'" -f $SunshineService) -ErrorAction Stop } catch { }
  $rlArgs = @()
  if ($rl -and $rl.PathName -match '--config-dir\s+"([^"]+)"') { $rlArgs = @('--config-dir', $Matches[1]) } elseif ($rl -and $rl.PathName -match '--config-dir\s+(\S+)') { $rlArgs = @('--config-dir', $Matches[1]) }
  $b2 = New-Object byte[] 18; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b2)
  $rpass = [Convert]::ToBase64String($b2).Replace('+', 'x').Replace('/', 'y').Replace('=', '')
  try { & $SunshineExe @rlArgs --creds 'gggh' $rpass | Out-Null } catch { Write-Host 'Could not set the Rubylight login; open its console on this PC to create one.' -ForegroundColor Yellow }
  $obj = @{ api = $Api; token = $Token; sunshineUser = $ex.sunshineUser; sunshinePassword = $ex.sunshinePassword; streamHost = 'sunshine'; rubylightUser = 'gggh'; rubylightPassword = $rpass }
  Set-Content -Path $cfgPath -Value ($obj | ConvertTo-Json -Compress) -Encoding ASCII
  & icacls.exe $cfgPath /inheritance:r /grant 'SYSTEM:F' 'Administrators:F' | Out-Null
  'sunshine' | Set-Content (Join-Path $Dir 'active-host.txt') -Encoding ASCII
  try { Set-Service -Name $SunshineService -StartupType Manual; Stop-Service -Name $SunshineService -Force -ErrorAction SilentlyContinue } catch { }
  Write-Host 'Rubylight is installed beside Sunshine and stopped. Sunshine is still the active host.' -ForegroundColor Green
  Write-Host 'Switch to Rubylight from GGGH (the PC settings in the web app, or T in the terminal app). Pair it again from Nightjar or Moonlight.'
} else {
$user = 'gggh'
$pass = $null
$existing = $null
if (Test-Path $cfgPath) { try { $existing = Get-Content $cfgPath -Raw | ConvertFrom-Json } catch { } }
if ($existing -and $existing.sunshinePassword -and $existing.streamHost -eq $StreamHost) { $user = $existing.sunshineUser; $pass = $existing.sunshinePassword }
else {
  $bytes = New-Object byte[] 18; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $pass = [Convert]::ToBase64String($bytes).Replace('+', 'x').Replace('/', 'y').Replace('=', '')
  & $SunshineExe --creds $user $pass | Out-Null
}
$jobj = @{ api = $Api; token = $Token; sunshineUser = $user; sunshinePassword = $pass; streamHost = $StreamHost }
# Keep the Rubylight login from an earlier side-by-side install: rewriting this file must not lose it.
if ($existing -and $existing.rubylightPassword) { $jobj.rubylightUser = [string]$existing.rubylightUser; $jobj.rubylightPassword = [string]$existing.rubylightPassword }
$json = $jobj | ConvertTo-Json -Compress
Set-Content -Path $cfgPath -Value $json -Encoding ASCII
& icacls.exe $cfgPath /inheritance:r /grant 'SYSTEM:F' 'Administrators:F' | Out-Null
try { Restart-Service -Name $SunshineService -Force } catch { Write-Host ('Could not restart {0} now; it will use the login after a restart.' -f $HostLabel) -ForegroundColor Yellow }
}

Write-Host '4/5 Turning on Wake-on-LAN where the network card allows it...'
try {
  Get-NetAdapter -Physical | Where-Object { $_.Status -eq 'Up' } | ForEach-Object {
    try { Set-NetAdapterPowerManagement -Name $_.Name -WakeOnMagicPacket Enabled -ErrorAction Stop } catch { Write-Host ('  {0}: not switched on ({1})' -f $_.Name, 'check the BIOS and the adapter power settings') -ForegroundColor Yellow }
  }
} catch { }

Write-Host '5/5 Starting the agent...'
$agentPath = Join-Path $Dir 'gggh-agent.ps1'
$bootPath = Join-Path $Dir 'gggh-boot.ps1'
$arg = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}"' -f $bootPath   # the agent runs inside this small wrapper, which can roll back a bad update
$dispArg = '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "{0}" -Mode display' -f $agentPath
$set = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$agentTask = @{
  TaskName = 'GGGH Agent'; Force = $true; Settings = $set
  Action = (New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg)
  Trigger = (New-ScheduledTaskTrigger -AtStartup)
  Principal = (New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest)
}
Register-ScheduledTask @agentTask | Out-Null
$dset = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$displayTask = @{
  TaskName = 'GGGH Display'; Force = $true; Settings = $dset
  Action = (New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $dispArg)
  Principal = (New-ScheduledTaskPrincipal -GroupId 'S-1-5-32-545' -RunLevel Limited)
}
Register-ScheduledTask @displayTask | Out-Null
Stop-ScheduledTask -TaskName 'GGGH Agent' -ErrorAction SilentlyContinue
# Stopping the task leaves its child agent running: stop every old agent and wrapper so only the new one is left.
Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and ($_.CommandLine -like '*gggh-agent.ps1*' -or $_.CommandLine -like '*gggh-boot.ps1*') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-ScheduledTask -TaskName 'GGGH Agent'

Write-Host ''
Write-Host 'Done. Go back to GGGH: this PC should show as online within a few seconds.' -ForegroundColor Green
Write-Host 'The agent keeps itself up to date from GGGH.'
Write-Host ('{1} admin page (on this PC): https://localhost:47990 (user name: {0}; the password is saved in the agent file)' -f $user, $HostLabel)
Write-Host 'For waking this PC from sleep, use a wired network connection.'
`;
/** The installer with the newest Rubylight release filled in (the route re-fills it when a newer release has come out). */
export const INSTALL_PS1 = withRubylightPins(INSTALL_PS1_TEMPLATE);

export const VDISPLAY_PS1 = String.raw`# GGGH: install a virtual display on this PC (for Headless / Gaming mode). Run in an ELEVATED PowerShell.
$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { Write-Host 'Please run this in an elevated PowerShell: right-click Start, then "Terminal (Admin)".' -ForegroundColor Yellow; return }
$re = 'Virtual|MttVDD|IddSample|IDD|Indirect|Parsec'
function Has-Virtual { return [bool](@(Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'OK' -and ($_.InstanceId -like 'ROOT\DISPLAY*' -or $_.FriendlyName -match $re) }).Count) }
function Show-Devices { Write-Host 'Display devices Windows lists:'; Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | ForEach-Object { Write-Host ('  {0} {1} [{2}]' -f $_.FriendlyName, $_.InstanceId, $_.Status) } }
$hadDriver = Has-Virtual

# The driver reads its list of screen sizes from this file when it starts. Without one it offers only a few
# standard sizes, and Headless fails for ultrawide and other odd screens ("offers no 5120x1440 mode").
# An existing file is never touched.
$vddDir = 'C:\VirtualDisplayDriver'
$vddCfg = Join-Path $vddDir 'vdd_settings.xml'
$wroteCfg = $false
if (-not (Test-Path $vddCfg)) {
  $wroteCfg = $true
  New-Item -ItemType Directory -Force -Path $vddDir | Out-Null
  $sizes = @('800x600', '1280x720', '1366x768', '1600x900', '1920x1080', '1920x1200', '2048x1152', '2560x1080', '2560x1440', '2560x1600',
             '2880x1800', '3024x1964', '3440x1440', '3456x2234', '3840x1080', '3840x1600', '3840x2160', '5120x1440', '5120x2160')
  $rates = @(30, 60, 90, 120, 144)
  $x = New-Object Text.StringBuilder
  [void]$x.AppendLine("<?xml version='1.0' encoding='utf-8'?>")
  [void]$x.AppendLine('<vdd_settings>')
  [void]$x.AppendLine('  <monitors><count>1</count></monitors>')
  [void]$x.AppendLine('  <gpu><friendlyname>default</friendlyname></gpu>')
  [void]$x.AppendLine('  <global>')
  foreach ($r in $rates) { [void]$x.AppendLine(('    <g_refresh_rate>{0}</g_refresh_rate>' -f $r)) }
  [void]$x.AppendLine('  </global>')
  [void]$x.AppendLine('  <resolutions>')
  foreach ($sz in $sizes) {
    $wh = $sz -split 'x'
    foreach ($r in $rates) { [void]$x.AppendLine(('    <resolution><width>{0}</width><height>{1}</height><refresh_rate>{2}</refresh_rate></resolution>' -f $wh[0], $wh[1], $r)) }
  }
  [void]$x.AppendLine('  </resolutions>')
  [void]$x.AppendLine('</vdd_settings>')
  Set-Content -Path $vddCfg -Value $x.ToString() -Encoding UTF8
  Write-Host ('0/4 Wrote the list of screen sizes the virtual display offers: ' + $vddCfg)
}

if ($hadDriver) {
  if ($wroteCfg) {
    Write-Host 'The virtual display driver is already installed; reloading it so it reads the new list of sizes...'
    try {
      $vd = @(Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -like 'ROOT\DISPLAY*' })
      $vd | ForEach-Object { Disable-PnpDevice -InstanceId $_.InstanceId -Confirm:$false -ErrorAction SilentlyContinue }
      Start-Sleep -Seconds 2
      $vd | ForEach-Object { Enable-PnpDevice -InstanceId $_.InstanceId -Confirm:$false -ErrorAction SilentlyContinue }
    } catch { Write-Host ('Could not reload it (' + $_.Exception.Message + '); restart the PC to use the new sizes.') -ForegroundColor Yellow }
    Write-Host 'Done. Headless can now use ultrawide and other screen shapes.' -ForegroundColor Green
  } else { Write-Host 'A virtual display is already installed. Nothing to do.' -ForegroundColor Green }
  Show-Devices; return
}

$tmp = Join-Path $env:TEMP ('gggh-vdd-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
try {
  Write-Host '1/4 Downloading the tool that adds the driver (NefCon)...'
  $nefZip = Join-Path $tmp 'nefcon.zip'
  Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/nefarius/nefcon/releases/download/v1.14.0/nefcon_v1.14.0.zip' -OutFile $nefZip
  Expand-Archive -Path $nefZip -DestinationPath (Join-Path $tmp 'nefcon') -Force
  $nef = Get-ChildItem -Path (Join-Path $tmp 'nefcon') -Recurse -Filter 'nefconw.exe' | Where-Object { $_.FullName -match 'x64' } | Select-Object -First 1
  if (-not $nef) { throw 'nefconw.exe was not in the NefCon download.' }

  Write-Host '2/4 Finding the latest Virtual Display Driver release...'
  $rel = Invoke-RestMethod -UseBasicParsing -Uri 'https://api.github.com/repos/VirtualDrivers/Virtual-Display-Driver/releases/latest' -Headers @{ 'User-Agent' = 'gggh' }
  $inf = $null
  foreach ($a in @($rel.assets | Where-Object { $_.name -match '\.zip$' -and $_.name -notmatch '(?i)arm' })) {
    $z = Join-Path $tmp ('asset-' + $a.id + '.zip'); $d = Join-Path $tmp ('asset-' + $a.id)
    Write-Host ('   trying ' + $a.name)
    Invoke-WebRequest -UseBasicParsing -Uri $a.browser_download_url -OutFile $z
    Expand-Archive -Path $z -DestinationPath $d -Force
    $inf = Get-ChildItem -Path $d -Recurse -Filter 'MttVDD.inf' | Select-Object -First 1
    if ($inf) { break }
  }
  if (-not $inf) { throw 'No driver (MttVDD.inf) was found in the latest release downloads.' }

  Write-Host '3/4 Trusting the driver publisher and adding the driver...'
  $cat = Get-ChildItem -Path $inf.DirectoryName -Filter '*.cat' | Select-Object -First 1
  if ($cat) {
    $cert = (Get-AuthenticodeSignature -FilePath $cat.FullName).SignerCertificate
    if ($cert) {
      $cer = Join-Path $tmp 'publisher.cer'
      [IO.File]::WriteAllBytes($cer, $cert.Export([Security.Cryptography.X509Certificates.X509ContentType]::Cert))
      Import-Certificate -FilePath $cer -CertStoreLocation 'Cert:\LocalMachine\TrustedPublisher' | Out-Null
    }
  }
  $class = '4d36e968-e325-11ce-bfc1-08002be10318'
  & $nef.FullName --create-device-node --hardware-id 'Root\MttVDD' --class-name 'Display' --class-guid $class
  & $nef.FullName --install-driver --inf-path $inf.FullName
  Start-Sleep -Seconds 4
  Write-Host '4/4 Checking...'
} catch {
  Write-Host ('Something went wrong: ' + $_.Exception.Message) -ForegroundColor Yellow
} finally {
  Remove-Item -Path $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
Write-Host ''
if (Has-Virtual) {
  Write-Host 'Done. The virtual display is installed; GGGH will see it within a few minutes (press Refresh on the PC card).' -ForegroundColor Green
  Write-Host 'Its list of screen sizes (ultrawide ones included) is in C:\VirtualDisplayDriver\vdd_settings.xml. Add a size there if Headless says a mode is missing.'
} else {
  Write-Host 'The virtual display did not show up. Copy everything above and paste it to Claude. By hand: github.com/VirtualDrivers/Virtual-Display-Driver (Virtual Driver Control, then click Install).' -ForegroundColor Yellow
}
Show-Devices
`;

const sha256 = (s: string) => crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
/** What GGGH tells agents to compare themselves against (their files are the same text, byte for byte). */
export const AGENT_SHA256 = sha256(AGENT_PS1);
export const BOOT_SHA256 = sha256(BOOT_PS1);
