import { describe, expect, it, vi } from 'vitest';
import { createFileIfMissing, parseSessionArgs } from './shellCommandSupport';

const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

describe('parseSessionArgs --command', () => {
  it('takes a quoted command line', () => {
    expect(parseSessionArgs('src -n review --command "glab mr view 7"')).toMatchObject({
      path: 'src',
      name: 'review',
      command: 'glab mr view 7',
    });
  });
  it('decodes --command-b64, so mixed quotes and unicode survive', () => {
    const line = `zsh -lic 'claude "review !7 – it’s ready"'`;
    expect(parseSessionArgs(`/tmp/x --command-b64 ${b64(line)}`)).toMatchObject({ path: '/tmp/x', command: line });
  });
  it('rejects malformed base64 and a missing value', () => {
    expect(parseSessionArgs('src --command-b64 %%%').error).toBeDefined();
    expect(parseSessionArgs('src --command').error).toBeDefined();
  });
});

describe('createFileIfMissing', () => {
  const writeFile = () => vi.fn(async () => ({ ok: true }));

  it('creates the file when the backend says it does not exist', async () => {
    const write = writeFile();
    await createFileIfMissing({ statPath: async () => null, writeFile: write }, 'p1', '/w/new.md');
    expect(write).toHaveBeenCalledWith('p1', '/w/new.md', '');
  });

  it('leaves an existing file alone', async () => {
    const write = writeFile();
    const statPath = async () => ({ path: '/w/a.md', isFile: true, isDir: false });
    await createFileIfMissing({ statPath, writeFile: write }, 'p1', '/w/a.md');
    expect(write).not.toHaveBeenCalled();
  });

  it('does not write when the stat failed — a timeout is not "missing"', async () => {
    // Regression: a failed stat counted as "missing" and the empty write
    // truncated the existing file.
    const write = writeFile();
    const statPath = async () => {
      throw new Error('fs-stat timed out');
    };
    await expect(createFileIfMissing({ statPath, writeFile: write }, 'p1', '/w/a.md')).resolves.toBeUndefined();
    expect(write).not.toHaveBeenCalled();
  });

  it('does nothing on a backend that cannot stat', async () => {
    const write = writeFile();
    await createFileIfMissing({ writeFile: write }, 'p1', '/w/a.md');
    expect(write).not.toHaveBeenCalled();
  });
});
