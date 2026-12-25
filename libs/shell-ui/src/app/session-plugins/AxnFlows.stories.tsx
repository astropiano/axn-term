import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { useState } from 'react';
import { TooltipHost } from '../Tooltip';
import { StoryShellProviders } from '../storyMocks';
import { FlowsView, type FlowsViewActions } from './axnFlowsView';
import type { FlowEntry, FlowReport, FlowReportFile, FlowsData } from './axnFlows';
import { fixtureEvidenceBytes } from './AxnFlows.evidence.fixture';

const FLOWS: FlowEntry[] = [
  {
    key: '/repo/flows/e2e.xml::TCalendar E2E (login, create, move)',
    name: 'TCalendar E2E (login, create, move)',
    file: '/repo/flows/e2e.xml',
    fileName: 'e2e.xml',
    root: '/repo',
    rootName: 'tcalendar-frontend',
    scope: 'project',
    description:
      'First real local flow: log in through Keycloak, create a calendar event in the current week, then move it to a later time.',
    adapters: ['tsAdapter'],
    models: [],
    scenarioNames: ['tcal1-full'],
    tags: ['e2e', 'tcal/full'],
    stepCount: 7,
  },
  {
    key: '/repo/flows/chat.xml::example - how late is it',
    name: 'example - how late is it',
    file: '/repo/flows/chat.xml',
    fileName: 'chat.xml',
    root: '/repo',
    rootName: 'tcalendar-frontend',
    scope: 'project',
    description: 'Example flow — about asking about current time.',
    adapters: ['http'],
    models: ['ollama/llama3.1:latest', 'openai/gpt-4o'],
    scenarioNames: ['tcal1-mock'],
    tags: [],
    stepCount: 3,
  },
  {
    key: '/repo/flows/device.feature::login on the device',
    name: 'login on the device',
    file: '/repo/flows/device.feature',
    fileName: 'device.feature',
    root: '/repo',
    rootName: 'tcalendar-frontend',
    scope: 'project',
    description: 'Boot the device firmware and sign in.',
    adapters: ['tsAdapter'],
    models: [],
    scenarioNames: [],
    tags: ['smoke'],
    stepCount: 5,
  },
  {
    key: '/int/flows/global.xml::app full check',
    name: 'app full check',
    file: '/int/flows/global.xml',
    fileName: 'global.xml',
    root: '/int',
    rootName: 'tcalendar-integration',
    scope: 'global',
    related: true,
    description: 'Runs the tcal1-full scenario owned by this repo.',
    adapters: ['http', 'tsAdapter'],
    models: ['ollama/llama3.1:latest'],
    scenarioNames: ['tcal1-full'],
    tags: ['nightly'],
    stepCount: 4,
  },
  {
    key: '/int/flows/git.xml::git-context',
    name: 'git-context',
    file: '/int/flows/git.xml',
    fileName: 'git.xml',
    root: '/int',
    rootName: 'tcalendar-integration',
    scope: 'global',
    related: true,
    description: 'CLI integration: verify git branch is present in context.',
    adapters: ['cliAdapter'],
    models: ['ollama/llama3.1:latest'],
    scenarioNames: [],
    tags: [],
    stepCount: 2,
  },
];

const REPORTS: FlowReportFile[] = [
  {
    file: '/repo/flows/.reports/flow-report-baseline-2026-12-24T09-57-38-027Z.json',
    fileName: 'flow-report-baseline-2026-12-24T09-57-38-027Z.json',
    root: '/repo',
    rootName: 'tcalendar-frontend',
    timestamp: '2026-12-24T09-57-38-027Z',
    label: 'baseline',
    total: 3,
    passed: 2,
    flowNames: ['TCalendar E2E (login, create, move)', 'example - how late is it', 'app full check'],
  },
  {
    file: '/int/flows/.reports/flow-report-2026-12-23T18-10-05-441Z.json',
    fileName: 'flow-report-2026-12-23T18-10-05-441Z.json',
    root: '/int',
    rootName: 'tcalendar-integration',
    timestamp: '2026-12-23T18-10-05-441Z',
    total: 1,
    passed: 1,
    flowNames: ['git-context'],
  },
  {
    file: '/repo/flows/.reports/flow-report-2026-12-20T08-01-12-900Z.json',
    fileName: 'flow-report-2026-12-20T08-01-12-900Z.json',
    root: '/repo',
    rootName: 'tcalendar-frontend',
    timestamp: '2026-12-20T08-01-12-900Z',
    total: 2,
    passed: 2,
    flowNames: ['TCalendar E2E (login, create, move)', 'example - how late is it'],
  },
];

export const REPORT_DETAIL: FlowReport = {
  timestamp: '2026-12-24T09-57-38-027Z',
  durationMs: 96400,
  label: 'baseline',
  git: { branch: 'feat/axn-flows', commit: '4dfe63c9a18f', clean: false },
  flows: [
    {
      flow: 'TCalendar E2E (login, create, move)',
      model: { provider: 'ollama', name: 'llama3.1:latest' },
      passed: true,
      durationMs: 61200,
      assertions: [
        { that: 'num_responses', value: '1', passed: true, actual: '1' },
        { that: 'contains', value: 'event created', passed: true },
        {
          that: 'script',
          value: 'steps/verify-moved.ts',
          passed: true,
          actual: 'exit 0',
          description: 'event moved to the later slot',
        },
      ],
      metrics: [
        { id: 'login', name: 'duration', value: 4210, unit: 'ms' },
        { id: 'create', name: 'duration', value: 980, unit: 'ms' },
      ],
      manualSteps: [
        {
          stepIndex: 0,
          stepType: 'check',
          stepDescription: 'log in through Keycloak',
          response: 'logged in as alex',
          passed: true,
        },
        {
          stepIndex: 1,
          stepType: 'check',
          stepDescription: 'move the event to a later time',
          response: 'event moved',
          passed: true,
          notes: 'dragged from 10:00 to 13:00',
        },
      ],
      evidence: [
        { kind: 'picture', name: 'after-login', path: '/repo/flows/.reports/evidence/e2e-2026-12-24T09-57-38-027Z/000-after-login.png', stepIndex: 0 },
        { kind: 'video', name: 'move-event', path: '/repo/flows/.reports/evidence/e2e-2026-12-24T09-57-38-027Z/move-event.webm', stepIndex: 1 },
        { kind: 'trace', name: 'trace', path: '/repo/flows/.reports/evidence/e2e-2026-12-24T09-57-38-027Z/trace.zip' },
      ],
    },
    {
      flow: 'example - how late is it',
      model: { provider: 'ollama', name: 'llama3.1:latest' },
      passed: true,
      durationMs: 11999,
      assertions: [
        { that: 'num_responses', value: '1', passed: true, actual: '1' },
        { that: 'contains', value: 'time', passed: true },
      ],
      response: 'It is 9:57 in the morning. The current time is 09:57.',
    },
    {
      flow: 'app full check',
      model: { provider: 'ollama', name: 'llama3.1:latest' },
      passed: false,
      durationMs: 23200,
      assertions: [
        { that: 'contains', value: 'healthy', passed: false, actual: 'connection refused' },
        {
          that: 'repeat',
          value: '10/8',
          passed: false,
          repeat: {
            runs: 10,
            succeeded: 6,
            needed: 8,
            failures: ['iteration 3: timeout', 'iteration 7: wrong answer'],
          },
        },
      ],
      error: 'scenario tcal1-full: readiness probe timed out after 60s',
    },
  ],
};

const baseData: FlowsData = {
  cwd: '/repo',
  root: '/repo',
  repoName: 'tcalendar-frontend',
  repoScenarios: ['tcal1-full', 'tcal1-mock'],
  flows: FLOWS,
  reports: REPORTS,
  scannedRoots: ['/repo', '/int'],
};

function Example({
  data = baseData,
  report = null,
  flow = null,
  detail = REPORT_DETAIL,
  width = 960,
}: {
  data?: FlowsData;
  report?: FlowReportFile | null;
  flow?: string | null;
  detail?: FlowReport | null;
  width?: number;
}) {
  const [selected, setSelected] = useState<FlowReportFile | null>(report);
  const [selectedFlow, setSelectedFlow] = useState<string | null>(flow);
  const select = (r: FlowReportFile | null, flowName?: string) => {
    setSelected(r);
    setSelectedFlow(flowName ?? null);
  };
  const actions: FlowsViewActions = {
    onRunFlow: fn(),
    onOpenFlowFile: fn(),
    onOpenReport: select,
    onOpenReportFile: fn(),
    onOpenEvidence: fn(),
    readEvidenceBytes: fixtureEvidenceBytes,
    onRefresh: fn(),
  };
  return (
    <StoryShellProviders>
      <TooltipHost />
      <div className="flex h-[680px] overflow-hidden rounded border border-[var(--border)]" style={{ width }}>
        <div className="min-w-0 flex-1">
          <FlowsView
            data={data}
            loading={false}
            selectedReport={selected}
            selectedFlowName={selectedFlow}
            reportDetail={detail}
            reportDetailLoading={false}
            onSelectReport={select}
            onBack={() => setSelected(null)}
            actions={actions}
          />
        </div>
      </div>
    </StoryShellProviders>
  );
}

const meta = {
  title: 'plugins/axn-dev flows',
  component: Example,
  parameters: { layout: 'centered' },
} satisfies Meta<typeof Example>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The session tab: repo flows first, then related global flows, then the report list. */
export const List: Story = {};

export const Narrow: Story = { args: { width: 520 } };

/** Clicking a report row opens the serve-style detail: per-flow sections with the assertion table, metrics, evidence chips and the error block. */
export const ReportDetail: Story = {
  args: { report: REPORTS[0] },
};

/** Clicking a flow row's latest-report chip opens the same report filtered to that single flow — serve's `/flow-report?file=…&flow=…`. The header chip clears the filter. */
export const ReportDetailFiltered: Story = {
  args: { report: REPORTS[0], flow: 'TCalendar E2E (login, create, move)' },
};

export const NoFlows: Story = {
  args: { data: { ...baseData, flows: [], reports: [] } },
};

export const NotAGitRepo: Story = {
  args: { data: { ...baseData, root: undefined, repoName: undefined, flows: [], reports: [], error: 'not inside a git repository' } },
};

export const FailedLoad: Story = {
  args: { data: { ...baseData, flows: [], reports: [], error: 'exec is not available on this backend' } },
};
