import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { ChevronDown, Copy, Pencil, SquareTerminal, Trash2 } from 'lucide-react';
import { ContextMenu, menuDividerClass, menuItemClass } from './ContextMenu';
import { isContextMenuKey, menuPositionAt, type MenuPosition } from './useContextMenuTrigger';
import { StoryShellProviders } from './app/storyMocks';
import { secondaryButtonClass } from './app/chromeStyles';

/**
 * The shared menu. Right-click the button, or focus it and press Shift+F10 /
 * the Menu key. Opened from the keyboard, focus lands on the first row:
 * Up/Down (around the ends), Home/End, a typed first letter, Enter/Space,
 * Right/Left on the row that unfolds, Escape or Tab to close — focus returns
 * to the button. Opened with the mouse, no row is lit until an arrow key is
 * pressed.
 */
function Demo({ disabledRows }: { disabledRows: boolean }) {
  const [at, setAt] = useState<MenuPosition | null>(null);
  const [shells, setShells] = useState(false);
  const [last, setLast] = useState('—');
  const close = () => setAt(null);
  const run = (what: string) => () => {
    setLast(what);
    close();
  };
  return (
    <div className="flex h-72 w-96 flex-col items-start gap-3 p-4 text-xs text-[var(--text-secondary)]">
      <button
        type="button"
        className={secondaryButtonClass}
        aria-haspopup="menu"
        aria-expanded={at !== null}
        onContextMenu={(e) => {
          e.preventDefault();
          setAt({ x: e.clientX, y: e.clientY });
        }}
        onKeyDown={(e) => {
          if (!isContextMenuKey(e)) return;
          e.preventDefault();
          setAt(menuPositionAt(e.currentTarget));
        }}
      >
        Right-click or Shift+F10
      </button>
      <span>Last action: {last}</span>
      {at && (
        <ContextMenu
          x={at.x}
          y={at.y}
          onClose={close}
          label="server"
          className="rounded-[var(--radius-lg)] bg-[var(--elevated)] p-1 shadow-[var(--shadow-pop)]"
        >
          <div className="truncate px-2 py-1 text-[11px] text-[var(--text-secondary)]">server</div>
          <div className={menuDividerClass} />
          <button type="button" className={menuItemClass} onClick={run('Rename')}>
            <Pencil className="h-3.5 w-3.5 shrink-0" />
            Rename…
          </button>
          <button type="button" className={menuItemClass} onClick={run('Duplicate')}>
            <Copy className="h-3.5 w-3.5 shrink-0" />
            Duplicate session
          </button>
          <button
            type="button"
            className={`${menuItemClass} disabled:opacity-40 disabled:hover:bg-transparent`}
            disabled={disabledRows}
            onClick={run('Copy path')}
          >
            <Copy className="h-3.5 w-3.5 shrink-0" />
            Copy path
          </button>
          <button type="button" className={menuItemClass} aria-expanded={shells} onClick={() => setShells((v) => !v)}>
            <SquareTerminal className="h-3.5 w-3.5 shrink-0" />
            <span className="flex-1">Start session with…</span>
            <ChevronDown className={`h-3 w-3 shrink-0 transition-transform ${shells ? 'rotate-180' : ''}`} />
          </button>
          {shells &&
            ['zsh', 'bash', 'fish'].map((sh) => (
              <button key={sh} type="button" className={`${menuItemClass} pl-8`} onClick={run(`Start ${sh}`)}>
                {sh}
              </button>
            ))}
          <div className={menuDividerClass} />
          <button type="button" className={`${menuItemClass} hover:text-[var(--red)]`} onClick={run('Close')}>
            <Trash2 className="h-3.5 w-3.5 shrink-0" />
            Close session
          </button>
        </ContextMenu>
      )}
    </div>
  );
}

const meta = {
  title: 'app/ContextMenu',
  component: Demo,
  decorators: [
    (Story) => (
      <StoryShellProviders>
        <Story />
      </StoryShellProviders>
    ),
  ],
  args: { disabledRows: true },
} satisfies Meta<typeof Demo>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Keyboard and mouse on one menu; "Copy path" is disabled and skipped by the arrow keys. */
export const Default: Story = {};

export const AllRowsEnabled: Story = { args: { disabledRows: false } };
