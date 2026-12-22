import { useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { CornerDownLeft } from 'lucide-react';
import { searchEntries } from './commandSearch';
import { KeyCap, SearchPickerModal, type PickerItem } from './SearchPickerModal';

/** A command as the palette shows it: its texts resolved, its state decided. */
export interface PaletteCommand {
  id: string;
  title: string;
  /** The header it is listed under. */
  group: string;
  /** Secondary text: the `axn-*` word behind it. */
  detail?: string;
  keywords?: string;
  /** Listed, but not runnable right now. */
  disabled?: boolean;
  shortcut?: { labels: string[]; aria?: string };
  /** Asks for a line of text before it runs. */
  input?: { placeholder: string; initial: string; submit: (text: string) => string };
}

/** A session the palette can jump to. */
export interface PaletteSession {
  id: string;
  name: string;
  /** Its workspace's name: the header it is listed under. */
  workspace: string;
  /** Where it is and what runs in it. */
  detail?: string;
  /** The session on screen. */
  current?: boolean;
}

/** The prefix that lists sessions instead of commands. */
export const SESSION_PREFIX = '@';

const sessionKey = (id: string) => `session:${id}`;

/** Takes the leading slot of a row: commands have no check mark. */
const NO_ICON = <span aria-hidden className="hidden" />;

/**
 * The rows for what is typed: commands, or — after `@` — the sessions.
 * A plain query also finds sessions by name, after the commands.
 */
export function paletteRows(
  query: string,
  commands: readonly PaletteCommand[],
  sessions: readonly PaletteSession[],
  recent: readonly string[],
  labels: { recent: string; sessions: string; current: string },
): PickerItem[] {
  const sessionRows = (q: string, group?: string) =>
    searchEntries(
      sessions.map((s) => ({
        id: sessionKey(s.id),
        title: s.name,
        group: group ?? s.workspace,
        keywords: `${s.workspace} ${s.detail ?? ''}`,
        session: s,
      })),
      q,
    ).map(
      (entry): PickerItem => ({
        key: entry.id,
        label: entry.title,
        detail: entry.session.detail,
        group: entry.group,
        icon: NO_ICON,
        badge: entry.session.current ? labels.current : undefined,
      }),
    );

  if (query.startsWith(SESSION_PREFIX)) return sessionRows(query.slice(SESSION_PREFIX.length));

  const groupOf = new Map(commands.map((c) => [c.id, c.group]));
  const rows = searchEntries([...commands], query, recent, labels.recent).map(
    (command): PickerItem => ({
      key: command.id,
      label: command.title,
      // Under "Recently used" a bare name ("General") needs its group back.
      detail: command.group === groupOf.get(command.id) ? command.detail : (command.detail ?? groupOf.get(command.id)),
      group: command.group,
      icon: NO_ICON,
      disabled: command.disabled,
      shortcut: command.shortcut,
    }),
  );
  return query.trim() ? [...rows, ...sessionRows(query, labels.sessions)] : rows;
}

/**
 * The command palette: a text field over every command of the app
 * (`commands.ts`), fuzzy-filtered, grouped, the recently used ones first,
 * each with its shortcut. `@` lists the sessions instead, to jump to one by
 * name. A command that needs a line of text (a new name) asks for it in the
 * same field.
 *
 * Built on the shared picker, so the keys and the combobox semantics are the
 * ones of every other list in the app. It opens without motion: the first
 * key typed lands in the field.
 */
export function CommandPalette({
  commands,
  sessions,
  recent = [],
  initialQuery = '',
  onRun,
  onSelectSession,
  onClose,
}: {
  commands: readonly PaletteCommand[];
  sessions: readonly PaletteSession[];
  /** Ids of the commands used last, the most recent first. */
  recent?: readonly string[];
  /** `@` opens on the sessions. */
  initialQuery?: string;
  /** `text`: what was typed, for a command with `input`. */
  onRun: (id: string, text?: string) => void;
  onSelectSession: (id: string) => void;
  onClose: () => void;
}) {
  const { t } = useLingui();
  // The command waiting for its line of text.
  const [asking, setAsking] = useState<PaletteCommand | null>(null);
  const labels = useMemo(
    () => ({ recent: t`Recently used`, sessions: t`Go to session`, current: t`current` }),
    [t],
  );

  if (asking?.input) {
    const { input } = asking;
    return (
      <SearchPickerModal
        key={`ask-${asking.id}`}
        testId="command-palette"
        title={asking.title}
        placeholder={input.placeholder}
        items={[]}
        initialQuery={input.initial}
        selectInitial
        instant
        wide
        onPick={() => {}}
        onClose={onClose}
        createIcon={<CornerDownLeft aria-hidden className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />}
        createLabel={(text) => input.submit(text)}
        onCreate={(text) => onRun(asking.id, text)}
        empty={() => <Trans>Type the text, then press Enter.</Trans>}
      />
    );
  }

  const pick = (item: PickerItem) => {
    if (item.key.startsWith('session:')) {
      onSelectSession(item.key.slice('session:'.length));
      return;
    }
    const command = commands.find((c) => c.id === item.key);
    if (!command || command.disabled) return;
    if (command.input) setAsking(command);
    else onRun(command.id);
  };

  return (
    <SearchPickerModal
      key="commands"
      testId="command-palette"
      title={t`Command palette`}
      placeholder={t`Type a command, or @ to find a session`}
      items={[]}
      filter={(_, query) => paletteRows(query, commands, sessions, recent, labels)}
      initialQuery={initialQuery}
      groupIcon={null}
      instant
      wide
      onPick={pick}
      onClose={onClose}
      empty={(query) => {
        if (!query.startsWith(SESSION_PREFIX)) {
          return <Trans>No command matches “{query}”. Try another word, or @ to find a session.</Trans>;
        }
        const name = query.slice(SESSION_PREFIX.length).trim();
        return sessions.length === 0 ? <Trans>No sessions yet.</Trans> : <Trans>No session matches “{name}”.</Trans>;
      }}
      footer={
        <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="flex items-center gap-1">
            <KeyCap>↑</KeyCap>
            <KeyCap>↓</KeyCap>
            <Trans>to move</Trans>
          </span>
          <span className="flex items-center gap-1">
            <KeyCap>Enter</KeyCap>
            <Trans>to run</Trans>
          </span>
          <span className="flex items-center gap-1">
            <KeyCap>@</KeyCap>
            <Trans>sessions</Trans>
          </span>
          <span className="flex items-center gap-1">
            <KeyCap>Esc</KeyCap>
            <Trans>to close</Trans>
          </span>
        </span>
      }
    />
  );
}
