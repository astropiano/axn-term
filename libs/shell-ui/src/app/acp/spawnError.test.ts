import { describe, expect, it } from 'vitest';
import { classifySpawnError } from './spawnError';

describe('classifySpawnError', () => {
  it('detects a missing command', () => {
    expect(classifySpawnError('spawn vibe-acp: No such file or directory (os error 2)')).toBe(
      'not-found',
    );
    expect(classifySpawnError(new Error('spawn foo ENOENT'))).toBe('not-found');
    expect(classifySpawnError('os error 2')).toBe('not-found');
  });
  it('detects permission denied', () => {
    expect(classifySpawnError('spawn ./agent: Permission denied (os error 13)')).toBe(
      'permission-denied',
    );
    expect(classifySpawnError('Error: spawn agent EACCES')).toBe('permission-denied');
  });
  it('leaves other errors alone', () => {
    expect(classifySpawnError('os error 22')).toBe('other');
    expect(classifySpawnError('os error 20')).toBe('other');
    expect(classifySpawnError('broken pipe')).toBe('other');
  });
});
