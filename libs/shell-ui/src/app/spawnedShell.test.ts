import { describe, expect, it, vi } from 'vitest';
import { stampSpawnedShell } from './spawnedShell';

const backend = (shell?: string) => ({
  getDefaultShell: vi.fn(async () => shell ?? '/bin/zsh'),
});

describe('stampSpawnedShell', () => {
  it('stamps the configured defaultShell for a default-created session', async () => {
    const update = vi.fn();
    await stampSpawnedShell({
      backend: backend(),
      session: {},
      defaultShell: 'C:\\Program Files\\Git\\bin\\bash.exe',
      update,
    });
    expect(update).toHaveBeenCalledWith({ shell: 'C:\\Program Files\\Git\\bin\\bash.exe' });
  });

  it('falls back to the backend-resolved shell', async () => {
    const update = vi.fn();
    await stampSpawnedShell({
      backend: backend('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
      session: {},
      defaultShell: '',
      update,
    });
    expect(update).toHaveBeenCalledWith({
      shell: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    });
  });

  it('keeps an explicitly chosen shell untouched', async () => {
    const update = vi.fn();
    const b = backend();
    await stampSpawnedShell({
      backend: b,
      session: { shell: 'C:\\Windows\\System32\\cmd.exe' },
      defaultShell: 'pwsh',
      update,
    });
    expect(update).not.toHaveBeenCalled();
    expect(b.getDefaultShell).not.toHaveBeenCalled();
  });

  it('skips remote sessions — the host default wins there', async () => {
    const update = vi.fn();
    await stampSpawnedShell({
      backend: backend(),
      session: { remote: { hostId: 'h1' } },
      defaultShell: 'pwsh',
      update,
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('stamps nothing when nothing resolves', async () => {
    const update = vi.fn();
    await stampSpawnedShell({
      backend: { getDefaultShell: vi.fn(async () => undefined) },
      session: {},
      update,
    });
    expect(update).not.toHaveBeenCalled();
  });
});
