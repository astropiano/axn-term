import { execFile } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setTrackerExec } from './exec';
import { githubProvider } from './github';

/**
 * Read-only smoke test against the real GitHub API through the local `gh`
 * login: `TRACKER_LIVE=1 pnpm exec vitest run tracker.live`. Skipped
 * otherwise. Never mutates anything.
 */
const live = !!process.env.TRACKER_LIVE;

describe.skipIf(!live)('github (live, read-only)', () => {
  beforeAll(() =>
    setTrackerExec(
      (cmd) =>
        new Promise((resolve, reject) =>
          execFile('sh', ['-c', cmd], { maxBuffer: 32 << 20 }, (err, stdout, stderr) =>
            err ? reject(new Error(stderr || err.message)) : resolve(stdout),
          ),
        ),
    ),
  );
  afterAll(() => setTrackerExec(undefined));

  it('lists boards, loads one, lists notifications and opens one in detail', async () => {
    const boards = await githubProvider.listBoards!({});
    console.log('boards', boards.map((b) => `${b.title} (${b.scope})`));
    expect(boards.length).toBeGreaterThan(0);
    const board = await githubProvider.loadBoard!(boards[0], {});
    console.log('columns', board.columns.map((c) => `${c.name}:${board.items.filter((i) => board.placement[i.key] === c.id).length}`));
    expect(board.columns.length).toBeGreaterThan(1);
    const todos = await githubProvider.listTodos!({});
    console.log('todos', todos.length, todos.slice(0, 3).map((t) => `${t.reason} ${t.kind} ${t.itemKey}`));
    const withItem = todos.find((t) => t.itemKey) ?? { itemKey: board.items.find((i) => i.kind !== 'draft')?.key };
    if (withItem.itemKey) {
      const d = await githubProvider.loadDetail!(withItem.itemKey, {});
      console.log('detail', d.item.ref, d.item.status, d.comments.length, 'comments', d.transitions.map((t) => t.id));
      expect(d.item.key).toBe(withItem.itemKey);
    }
  }, 60_000);
});
