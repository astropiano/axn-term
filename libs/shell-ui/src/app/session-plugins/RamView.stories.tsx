import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { TooltipHost } from '../Tooltip';
import { StoryShellProviders } from '../storyMocks';
import { RamView, type RamViewState } from './ramView';
import { ramSnapshot } from './ramStoryFixtures';
import type { RamSnapshot } from './ramModel';

/**
 * The RAM view: every session with what it uses — its processes down to the
 * sub-processes, and the docker-compose stacks started from its folders (or a
 * related folder; a stack belongs to exactly one session) — as a list, and as
 * a sunburst map like a disk-usage app: inner ring sessions, outer rings what
 * is inside. Fixture data; the real measurement comes next.
 */
function RamViewExample({ snapshot, initial, width = 1180 }: { snapshot: RamSnapshot | null; initial?: RamViewState; width?: number }) {
  const [state, setState] = useState<RamViewState>(initial ?? {});
  const [selected, setSelected] = useState<string | undefined>('s-review');
  return (
    <StoryShellProviders>
      <TooltipHost />
      <div className="flex h-[720px] overflow-hidden rounded border border-[var(--border)]" style={{ width }}>
        <div className="min-w-0 flex-1">
          <RamView
            snapshot={snapshot}
            selectedSessionId={selected}
            onSelectSession={setSelected}
            appState={state}
            updateAppState={(patch) => setState((s) => ({ ...s, ...patch }))}
            close={() => {}}
          />
        </div>
      </div>
    </StoryShellProviders>
  );
}

const meta = {
  title: 'plugins/RAM usage',
  component: RamViewExample,
  parameters: { layout: 'centered' },
} satisfies Meta<typeof RamViewExample>;

export default meta;
type Story = StoryObj<typeof meta>;

export const List: Story = { args: { snapshot: ramSnapshot() } };
export const ListFiltered: Story = { args: { snapshot: ramSnapshot(), initial: { query: 'postgres' } } };
export const Map: Story = { args: { snapshot: ramSnapshot(), initial: { view: 'map' } } };
export const MapDrilledIntoSession: Story = { args: { snapshot: ramSnapshot(), initial: { view: 'map', drill: 's-api' } } };
/** A narrow window: the map scales down, scrolls, and the legend folds into a "Legend" toggle. */
export const MapNarrow: Story = { args: { snapshot: ramSnapshot(), initial: { view: 'map' }, width: 560 } };
export const ListNarrow: Story = { args: { snapshot: ramSnapshot(), width: 560 } };
export const Measuring: Story = { args: { snapshot: null } };
export const NoSessions: Story = { args: { snapshot: ramSnapshot({ sessions: [], unattributed: [] }) } };
