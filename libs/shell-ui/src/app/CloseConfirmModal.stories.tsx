import type { Meta, StoryObj } from '@storybook/react-vite';
import { CloseConfirmModal } from './CloseConfirmModal';
import { StoryShellProviders } from './storyMocks';

const meta: Meta<typeof CloseConfirmModal> = {
  component: CloseConfirmModal,
  decorators: [
    (Story) => (
      <StoryShellProviders>
        <Story />
      </StoryShellProviders>
    ),
  ],
  args: {
    sessionCount: 3,
    runningCount: 1,
    onCancel: () => {},
    onConfirm: () => {},
  },
};

export default meta;
type Story = StoryObj<typeof meta>;

/**
 * One window open, one session busy — sessions are saved on close, but the
 * running process ends: there is no countdown, the window waits for a choice.
 */
export const SingleWindow: Story = {};

/** No running processes — the warning line disappears and the countdown closes the window. */
export const SingleWindowIdle: Story = {
  args: { runningCount: 0 },
};

/**
 * Other windows open — the user picks between discarding this window's
 * sessions and closing all windows with state saved. Enter defaults to
 * "Close all & save"; with a running process there is no countdown.
 */
export const MultiWindow: Story = {
  args: {
    otherWindowCount: 2,
    onCloseThisWindow: () => {},
  },
};

/** All idle among several windows — the countdown closes them all, saved. */
export const MultiWindowIdle: Story = {
  args: {
    runningCount: 0,
    otherWindowCount: 2,
    onCloseThisWindow: () => {},
  },
};

/** Many sessions + running processes in a window among several. */
export const MultiWindowBusy: Story = {
  args: {
    sessionCount: 7,
    runningCount: 4,
    otherWindowCount: 3,
    onCloseThisWindow: () => {},
  },
};
