import { useState, type ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import {
  dialogButtonClass,
  dialogDangerButtonClass,
  dialogFieldClass,
  dialogPanelClass,
  dialogPrimaryButtonClass,
  secondaryButtonClass,
} from './chromeStyles';
import { Dialog, DialogDescription, DialogTitle } from './Dialog';
import { StoryShellProviders } from './storyMocks';

/**
 * A stand-in for the app behind the scrim: the button that opens the dialog
 * (the focus returns to it) and a field that must not be reachable while the
 * dialog is open — by Tab, by typing or by the pointer.
 */
function Stage({ children }: { children: (close: (result: string) => void) => ReactNode }) {
  const [open, setOpen] = useState(true);
  const [result, setResult] = useState('—');
  return (
    <div className="flex h-screen flex-col items-start gap-3 bg-[var(--bg)] p-6 text-[13px] text-[var(--text-primary)]">
      <button type="button" className={secondaryButtonClass} onClick={() => setOpen(true)}>
        Open dialog
      </button>
      <input aria-label="Behind the dialog" placeholder="Behind the dialog" className={`${dialogFieldClass} max-w-xs`} />
      <p className="text-[var(--text-secondary)]">Last result: {result}</p>
      {open &&
        children((value) => {
          setResult(value);
          setOpen(false);
        })}
    </div>
  );
}

const meta = {
  title: 'app/Dialog',
  component: Dialog,
  decorators: [
    (Story) => (
      <StoryShellProviders>
        <Story />
      </StoryShellProviders>
    ),
  ],
} satisfies Meta<typeof Dialog>;

export default meta;
type Story = StoryObj<Meta>;

/**
 * A form: the field takes the focus, Enter in it saves, Escape cancels, Tab
 * stays inside. Enter on Cancel cancels.
 */
export const Default: Story = {
  render: () => (
    <Stage>
      {(close) => (
        <Dialog onClose={() => close('cancelled')} onDefaultAction={() => close('saved')} className={`${dialogPanelClass} w-96`}>
          <DialogTitle>Default folder</DialogTitle>
          <DialogDescription className="mb-3 text-[13px] text-[var(--text-secondary)]">
            New sessions in “Backend” start in this folder. Leave empty for your home directory.
          </DialogDescription>
          <input
            data-autofocus
            aria-label="Default folder"
            defaultValue="~/projects/backend"
            className={`${dialogFieldClass} mb-3 font-mono`}
          />
          <div className="flex justify-end gap-2">
            <button type="button" className={dialogButtonClass} onClick={() => close('cancelled')}>
              Cancel
            </button>
            <button type="button" className={dialogPrimaryButtonClass} onClick={() => close('saved')}>
              Save
            </button>
          </div>
        </Dialog>
      )}
    </Stage>
  ),
};

/**
 * A confirmation of something that cannot be undone: `alertdialog`, the
 * danger button, no dismissal by a click on the scrim. Enter deletes only
 * from the Delete button (where the focus starts) or the dialog's text.
 */
export const ConfirmDanger: Story = {
  render: () => (
    <Stage>
      {(close) => (
        <Dialog
          role="alertdialog"
          onClose={() => close('cancelled')}
          onDefaultAction={() => close('deleted')}
          className={`${dialogPanelClass} w-80`}
        >
          <DialogTitle>Delete workspace “Backend”?</DialogTitle>
          <DialogDescription>
            <p className="mb-3 text-[13px] text-[var(--text-secondary)]">This closes 4 sessions inside it.</p>
            <p className="mb-3 text-[13px] text-[var(--orange)]">2 running processes will be terminated: vim, htop</p>
          </DialogDescription>
          <div className="flex justify-end gap-2">
            <button type="button" className={dialogButtonClass} onClick={() => close('cancelled')}>
              Cancel
            </button>
            <button type="button" data-autofocus className={dialogDangerButtonClass} onClick={() => close('deleted')}>
              Delete workspace
            </button>
          </div>
        </Dialog>
      )}
    </Stage>
  ),
};

const PARAGRAPHS = Array.from({ length: 14 }, (_, i) => i + 1);

/**
 * More text than fits: the box is capped to the window, the text scrolls and
 * the actions stay in view. A click on the scrim closes this one.
 */
export const LongContent: Story = {
  render: () => (
    <Stage>
      {(close) => (
        <Dialog
          onClose={() => close('closed')}
          closeOnScrim
          className={`${dialogPanelClass} flex max-h-[80vh] w-[28rem] flex-col`}
        >
          <DialogTitle>What changes when a workspace moves</DialogTitle>
          <DialogDescription className="min-h-0 flex-1 overflow-y-auto pr-1 text-[13px] text-[var(--text-secondary)]">
            {PARAGRAPHS.map((n) => (
              <p key={n} className="mb-3">
                {n}. Sessions keep running while they move. Their scrollback, tags and summary go with them, and
                the window they leave keeps its other workspaces as they are.
              </p>
            ))}
          </DialogDescription>
          <div className="mt-3 flex justify-end gap-2">
            <button type="button" className={dialogPrimaryButtonClass} onClick={() => close('closed')}>
              Done
            </button>
          </div>
        </Dialog>
      )}
    </Stage>
  ),
};

/** Nothing to choose and no way out: the box holds the focus until it goes. */
export const NotDismissable: Story = {
  render: () => (
    <Stage>
      {() => (
        <Dialog closeOnEscape={false} className={`${dialogPanelClass} w-80`}>
          <DialogTitle className="mb-2 text-sm font-semibold text-[var(--text-primary)]">Closing…</DialogTitle>
          <DialogDescription className="text-[13px] text-[var(--text-secondary)]">
            Collecting session state from plugins before closing.
          </DialogDescription>
        </Dialog>
      )}
    </Stage>
  ),
};
