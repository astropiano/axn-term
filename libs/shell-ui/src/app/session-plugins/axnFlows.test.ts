// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import type { DirEntry } from '@axn-term/session-backend';
import {
  discoverFlows,
  flowMatches,
  flowReportSummary,
  formatDuration,
  formatFlowTimestamp,
  isFlowFileName,
  latestReportFor,
  parseFlowFeature,
  parseFlowSteps,
  parseFlowXml,
  type FlowProbe,
} from './axnFlows';

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<flows>
  <flow name="example - how late is it" orchestrator="steps/orch.ts">
    <description>
      Example flow - about asking about current time
    </description>
    <scenarios>
      <scenario name="app-dev" service="app-server" adapter="http">
        <readiness path="/health" expected="ok"/>
      </scenario>
      <scenario name="app-full" adapter="tsAdapter"/>
    </scenarios>
    <setup>
      <models>
        <model provider="ollama" name="llama3.1:latest"/>
        <model provider="openai" name="gpt-4o"/>
      </models>
    </setup>
    <tags><tag>e2e</tag><tag>app/chat</tag></tags>
    <steps>
      <usermessage>What time is it?</usermessage>
      <assertions>
        <assert that="num_responses" value="1"/>
        <assert that="contains" value="time"/>
      </assertions>
    </steps>
  </flow>
  <flow name="second flow" adapter="axn-term">
    <steps><step adapter="x" action="y"/></steps>
  </flow>
</flows>`;

const FEATURE = `---
scenarios:
  - name: app-dev
    service: app-server
    adapter: http
models:
  - { provider: ollama, name: llama3.1:latest }
adapter: restAdapter
---

Feature: app chat

  Background:
    Given step "db-cleanup"

  @smoke
  Scenario: asking about the time
    Check the clock answer.
    When the user says "What time is it?"
    Then the output contains "time"
    And there is 1 response

  Scenario Outline: greeting <user>
    When the user says "hi <user>"
    Then the output contains "hello"

    Examples:
      | user |
      | mom  |
`;

const REPORT = JSON.stringify({
  timestamp: '2026-12-24T09-57-38-027Z',
  durationMs: 45200,
  git: { branch: 'main', commit: 'abc123def456', clean: true },
  flows: [
    {
      flow: 'example - how late is it',
      model: { provider: 'ollama', name: 'llama3.1:latest' },
      passed: true,
      durationMs: 12000,
      assertions: [
        { that: 'num_responses', value: '1', passed: true, actual: '1' },
        { that: 'contains', value: 'time', passed: true },
      ],
      metrics: [{ id: 'setup', name: 'duration', value: 800, unit: 'ms' }],
    },
    {
      flow: 'second flow',
      model: { provider: 'ollama', name: 'llama3.1:latest' },
      passed: false,
      durationMs: 4000,
      error: 'scenario did not start',
      assertions: [{ that: 'contains', value: 'done', passed: false, actual: 'timeout' }],
    },
  ],
});

describe('parseFlowXml', () => {
  it('parses flows with description, scenarios, adapters, models, tags', () => {
    const flows = parseFlowXml('/r/flows/e2e.xml', '/r', XML, 'project');
    expect(flows).toHaveLength(2);
    const f = flows[0];
    expect(f.name).toBe('example - how late is it');
    expect(f.description).toContain('current time');
    expect(f.file).toBe('/r/flows/e2e.xml');
    expect(f.fileName).toBe('e2e.xml');
    expect(f.rootName).toBe('r');
    expect(f.scope).toBe('project');
    expect(f.scenarioNames).toEqual(['app-dev', 'app-full']);
    expect(f.adapters).toEqual(['http', 'tsAdapter']);
    expect(f.models).toEqual(['ollama/llama3.1:latest', 'openai/gpt-4o']);
    expect(f.tags).toEqual(['e2e', 'app/chat']);
    expect(f.stepCount).toBeGreaterThan(0);
    expect(flows[1].name).toBe('second flow');
    expect(flows[1].adapters).toEqual(['axn-term']);
  });

  it('skips flow elements without a name', () => {
    expect(parseFlowXml('/r/f.xml', '/r', '<flows><flow><steps/></flow></flows>', 'global')).toEqual([]);
  });
});

describe('parseFlowFeature', () => {
  it('parses scenarios and frontmatter', () => {
    const flows = parseFlowFeature('/r/flows/app.feature', '/r', FEATURE, 'project');
    expect(flows).toHaveLength(2);
    const f = flows[0];
    expect(f.name).toBe('asking about the time');
    expect(f.description).toBe('Check the clock answer.');
    expect(f.scenarioNames).toEqual(['app-dev']);
    expect(f.adapters).toEqual(['restAdapter', 'http']);
    expect(f.models).toEqual(['ollama/llama3.1:latest']);
    expect(f.tags).toContain('smoke');
    expect(f.stepCount).toBe(3);
    expect(flows[1].name).toBe('greeting <user>');
    expect(flows[1].stepCount).toBe(2);
  });
});

describe('flowReportSummary', () => {
  it('summarizes a report file with label from filename', () => {
    const s = flowReportSummary('/r/flows/.reports/flow-report-baseline-2026-12-24T09-57-38-027Z.json', '/r', REPORT);
    expect(s).toMatchObject({
      fileName: 'flow-report-baseline-2026-12-24T09-57-38-027Z.json',
      timestamp: '2026-12-24T09-57-38-027Z',
      label: 'baseline',
      total: 2,
      passed: 1,
      flowNames: ['example - how late is it', 'second flow'],
      rootName: 'r',
    });
  });

  it('returns null on unparseable json', () => {
    expect(flowReportSummary('/r/flows/.reports/flow-report-x.json', '/r', 'nope')).toBeNull();
    expect(flowReportSummary('/r/flows/.reports/flow-report-x.json', '/r', '{}')).toBeNull();
  });
});

describe('formatFlowTimestamp / formatDuration', () => {
  it('converts the dashed timestamp to a readable date', () => {
    expect(formatFlowTimestamp('2026-09-05T09-57-38-027Z')).toMatch(/2026/);
    expect(formatFlowTimestamp('garbage')).toBe('garbage');
  });
  it('formats durations', () => {
    expect(formatDuration(420)).toBe('420ms');
    expect(formatDuration(45200)).toBe('45.2s');
    expect(formatDuration(undefined)).toBe('—');
  });
});

describe('latestReportFor / flowMatches / isFlowFileName', () => {
  it('finds the newest report containing the flow', () => {
    const flows = parseFlowXml('/r/flows/e2e.xml', '/r', XML, 'project');
    const older = flowReportSummary('/r/flows/.reports/flow-report-2026-12-01T00-00-00Z.json', '/r', REPORT)!;
    const newer = flowReportSummary('/r/flows/.reports/flow-report-2026-12-24T09-57-38-027Z.json', '/r', REPORT)!;
    const hit = latestReportFor(flows[0], [newer, older]);
    expect(hit?.fileName).toBe(newer.fileName);
    expect(latestReportFor(flows[1], [newer, older])).not.toBeNull();
    expect(latestReportFor({ ...flows[0], name: 'other' }, [newer, older])).toBeNull();
  });

  it('matches by name/file/repo/description/tag', () => {
    const f = parseFlowXml('/r/flows/e2e.xml', '/r', XML, 'project')[0];
    expect(flowMatches(f, '')).toBe(true);
    expect(flowMatches(f, 'how late')).toBe(true);
    expect(flowMatches(f, 'e2e.xml')).toBe(true);
    expect(flowMatches(f, 'app/chat')).toBe(true);
    expect(flowMatches(f, 'nope')).toBe(false);
  });

  it('accepts flow file extensions', () => {
    expect(isFlowFileName('a.xml')).toBe(true);
    expect(isFlowFileName('b.feature')).toBe(true);
    expect(isFlowFileName('c.json')).toBe(false);
    expect(isFlowFileName('steps.ts')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// discoverFlows — fixture filesystem behind a fake probe
// ---------------------------------------------------------------------------

const DIR = (name: string): DirEntry => ({ name, isDirectory: true, isFile: false }) as DirEntry;
const FILE = (name: string): DirEntry => ({ name, isDirectory: false, isFile: true }) as DirEntry;

function fakeProbe(fs: Record<string, string | string[]>, execMap: Record<string, string> = {}): FlowProbe {
  const dirOf = (path: string) => fs[path];
  return {
    exec: (cmd, cwd) => {
      if (cmd === 'git rev-parse --show-toplevel') {
        const at = cwd ?? '';
        const root = Object.keys(execMap).find((r) => at.startsWith(r));
        return Promise.resolve(root ? `${root}\n` : '');
      }
      if (cmd === 'printf %s "$HOME"') return Promise.resolve('/home/u');
      return Promise.resolve(execMap[cmd] ?? '');
    },
    readFile: (path) => {
      const v = fs[path];
      return typeof v === 'string' ? Promise.resolve(v) : Promise.reject(new Error(`ENOENT ${path}`));
    },
    listDir: (path) => {
      const v = dirOf(path);
      return Array.isArray(v)
        ? Promise.resolve(v.map((n) => (n.endsWith('/') ? DIR(n.slice(0, -1)) : FILE(n))))
        : Promise.resolve(null);
    },
  };
}

const REPORT_OLDER = REPORT.replace('2026-12-24T09-57-38-027Z', '2026-12-20T00-00-00-000Z');

const FS: Record<string, string | string[]> = {
  '/repo': ['flows/', 'scenarios/', '.axn-dev/', 'src/'],
  '/repo/scenarios': ['app-dev/', 'app-full/'],
  '/repo/flows': ['e2e.xml', 'app.feature'],
  '/repo/flows/e2e.xml': XML,
  '/repo/flows/app.feature': FEATURE,
  '/repo/flows/.reports': ['flow-report-2026-12-24T09-57-38-027Z.json', 'flow-report-2026-12-20T00-00-00-000Z.json', 'notes.txt'],
  '/repo/flows/.reports/flow-report-2026-12-24T09-57-38-027Z.json': REPORT,
  '/repo/flows/.reports/flow-report-2026-12-20T00-00-00-000Z.json': REPORT_OLDER,
  '/home/u/.axn-dev/config.yaml': 'integration:\n  - /int-repo\n',
  '/int-repo/flows': ['global.xml'],
  '/int-repo/flows/global.xml': `<flows>
    <flow name="global app check"><scenarios><scenario name="app-dev" adapter="http"/></scenarios><steps><usermessage>hi</usermessage></steps></flow>
    <flow name="unrelated check"><scenarios><scenario name="other-scenario" adapter="http"/></scenarios><steps><usermessage>hi</usermessage></steps></flow>
    <flow name="mentions repo"><description>tests /repo via its name</description><steps><usermessage>repo</usermessage></steps></flow>
  </flows>`,
  '/int-repo/flows/.reports': ['flow-report-2026-12-23T00-00-00-000Z.json'],
  '/int-repo/flows/.reports/flow-report-2026-12-23T00-00-00-000Z.json': REPORT.replace('2026-12-24T09-57-38-027Z', '2026-12-23T00-00-00-000Z'),
};

describe('discoverFlows', () => {
  it('finds project flows, related global flows and reports', async () => {
    const probe = fakeProbe(FS, { '/repo': '' });
    const data = await discoverFlows(probe, { cwd: '/repo/sub' });
    expect(data.error).toBeUndefined();
    expect(data.root).toBe('/repo');
    expect(data.repoName).toBe('repo');
    expect(data.repoScenarios.sort()).toEqual(['app-dev', 'app-full']);

    const project = data.flows.filter((f) => f.scope === 'project');
    expect(project.map((f) => f.name)).toEqual([
      'asking about the time',
      'example - how late is it',
      'greeting <user>',
      'second flow',
    ]);

    // Related globals: scenario name match (app-dev) or text mentions 'repo'.
    const globals = data.flows.filter((f) => f.scope === 'global');
    expect(globals.map((f) => f.name).sort()).toEqual(['global app check', 'mentions repo']);
    expect(globals.every((f) => f.related)).toBe(true);

    // Reports from all scanned roots, newest first.
    expect(data.reports.map((r) => r.fileName)).toEqual([
      'flow-report-2026-12-24T09-57-38-027Z.json',
      'flow-report-2026-12-23T00-00-00-000Z.json',
      'flow-report-2026-12-20T00-00-00-000Z.json',
    ]);
    expect(data.reports[0].passed).toBe(1);
  });

  it('reports an error outside a git repository', async () => {
    const data = await discoverFlows(fakeProbe({}), { cwd: '/tmp' });
    expect(data.error).toBe('not inside a git repository');
    expect(data.flows).toEqual([]);
  });

  it('honors paths.flows overrides', async () => {
    const fs = {
      ...FS,
      '/repo/.axn-dev/config.yaml': 'paths:\n  flows: qa/flows\n  scenarios: qa/scenarios\n',
      '/repo/qa/flows': ['e2e.xml'],
      '/repo/qa/flows/e2e.xml': XML,
      '/repo/qa/scenarios': ['qa-scenario/'],
      '/repo/qa/flows/.reports': [] as string[],
    };
    const data = await discoverFlows(fakeProbe(fs, { '/repo': '' }), { cwd: '/repo' });
    const names = data.flows.map((f) => f.name);
    expect(names).toContain('example - how late is it');
    expect(data.repoScenarios).toEqual(['qa-scenario']);
    // The local override means the default flows/ dir is not scanned twice.
    expect(data.flows.filter((f) => f.scope === 'project')).toHaveLength(2);
  });
});

describe('parseFlowSteps', () => {
  it('keeps <assertions> blocks in document order as verify steps', () => {
    const steps = parseFlowSteps(XML)!;
    const flow = steps.get('example - how late is it')!;
    expect(flow.map((s) => s.type)).toEqual(['usermessage', 'assertions']);
    expect(flow[0].value).toBe('What time is it?');
    expect(flow[1].assertions).toEqual([
      { that: 'num_responses', value: '1', description: undefined },
      { that: 'contains', value: 'time', description: undefined },
    ]);
  });

  it('keeps per-step args and adapter', () => {
    const step = parseFlowSteps(XML)!.get('second flow')![0];
    expect(step.adapter).toBe('x');
    expect(step.args).toEqual({ action: 'y' });
  });

  it('groups container children and step-scoped asserts', () => {
    const xml = `<flows><flow name="containers"><steps>
      <video name="seg">
        <step src="a.ts"/>
        <assertions><assert that="contains" value="ok"/></assertions>
      </video>
      <script src="check.ts"><assert that="exit" value="0"/></script>
      <repeat num="3" success="80%"><step src="b.ts"/></repeat>
      <metric name="m" collect="duration, heap"><stopwatch name="inner"><step src="c.ts"/></stopwatch></metric>
    </steps></flow></flows>`;
    const steps = parseFlowSteps(xml)!.get('containers')!;
    expect(steps.map((s) => s.type)).toEqual(['video', 'script', 'repeat', 'metric']);
    expect(steps[0].children!.map((c) => c.type)).toEqual(['step', 'assertions']);
    expect(steps[1].assertions).toEqual([{ that: 'exit', value: '0', description: undefined }]);
    expect(steps[2]).toMatchObject({ num: 3, success: 0.8 });
    expect(steps[3].collect).toEqual(['duration', 'heap']);
    expect(steps[3].children![0].type).toBe('stopwatch');
  });

  it('keeps <assertions> written directly under <flow>, in document order', () => {
    const xml = `<flows><flow name="flow-level asserts">
      <description>d</description>
      <scenarios><scenario name="s" adapter="x"/></scenarios>
      <assertions><assert that="contains" value="early"/></assertions>
      <steps><step src="a.ts"/></steps>
      <assertions desc="post"><assert that="exitCode" value="0"/><assert that="contains" value="done"/></assertions>
      <assert that="contains" value="loose"/>
    </flow></flows>`;
    const steps = parseFlowSteps(xml)!.get('flow-level asserts')!;
    expect(steps.map((s) => s.type)).toEqual(['assertions', 'step', 'assertions', 'assertions']);
    expect(steps[0].assertions).toEqual([{ that: 'contains', value: 'early', description: undefined }]);
    expect(steps[2].assertions).toEqual([
      { that: 'exitCode', value: '0', description: 'post' },
      { that: 'contains', value: 'done', description: 'post' },
    ]);
    expect(steps[3].assertions).toEqual([{ that: 'contains', value: 'loose', description: undefined }]);
  });

  it('returns null on malformed XML', () => {
    expect(parseFlowSteps('<flows><flow name="x"><steps><step></flows>')).toBeNull();
  });
});
