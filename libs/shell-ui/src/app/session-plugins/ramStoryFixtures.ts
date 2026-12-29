import { attributeStacks, type RamProcess, type RamSnapshot, type RamStack } from './ramModel';

const MB = 1024;
const GB = 1024 * MB;
let pid = 1000;
const proc = (name: string, mb: number, children: RamProcess[] = [], command?: string): RamProcess => ({
  pid: (pid += 7),
  name,
  command,
  rssKb: Math.round(mb * MB),
  children,
});
const ctr = (service: string, mb: number, project: string) => ({ id: `${project}-${service}-1`, name: `${project}-${service}-1`, service, rssKb: Math.round(mb * MB) });

/** What the machine runs: stacks as docker reports them — not yet attributed. */
const STACKS: RamStack[] = [
  {
    project: 'orders',
    workingDir: '/work/orders-api/deploy',
    containers: [ctr('api', 2380, 'orders'), ctr('postgres', 780, 'orders'), ctr('auth', 640, 'orders'), ctr('mailpit', 38, 'orders')],
  },
  {
    project: 'billing',
    workingDir: '/work/billing',
    containers: [ctr('database', 910, 'billing'), ctr('query', 610, 'billing'), ctr('ingestion', 540, 'billing'), ctr('migration', 120, 'billing')],
  },
  {
    project: 'demo-shop',
    workingDir: '/home/me/old/demo-shop',
    containers: [ctr('redis', 96, 'demo-shop'), ctr('mongo', 420, 'demo-shop')],
  },
];

const sessionDefs = [
  {
    sessionId: 's-web',
    name: 'storefront · checkout redesign',
    cwd: '/work/storefront',
    relatedFolders: [] as string[],
    processes: [
      proc('zsh', 11, [
        proc('claude', 486, [proc('node', 142, [], 'node /opt/mcp/browser'), proc('rg', 9)]),
        proc('node', 640, [proc('esbuild', 84), proc('node', 210, [], 'vite --port 5173')], 'pnpm dev'),
        proc('cargo', 310, [proc('rustc', 1620)]),
      ]),
    ],
  },
  {
    sessionId: 's-api',
    name: 'orders-api',
    cwd: '/work/orders-api',
    relatedFolders: ['/work/platform-docs'],
    processes: [proc('zsh', 10, [proc('claude', 531), proc('java', 2140, [], 'mvn -pl core test')])],
  },
  {
    sessionId: 's-review',
    name: '!42 fix(billing): apply payments in the order received',
    cwd: '/work/worktrees/billing-mr-42',
    relatedFolders: ['/work/billing'],
    processes: [proc('zsh', 9, [proc('claude', 612, [proc('node', 150)]), proc('java', 880)])],
  },
  {
    sessionId: 's-notes',
    name: 'notes',
    cwd: '/home/me/notes',
    relatedFolders: [],
    processes: [proc('zsh', 8, [proc('claude', 402)])],
  },
  {
    sessionId: 's-scripts',
    name: 'scripts',
    cwd: '/work/scripts',
    relatedFolders: [],
    processes: [proc('zsh', 8)],
  },
  {
    // many tiny processes: slivers on the map, readable only by hover or click
    sessionId: 's-many',
    name: 'ci watcher',
    cwd: '/work/ci-watch',
    relatedFolders: [] as string[],
    processes: [
      proc('zsh', 9, [
        proc('claude', 380),
        ...Array.from({ length: 14 }, (_, i) => proc(['sleep', 'tail', 'jq', 'git', 'rg', 'fswatch', 'curl'][i % 7], 2 + (i % 5))),
      ]),
    ],
  },
  {
    sessionId: 's-hotfix',
    name: 'PAY-17 · retry config',
    cwd: '/work/worktrees/PAY-17',
    relatedFolders: [],
    processes: [proc('zsh', 9, [proc('claude', 356, [proc('node', 98)])])],
  },
];

export function ramSnapshot(over: Partial<RamSnapshot> = {}): RamSnapshot {
  const { bySession, unattributed } = attributeStacks(sessionDefs, STACKS);
  return {
    totalKb: 32 * GB,
    availableKb: Math.round(9.4 * GB),
    swapTotalKb: 8 * GB,
    swapUsedKb: Math.round(2.2 * GB),
    appRssKb: Math.round(1.1 * GB),
    sessions: sessionDefs.map((s) => ({
      sessionId: s.sessionId,
      name: s.name,
      cwd: s.cwd,
      processes: s.processes,
      stacks: bySession.get(s.sessionId) ?? [],
    })),
    unattributed,
    ...over,
  };
}
