import { describe, expect, it } from 'vitest';
import { stripUserHost } from './shellTitle';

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
