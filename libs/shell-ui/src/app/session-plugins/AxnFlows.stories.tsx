import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { useState } from 'react';
import { TooltipHost } from '../Tooltip';
import { StoryShellProviders } from '../storyMocks';
import { FlowsView, type FlowsViewActions } from './axnFlowsView';
import { parseFlowSteps } from './axnFlows';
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

/** The e2e.xml fixture as real XML — the story runs the production
 *  `parseFlowSteps`, so the flow view shows exactly what the plugin
 *  renders: every step kind, step-scoped + in-steps assertions, and a
 *  tship-style <assertions> block after </steps> (flow-level placement). */
const E2E_XML = `<?xml version="1.0"?>
<flows>
  <flow name="TCalendar E2E (login, create, move)" orchestrator="orchestrators/steps.ts">
    <description>Full e2e: agent logs in, creates an event, drags it to a later slot.</description>
    <scenarios>
      <scenario name="tcal1-full" service="web" adapter="axn-term">
        <readiness path="/" expected="200"/>
      </scenario>
    </scenarios>
    <steps>
      <usermessage desc="what the agent should do">Log in to the calendar app, create an event this week, then move it to a later slot.</usermessage>
      <step adapter="axn-term" action="start" desc="Launch the app under test"/>
      <script src="steps/login.ts" lang="ts" desc="log in through Keycloak"/>
      <video name="move-event">
        <script src="steps/create-event.ts" desc="create the event"/>
        <script src="steps/move-event.ts" desc="drag it to a later slot"/>
        <assertions><assert that="contains" value="event moved"/></assertions>
      </video>
      <picture name="after-move" selector=".calendar-week" fullPage="true" desc="week view with the moved event"/>
      <repeat num="3" success="100%">
        <script src="steps/reload.ts" desc="reload the week view"/>
      </repeat>
      <metric name="move" collect="duration">
        <script src="steps/move-event.ts"/>
      </metric>
      <extract name="weekLabel" selector=".week-title" attr="text" desc="the week label for the final check"/>
      <script src="steps/verify-moved.ts" desc="event moved to the later slot">
        <assert that="exit" value="0"/>
        <assert that="contains" value="moved">the log line proves the move</assert>
      </script>
      <assertions description="final checks over the whole transcript">
        <assert that="num_responses" value="1"/>
        <assert that="contains" value="event created"/>
        <assert that="script" value="steps/verify-moved.ts">exit 0</assert>
      </assertions>
    </steps>
    <assertions desc="flow-level post checks">
      <assert that="exitCode" value="0"/>
      <assert that="contains" value="TCalendar E2E passed"/>
    </assertions>
  </flow>
</flows>`;

const STEPS = parseFlowSteps(E2E_XML);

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
  flowEntry = null,
  detail = REPORT_DETAIL,
  width = 960,
}: {
  data?: FlowsData;
  report?: FlowReportFile | null;
  flow?: string | null;
  flowEntry?: FlowEntry | null;
  detail?: FlowReport | null;
  width?: number;
}) {
  const [selected, setSelected] = useState<FlowReportFile | null>(report);
  const [selectedFlow, setSelectedFlow] = useState<string | null>(flow);
  const [selectedEntry, setSelectedEntry] = useState<FlowEntry | null>(flowEntry);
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
            selectedFlow={selectedEntry}
            flowSteps={selectedEntry ? (STEPS?.get(selectedEntry.name) ?? null) : null}
            flowStepsLoading={false}
            onSelectFlow={setSelectedEntry}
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

/** Clicking a flow's name opens serve's /flow page: ordered step cards — usermessage, adapter steps, typescript, containers (video/repeat/metric) with children, picture meta, and `<assertions>` blocks + step-scoped asserts in place. */
export const FlowDetail: Story = {
  args: { flowEntry: FLOWS[0] },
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
