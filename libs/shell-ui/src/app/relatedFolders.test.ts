import { describe, expect, it } from 'vitest';
import type { ShellSession } from '../types';
import {
  addRelatedFolder,
  checkRelatedFolders,
  missingRelatedFolders,
  normalizeRelatedPath,
  readRelatedFolders,
  relateFolderPatch,
  removeRelatedFolder,
} from './relatedFolders';

const session = (extra: Partial<ShellSession>): ShellSession =>
  ({ id: 's', workspaceId: 'w', name: 's', topic: '', summary: '', tasks: [], progress: 0, output: '', ...extra }) as ShellSession;

describe('related folders', () => {
  it('hands on only folders that were checked and exist', () => {
    const s = session({
      relatedFolders: ['/a/docs', '/a/gone', '/a/unchecked'],
      relatedFolderInfo: { '/a/docs': { exists: true }, '/a/gone': { exists: false } },
    });
    expect(readRelatedFolders(s)).toEqual([{ path: '/a/docs', name: 'docs', repo: undefined }]);
    expect(missingRelatedFolders(s)).toEqual(['/a/gone']);
  });

  it('checks each folder: a directory exists, a file or a missing path does not', async () => {
    const stats: Record<string, { isDir: boolean; isFile: boolean; path: string }> = {
      '/a/dir': { path: '/a/dir', isDir: true, isFile: false },
      '/a/file': { path: '/a/file', isDir: false, isFile: true },
    };
    const info = await checkRelatedFolders(
      ['/a/dir', '/a/file', '/a/none'],
      async (p) => stats[p] ?? null,
      async (p) => (p === '/a/dir' ? ({ name: 'dir', branch: 'main' } as never) : null),
    );
    expect(info).toEqual({
      '/a/dir': { exists: true, repo: { name: 'dir', branch: 'main' } },
      '/a/file': { exists: false },
      '/a/none': { exists: false },
    });
  });

  it('a failing stat counts as missing', async () => {
    const info = await checkRelatedFolders(['/x'], () => Promise.reject(new Error('denied')), async () => null);
    expect(info['/x']).toEqual({ exists: false });
  });

  it('adds absolute paths once, never the session folder itself', () => {
    const s = session({ cwd: '/w/main', relatedFolders: ['/w/docs'] });
    expect(addRelatedFolder(s, '/w/ui/')).toEqual(['/w/docs', '/w/ui']);
    expect(addRelatedFolder(s, '/w/docs')).toEqual(['/w/docs']);
    expect(addRelatedFolder(s, 'relative/path')).toEqual(['/w/docs']);
    expect(addRelatedFolder(s, '/w/main')).toEqual(['/w/docs']);
    expect(removeRelatedFolder(s, '/w/docs')).toEqual([]);
    expect(normalizeRelatedPath('  /a/b//  ')).toBe('/a/b');
  });
});

describe('relateFolderPatch', () => {
  it('adds a picked folder, normalized, and marks it existing', () => {
    const s = session({ cwd: '/w/own', relatedFolders: ['/w/a'], relatedFolderInfo: { '/w/a': { exists: false } } });
    expect(relateFolderPatch(s, '/w/b/')).toEqual({
      relatedFolders: ['/w/a', '/w/b'],
      relatedFolderInfo: { '/w/a': { exists: false }, '/w/b': { exists: true } },
    });
  });

  it('is null for a folder already related, the own folder, or a relative path', () => {
    const s = session({ cwd: '/w/own', relatedFolders: ['/w/a'] });
    expect(relateFolderPatch(s, '/w/a')).toBeNull();
    expect(relateFolderPatch(s, '/w/own')).toBeNull();
    expect(relateFolderPatch(s, 'rel')).toBeNull();
  });
});
