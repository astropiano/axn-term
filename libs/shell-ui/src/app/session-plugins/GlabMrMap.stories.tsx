import type { Meta, StoryObj } from '@storybook/react-vite';
import { glabAssignedFixtures, MrMapStoryExample } from './mrMapStoryFixtures';

/**
 * The glab-mr plugin's map view (design review): the 'assigned to me' and
 * 'review requested' lists as a sunburst — inner ring repositories, middle
 * ring who is responsible for the MR (the assignee, the author when
 * unassigned, "N assignees" for a shared set), and on the outer track one
 * status-coloured dot per MR. Hover dims the rest; click pins a popover with
 * the MR and its open actions.
 */
const meta = {
  title: 'plugins/GitLab merge requests',
  component: MrMapStoryExample,
  parameters: { layout: 'centered' },
  args: { forge: 'gitlab' },
} satisfies Meta<typeof MrMapStoryExample>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The 'assigned / authored without assignee' set — every grouping variant at once. */
export const Assigned: Story = {};

/** The 'review requested' set — same rings, other list. */
export const ReviewRequested: Story = { args: { initialSet: 'review' } };

/** One repository only — the inner ring is a single full-circle arc. */
export const SingleRepository: Story = {
  args: {
    sets: [{ id: 'assigned', label: 'Assigned', mrs: glabAssignedFixtures().filter((m) => m.project === 'platform/web') }],
  },
};

/** Both lists empty. */
export const Empty: Story = {
  args: {
    sets: [
      { id: 'assigned', label: 'Assigned', mrs: [] },
      { id: 'review', label: 'Review', mrs: [] },
    ],
  },
};

/** A narrow window: the map scales down, the legend folds into a toggle. */
export const Narrow: Story = { args: { width: 560 } };
