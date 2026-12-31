import { describe, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@tauri-apps/api/core', async (orig) => ({
  ...(await orig<typeof import('@tauri-apps/api/core')>()),
  invoke,
}));

import { parseOutputFrame, TauriBackend } from './tauri';

function frame(id: string, data: number[]): ArrayBuffer {
  const idBytes = new TextEncoder().encode(id);
  const out = new Uint8Array(2 + idBytes.length + data.length);
  out[0] = idBytes.length >> 8;
  out[1] = idBytes.length & 0xff;
  out.set(idBytes, 2);
  out.set(data, 2 + idBytes.length);
  return out.buffer;
}

describe('parseOutputFrame', () => {
  it('splits the session id from the raw output bytes', () => {
    const { sessionId, data } = parseOutputFrame(frame('3f2a-session', [0x1b, 0x5b, 0x41, 0xe2, 0x82]));
    expect(sessionId).toBe('3f2a-session');
    expect([...data]).toEqual([0x1b, 0x5b, 0x41, 0xe2, 0x82]);
  });

  it('handles empty output and ids longer than 255 bytes', () => {
    const id = 'x'.repeat(300);
    const { sessionId, data } = parseOutputFrame(new Uint8Array(frame(id, [])));
    expect(sessionId).toBe(id);
    expect(data.length).toBe(0);
  });
});

describe('TauriBackend.saveDroppedFile', () => {
  it('sends the bytes as a raw IPC body and the name percent-encoded in a header', async () => {
    invoke.mockResolvedValueOnce('/run/user/1000/axn-term-drops/1/my shot.png');
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const path = await new TauriBackend().saveDroppedFile('s1', 'my shot ä.png', bytes);
    expect(path).toBe('/run/user/1000/axn-term-drops/1/my shot.png');
    expect(invoke).toHaveBeenCalledWith('save_dropped_file', bytes, {
      headers: { 'x-file-name': 'my%20shot%20%C3%A4.png' },
    });
  });
});

describe('TauriBackend folder and program questions', () => {
  it('sends the questions of one task as one call and hands each its own answer', async () => {
    invoke.mockReset();
    invoke.mockResolvedValueOnce([{ Ok: '/a' }, { Ok: null }, { Err: 'session not found' }, { Ok: 'vim' }]);
    const b = new TauriBackend();
    const answers = await Promise.allSettled([
      b.getCwd('s1'),
      b.getForegroundProcess('s1'),
      b.getForegroundProcess('gone'),
      b.getForegroundProcess('s2'),
    ]);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('query_sessions', {
      queries: [['cwd', 's1'], ['process', 's1'], ['process', 'gone'], ['process', 's2']],
    });
    expect(answers).toEqual([
      { status: 'fulfilled', value: '/a' },
      { status: 'fulfilled', value: null },
      { status: 'rejected', reason: 'session not found' },
      { status: 'fulfilled', value: 'vim' },
    ]);
  });

  it('asks again after a failed call', async () => {
    invoke.mockReset();
    invoke.mockRejectedValueOnce('no').mockResolvedValueOnce([{ Ok: '/b' }]);
    const b = new TauriBackend();
    await expect(b.getCwd('s1')).rejects.toBe('no');
    await expect(b.getCwd('s1')).resolves.toBe('/b');
  });
});
