import { describe, expect, it } from 'vitest';
import { processCwdTracksLocation, stripUserHost, windowsCwdFromTitle } from './shellTitle';

describe('stripUserHost', () => {
  it('drops user@host: and keeps the folder', () => {
    expect(stripUserHost('alex@mac: ~/code/axn-term')).toBe('~/code/axn-term');
    expect(stripUserHost('alex@mac.local:~/code')).toBe('~/code');
  });
  it('leaves other titles alone', () => {
    expect(stripUserHost('devin: fix the build')).toBe('devin: fix the build');
    expect(stripUserHost('vim notes@v2.md')).toBe('vim notes@v2.md');
    expect(stripUserHost('alex@mac:')).toBe('alex@mac:');
  });

  it('normalizes MSYS2 titles to Windows paths', () => {
    expect(stripUserHost('UCRT64:/c/Users/alex/proj')).toBe('C:\\Users\\alex\\proj');
    expect(stripUserHost('MINGW64:/d/work')).toBe('D:\\work');
    // Git Bash's default bashrc reports a bare /c/… path (no MSYSTEM).
    expect(stripUserHost('/c/Users/alex')).toBe('C:\\Users\\alex');
  });

  it('does not mistake unix paths for drive letters', () => {
    expect(stripUserHost('/home/alex/proj')).toBe('/home/alex/proj');
    expect(stripUserHost('/usr/bin')).toBe('/usr/bin');
    expect(stripUserHost('alex@host: /home/alex')).toBe('/home/alex');
  });
});

describe('windowsCwdFromTitle', () => {
  it('takes a bare Windows path as the cwd for cmd and powershell', () => {
    expect(windowsCwdFromTitle('C:\\Users\\alex\\proj', 'C:\\Windows\\System32\\cmd.exe')).toBe(
      'C:\\Users\\alex\\proj',
    );
    expect(
      windowsCwdFromTitle(
        'D:\\work\\repo',
        'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      ),
    ).toBe('D:\\work\\repo');
    expect(windowsCwdFromTitle('D:\\work', 'pwsh')).toBe('D:\\work');
    expect(windowsCwdFromTitle('D:\\work', 'PWSH.EXE')).toBe('D:\\work');
  });

  it('accepts UNC paths', () => {
    expect(windowsCwdFromTitle('\\\\server\\share\\dir', 'powershell.exe')).toBe(
      '\\\\server\\share\\dir',
    );
  });

  it('keeps the drive-root separator but strips a trailing one', () => {
    expect(windowsCwdFromTitle('C:\\', 'cmd.exe')).toBe('C:\\');
    expect(windowsCwdFromTitle('C:\\work\\', 'cmd.exe')).toBe('C:\\work');
  });

  it('rejects titles that are not filesystem paths', () => {
    expect(windowsCwdFromTitle('devin: fix the build', 'powershell.exe')).toBeUndefined();
    // PowerShell provider paths are not directories: HKCU:, Env:, etc.
    expect(windowsCwdFromTitle('HKCU:\\Software\\X', 'powershell.exe')).toBeUndefined();
    expect(windowsCwdFromTitle('Env:\\', 'powershell.exe')).toBeUndefined();
  });

  it('reads MSYS-style titles for Git Bash and sh.exe', () => {
    expect(
      windowsCwdFromTitle('MINGW64:/c/work', 'C:\\Program Files\\Git\\bin\\bash.exe'),
    ).toBe('C:\\work');
    expect(
      windowsCwdFromTitle('UCRT64:/d/src', 'C:\\msys64\\usr\\bin\\sh.exe'),
    ).toBe('D:\\src');
    expect(windowsCwdFromTitle('/c/work', 'bash.exe')).toBe('C:\\work');
  });

  it('rejects shells that get no injected cwd report', () => {
    expect(windowsCwdFromTitle('C:\\work', undefined)).toBeUndefined();
    expect(windowsCwdFromTitle('C:\\work', '')).toBeUndefined();
    expect(windowsCwdFromTitle('C:\\work', '/bin/bash')).toBeUndefined();
    expect(windowsCwdFromTitle('C:\\work', 'nu.exe')).toBeUndefined();
  });
});

describe('processCwdTracksLocation', () => {
  it('is false for PowerShell — its location is per-runspace state', () => {
    expect(processCwdTracksLocation('powershell.exe')).toBe(false);
    expect(
      processCwdTracksLocation('C:\\Program Files\\PowerShell\\7\\pwsh.exe'),
    ).toBe(false);
    expect(processCwdTracksLocation('PWSH')).toBe(false);
  });

  it('is false for MSYS/Cygwin exes — cygwin tracks cwd internally', () => {
    expect(processCwdTracksLocation('C:\\Program Files\\Git\\bin\\bash.exe')).toBe(false);
    expect(processCwdTracksLocation('C:\\msys64\\usr\\bin\\sh.exe')).toBe(false);
    expect(processCwdTracksLocation('git-bash.exe')).toBe(false);
  });

  it('is true for cmd and unknown/unix shells', () => {
    expect(processCwdTracksLocation('C:\\Windows\\System32\\cmd.exe')).toBe(true);
    expect(processCwdTracksLocation('/bin/bash')).toBe(true);
    expect(processCwdTracksLocation('bash')).toBe(true);
    expect(processCwdTracksLocation('nu.exe')).toBe(true);
    expect(processCwdTracksLocation(undefined)).toBe(true);
  });
});
