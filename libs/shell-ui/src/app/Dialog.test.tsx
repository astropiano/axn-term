// @vitest-environment happy-dom
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Dialog, DialogDescription, DialogTitle, type DialogProps } from './Dialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement;
let opener: HTMLButtonElement;
let terminal: HTMLTextAreaElement;

// No layout in happy-dom: count every element as visible.
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  // The app behind the dialog: a button that opens it and a terminal's input.
  opener = document.createElement('button');
  terminal = document.createElement('textarea');
  const app = document.createElement('main');
  app.append(opener, terminal);
  container = document.createElement('div');
  document.body.append(app, container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function render(node: ReactNode) {
  root ??= createRoot(container);
  await act(async () => root!.render(node));
}

const dialog = () => container.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]');
const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent === label) as HTMLButtonElement;
const edges = () => [...container.querySelectorAll<HTMLElement>('[data-dialog-edge]')];

/** A key on whatever has the focus, as the browser sends it. */
async function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  await act(async () => void (document.activeElement ?? document.body).dispatchEvent(event));
  return event;
}

/** Tab as the browser moves it: onto the box's edge, which hands it on. */
async function tabOnto(edge: HTMLElement) {
  await act(async () => edge.focus());
}

function Confirm(props: Partial<DialogProps> & { onConfirm?: () => void; onCancel?: () => void }) {
  const { onConfirm, onCancel, ...rest } = props;
  return (
    <Dialog role="alertdialog" onClose={onCancel} onDefaultAction={onConfirm} {...rest}>
      <DialogTitle>Delete the workspace?</DialogTitle>
      <DialogDescription>Its sessions close.</DialogDescription>
      <button onClick={onCancel}>Cancel</button>
      <button onClick={onConfirm}>Delete</button>
    </Dialog>
  );
}

describe('name and role', () => {
  it('is a modal dialog named by its title and described by its description', async () => {
    await render(
      <Dialog>
        <DialogTitle>Default folder</DialogTitle>
        <DialogDescription>New sessions start here.</DialogDescription>
      </Dialog>,
    );
    const el = dialog()!;
    expect(el.getAttribute('role')).toBe('dialog');
    expect(el.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(el.getAttribute('aria-labelledby')!)!.textContent).toBe('Default folder');
    expect(document.getElementById(el.getAttribute('aria-describedby')!)!.textContent).toBe('New sessions start here.');
    expect(el.hasAttribute('aria-label')).toBe(false);
  });

  it('takes a label where there is no title, and points at nothing that is not there', async () => {
    await render(<Dialog label="Settings">text</Dialog>);
    const el = dialog()!;
    expect(el.getAttribute('aria-label')).toBe('Settings');
    expect(el.hasAttribute('aria-labelledby')).toBe(false);
    expect(el.hasAttribute('aria-describedby')).toBe(false);
  });

  it('is an alertdialog for a confirmation', async () => {
    await render(<Confirm />);
    expect(dialog()!.getAttribute('role')).toBe('alertdialog');
  });
});

describe('focus', () => {
  it('moves to the first control on open', async () => {
    opener.focus();
    await render(<Confirm />);
    expect(document.activeElement).toBe(button('Cancel'));
  });

  it('moves to the marked element, or the control inside a marked wrapper', async () => {
    await render(
      <Dialog label="a">
        <button>One</button>
        <button data-autofocus>Two</button>
      </Dialog>,
    );
    expect(document.activeElement).toBe(button('Two'));
    await act(async () => root!.unmount());
    root = undefined;
    await render(
      <Dialog label="b">
        <button>One</button>
        <div data-autofocus>
          <input aria-label="Search" />
        </div>
      </Dialog>,
    );
    expect(document.activeElement).toBe(container.querySelector('input'));
  });

  it('leaves it where a child’s autoFocus put it', async () => {
    await render(
      <Dialog label="a">
        <button>One</button>
        <button autoFocus>Two</button>
      </Dialog>,
    );
    expect(document.activeElement).toBe(button('Two'));
  });

  it('goes to the box when asked to, or when there is nothing to focus', async () => {
    await render(
      <Dialog label="a" initialFocus="panel">
        <button>One</button>
      </Dialog>,
    );
    expect(document.activeElement).toBe(dialog());
    await act(async () => root!.unmount());
    root = undefined;
    await render(<Dialog label="Closing">Closing…</Dialog>);
    expect(document.activeElement).toBe(dialog());
  });

  it('Tab wraps from the last control to the first, Shift+Tab from the first to the last', async () => {
    await render(<Confirm />);
    const [before, after] = edges();
    button('Delete').focus();
    await tabOnto(after);
    expect(document.activeElement).toBe(button('Cancel'));
    await tabOnto(before);
    expect(document.activeElement).toBe(button('Delete'));
  });

  it('Tab from the box itself starts at the first control, Shift+Tab at the last', async () => {
    await render(<Confirm initialFocus="panel" />);
    expect(document.activeElement).toBe(dialog());
    expect((await press('Tab')).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(button('Cancel'));
    dialog()!.focus();
    await press('Tab', { shiftKey: true });
    expect(document.activeElement).toBe(button('Delete'));
  });

  it('comes back in on Tab when it fell out to the page', async () => {
    await render(<Confirm />);
    (document.activeElement as HTMLElement).blur();
    await press('Tab');
    expect(document.activeElement).toBe(button('Cancel'));
  });

  it('skips disabled and unfocusable controls', async () => {
    await render(
      <Dialog label="a">
        <button disabled>Off</button>
        <button tabIndex={-1}>Skipped</button>
        <button>On</button>
      </Dialog>,
    );
    expect(document.activeElement).toBe(button('On'));
    await tabOnto(edges()[0]);
    expect(document.activeElement).toBe(button('On'));
  });

  it('goes back to what had it when the dialog closes', async () => {
    opener.focus();
    await render(<Confirm />);
    expect(document.activeElement).not.toBe(opener);
    await render(null);
    expect(document.activeElement).toBe(opener);
  });

  it('goes back to the first opener when one dialog replaces another', async () => {
    opener.focus();
    function Chain() {
      const [step, setStep] = useState<'invalid' | 'fix' | null>('invalid');
      if (step === 'invalid') {
        return (
          <Dialog key="invalid" label="invalid">
            <button onClick={() => setStep('fix')}>Fix</button>
          </Dialog>
        );
      }
      return step && (
        <Dialog key="fix" label="fix">
          <button onClick={() => setStep(null)}>Save</button>
        </Dialog>
      );
    }
    await render(<Chain />);
    await act(async () => button('Fix').click());
    expect(document.activeElement).toBe(button('Save'));
    await act(async () => button('Save').click());
    expect(document.activeElement).toBe(opener);
    expect(opener.parentElement!.hasAttribute('inert')).toBe(false);
  });

  it('goes back to the opener even when a child took the focus with autoFocus', async () => {
    opener.focus();
    await render(
      <Dialog label="a">
        <input autoFocus aria-label="Path" />
      </Dialog>,
    );
    await render(null);
    expect(document.activeElement).toBe(opener);
  });
});

describe('the app behind', () => {
  it('is inert while the dialog is open and live again after', async () => {
    const app = opener.parentElement!;
    terminal.focus();
    await render(<Confirm />);
    expect(app.hasAttribute('inert')).toBe(true);
    expect(container.hasAttribute('inert')).toBe(false);
    // Typing goes to the dialog, not to the terminal under the scrim.
    expect(document.activeElement).not.toBe(terminal);
    expect(dialog()!.contains(document.activeElement)).toBe(true);
    await render(null);
    expect(app.hasAttribute('inert')).toBe(false);
    expect(document.activeElement).toBe(terminal);
  });

  it('leaves alone what was inert before and what is added while it is open', async () => {
    const ghost = document.createElement('div');
    ghost.setAttribute('inert', '');
    document.body.append(ghost);
    await render(<Confirm />);
    const menu = document.createElement('div');
    document.body.append(menu);
    expect(menu.hasAttribute('inert')).toBe(false);
    await render(null);
    expect(ghost.hasAttribute('inert')).toBe(true);
  });

  it('stays inert until the last of two dialogs is closed, whichever goes first', async () => {
    const app = opener.parentElement!;
    function Two() {
      const [first, setFirst] = useState(true);
      const [second, setSecond] = useState(true);
      return (
        <>
          {first && (
            <Dialog label="first">
              <button onClick={() => setFirst(false)}>Close first</button>
            </Dialog>
          )}
          {second && (
            <Dialog label="second">
              <button onClick={() => setSecond(false)}>Close second</button>
            </Dialog>
          )}
        </>
      );
    }
    await render(<Two />);
    const firstScrim = button('Close first').closest('[role="dialog"]')!.parentElement!;
    expect(firstScrim.hasAttribute('inert')).toBe(true);
    await act(async () => button('Close first').click());
    expect(app.hasAttribute('inert')).toBe(true);
    await act(async () => button('Close second').click());
    expect(app.hasAttribute('inert')).toBe(false);
  });

  it('a dialog opened from inside an inert region is usable', async () => {
    const deep = document.createElement('div');
    opener.parentElement!.append(deep);
    const deepRoot = createRoot(deep);
    await render(<Dialog label="outer">outer</Dialog>);
    const app = opener.parentElement!;
    expect(app.hasAttribute('inert')).toBe(true);
    await act(async () => deepRoot.render(<Dialog label="inner">inner</Dialog>));
    expect(app.hasAttribute('inert')).toBe(false);
    expect(opener.hasAttribute('inert')).toBe(true);
    expect(container.hasAttribute('inert')).toBe(true);
    await act(async () => deepRoot.unmount());
    expect(app.hasAttribute('inert')).toBe(true);
    expect(container.hasAttribute('inert')).toBe(false);
  });
});

describe('Escape and the scrim', () => {
  it('Escape closes', async () => {
    const onCancel = vi.fn();
    await render(<Confirm onCancel={onCancel} />);
    await press('Escape');
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('Escape does nothing in a dialog that must not be dismissed', async () => {
    const onCancel = vi.fn();
    await render(<Confirm onCancel={onCancel} closeOnEscape={false} />);
    await press('Escape');
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('Escape that the content used does not close', async () => {
    const onClose = vi.fn();
    await render(
      <Dialog label="a" onClose={onClose}>
        <input aria-label="Search" onKeyDown={(e) => e.key === 'Escape' && e.stopPropagation()} />
        <input aria-label="Other" onKeyDown={(e) => e.key === 'Escape' && e.preventDefault()} />
      </Dialog>,
    );
    await press('Escape');
    container.querySelector<HTMLElement>('[aria-label="Other"]')!.focus();
    await press('Escape');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('only the topmost dialog answers', async () => {
    const lower = vi.fn();
    const upper = vi.fn();
    await render(
      <>
        <Dialog label="lower" onClose={lower}>
          lower
        </Dialog>
        <Dialog label="upper" onClose={upper}>
          upper
        </Dialog>
      </>,
    );
    // Opened in the same moment: the later one is on top and usable.
    expect(container.querySelector('[aria-label="upper"]')!.parentElement!.hasAttribute('inert')).toBe(false);
    expect(container.querySelector('[aria-label="lower"]')!.parentElement!.hasAttribute('inert')).toBe(true);
    await press('Escape');
    expect(upper).toHaveBeenCalledTimes(1);
    expect(lower).not.toHaveBeenCalled();
  });

  it('keys of a menu layered over the dialog are not the dialog’s', async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    await render(<Confirm onCancel={onCancel} onConfirm={onConfirm} />);
    const option = document.createElement('input');
    document.body.append(option);
    option.focus();
    await press('Escape');
    await press('Enter');
    expect(onCancel).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  const clickScrim = async (from: Element = dialog()!.parentElement!) => {
    const scrim = dialog()!.parentElement!;
    await act(async () => {
      from.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      scrim.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };

  it('a click on the scrim closes only where asked', async () => {
    const onCancel = vi.fn();
    await render(<Confirm onCancel={onCancel} />);
    await clickScrim();
    expect(onCancel).not.toHaveBeenCalled();
    await render(<Confirm onCancel={onCancel} closeOnScrim />);
    await clickScrim();
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('a click in the box, or a drag out of it, does not close', async () => {
    const onClose = vi.fn();
    await render(
      <Dialog label="a" onClose={onClose} closeOnScrim>
        <p>text</p>
      </Dialog>,
    );
    await act(async () => container.querySelector('p')!.click());
    await clickScrim(container.querySelector('p')!);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('Enter', () => {
  it('on Cancel does not confirm', async () => {
    const onConfirm = vi.fn();
    await render(<Confirm onConfirm={onConfirm} />);
    expect(document.activeElement).toBe(button('Cancel'));
    const event = await press('Enter');
    expect(onConfirm).not.toHaveBeenCalled();
    // Left to the browser, which clicks the focused button.
    expect(event.defaultPrevented).toBe(false);
  });

  it('runs the default action from the box and from text', async () => {
    const onConfirm = vi.fn();
    await render(<Confirm onConfirm={onConfirm} initialFocus="panel" />);
    await press('Enter');
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('runs the default action when the focus fell out to the page', async () => {
    const onConfirm = vi.fn();
    await render(<Confirm onConfirm={onConfirm} />);
    (document.activeElement as HTMLElement).blur();
    await press('Enter');
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('runs the default action from a text field, but not while composing or when the field used it', async () => {
    const onSave = vi.fn();
    await render(
      <Dialog label="a" onDefaultAction={onSave}>
        <input aria-label="Path" />
        <input aria-label="Tag" onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()} />
        <input type="checkbox" aria-label="Keep" />
        <button>Cancel</button>
      </Dialog>,
    );
    expect(document.activeElement).toBe(container.querySelector('[aria-label="Path"]'));
    await press('Enter', { isComposing: true });
    expect(onSave).not.toHaveBeenCalled();
    await press('Enter');
    expect(onSave).toHaveBeenCalledTimes(1);
    for (const name of ['Tag', 'Keep']) {
      container.querySelector<HTMLElement>(`[aria-label="${name}"]`)!.focus();
      await press('Enter');
    }
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('in a multi-line field is a new line; with ⌘ or Ctrl it is the default action', async () => {
    const onSave = vi.fn();
    await render(
      <Dialog label="a" onDefaultAction={onSave}>
        <textarea aria-label="Summary" />
      </Dialog>,
    );
    expect((await press('Enter')).defaultPrevented).toBe(false);
    expect(onSave).not.toHaveBeenCalled();
    await press('Enter', { metaKey: true });
    await press('Enter', { ctrlKey: true });
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it('does nothing without a default action', async () => {
    await render(<Dialog label="a">text</Dialog>);
    expect((await press('Enter')).defaultPrevented).toBe(false);
  });
});
