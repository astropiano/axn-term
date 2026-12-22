import type { MessageDescriptor } from '@lingui/core';
import { KeyCap } from '../SearchPickerModal';
import { APP_SHORTCUTS, SHORTCUT_GROUPS, shortcutLabels, type ShortcutEnv } from '../shortcuts';
import type { SettingGroup } from './SettingRow';

/**
 * The "Keyboard shortcuts" page of Settings: every entry of the shortcut
 * table (`app/shortcuts.ts`) that is bound on this platform, by group, its
 * chords written the platform's way. Plain setting rows, so the settings
 * search finds a shortcut by what it does, by its keys ("ctrl+shift+p",
 * "⌘K") and by its keywords. Read-only: the bindings are fixed.
 */
export function shortcutSettings(env: ShortcutEnv, t: (descriptor: MessageDescriptor) => string): SettingGroup[] {
  return SHORTCUT_GROUPS.flatMap((group) => {
    const settings = APP_SHORTCUTS.filter((shortcut) => shortcut.group === group.id).flatMap((shortcut) => {
      const labels = shortcutLabels(shortcut.id, env);
      if (labels.length === 0) return [];
      return [
        {
          id: `shortcut-${shortcut.id}`,
          title: t(shortcut.title),
          keywords: `keyboard shortcut key binding hotkey ${labels.join(' ')} ${shortcut.keywords ?? ''}`,
          inline: true,
          // Key caps are text, not a field: there is nothing to label.
          group: true,
          control: (
            <span className="flex flex-wrap justify-end gap-1.5" data-shortcut={shortcut.id}>
              {labels.map((label) => (
                <KeyCap key={label}>{label}</KeyCap>
              ))}
            </span>
          ),
        },
      ];
    });
    return settings.length > 0 ? [{ title: t(group.title), settings }] : [];
  });
}
