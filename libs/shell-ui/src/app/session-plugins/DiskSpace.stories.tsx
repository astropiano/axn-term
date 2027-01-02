import type { Meta, StoryObj } from '@storybook/react-vite';
import { TooltipHost } from '../Tooltip';
import { StoryShellProviders } from '../storyMocks';
import { DiskSpaceProvider } from '../useDiskSpace';
import { DiskSpaceView } from './diskspaceView';

/**
 * The Disk space view: the home volume's fill, then every reclaimable
 * candidate biggest-first — Trash, Docker's categories, container-VM
 * images, dev caches — with its size, where it lives and the command that
 * frees it. Fixture data from the story backend's `getDiskSpace`.
 */
function DiskSpaceViewExample({ width = 1180 }: { width?: number }) {
  return (
    <StoryShellProviders>
      <DiskSpaceProvider active>
        <TooltipHost />
        <div className="flex h-[720px] overflow-hidden rounded border border-[var(--border)]" style={{ width }}>
          <div className="min-w-0 flex-1">
            <DiskSpaceView close={() => {}} />
          </div>
        </div>
      </DiskSpaceProvider>
    </StoryShellProviders>
  );
}

const meta = {
  title: 'plugins/Disk space',
  component: DiskSpaceViewExample,
} satisfies Meta<typeof DiskSpaceViewExample>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Narrow: Story = {
  args: { width: 480 },
};
