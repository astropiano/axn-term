// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import { dropSessionBuffer, resizeSessionBuffer, serializeTerminal, trackSessionBuffer } from './terminalRegistry';

const written = (id: string, data: string) =>
  new Promise<void>((resolve) => trackSessionBuffer(id).write(data, resolve));

describe('session buffer size', () => {
  // A TUI repaint sized for 230 columns: draw a full-width rule, then step
  // back up one line, erase it and draw the prompt in its place.
  const rule = '─'.repeat(230);
  const repaint = `${rule}\r\n\x1b[1A\x1b[2K\r> prompt`;
  const leftover = '─'.repeat(80);

  it('a buffer sized to the view applies the repaint cleanly', async () => {
    trackSessionBuffer('wide');
    resizeSessionBuffer('wide', 230, 50);
    await written('wide', repaint);
    const replay = (await serializeTerminal('wide')) ?? '';
    expect(replay).toContain('> prompt');
    expect(replay).not.toContain(leftover);
    dropSessionBuffer('wide');
  });

  it('an unsized 80-column buffer keeps rule fragments (the remount bug)', async () => {
    await written('narrow', repaint);
    expect((await serializeTerminal('narrow')) ?? '').toContain(leftover);
    dropSessionBuffer('narrow');
  });
});

describe('device status answers', () => {
  // ConPTY shells (PowerShell, Git Bash) block on ESC[6n before their first
  // prompt — the buffer answers whether or not a view is mounted.
  it('the buffer replies to ESC[6n through its writer', async () => {
    const replies: string[] = [];
    trackSessionBuffer('dsr', { pause() {}, resume() {}, write: (d) => replies.push(d) });
    await written('dsr', '\x1b[6n');
    expect(replies).toEqual(['\x1b[1;1R']);
    dropSessionBuffer('dsr');
  });

  it('the reply carries the buffer cursor position', async () => {
    const replies: string[] = [];
    trackSessionBuffer('dsr-pos', { pause() {}, resume() {}, write: (d) => replies.push(d) });
    await written('dsr-pos', 'line1\r\nline2\r\n\x1b[6n');
    expect(replies).toEqual(['\x1b[3;1R']);
    dropSessionBuffer('dsr-pos');
  });

  it('a buffer without a writer swallows the query silently', async () => {
    await written('dsr-mute', '\x1b[6n');
    dropSessionBuffer('dsr-mute');
  });
});
