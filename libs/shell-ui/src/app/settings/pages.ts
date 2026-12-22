import { msg } from '@lingui/core/macro';
import type { MessageDescriptor } from '@lingui/core';
import {
  FileCog,
  Globe,
  Keyboard,
  Palette,
  Puzzle,
  SlidersHorizontal,
  SquareTerminal,
  type LucideIcon,
} from 'lucide-react';

export type SettingsPage = 'general' | 'appearance' | 'terminal' | 'shortcuts' | 'remote' | 'plugins' | 'files';

/**
 * The pages of Settings, in side-bar order. Its own module, so the command
 * palette can offer "open Settings on this page" without loading the lazy
 * `SettingsModal`.
 */
export const SETTINGS_PAGES: { id: SettingsPage; label: MessageDescriptor; icon: LucideIcon }[] = [
  { id: 'general', label: msg`General`, icon: SlidersHorizontal },
  { id: 'appearance', label: msg`Appearance`, icon: Palette },
  { id: 'terminal', label: msg`Terminal`, icon: SquareTerminal },
  { id: 'shortcuts', label: msg`Keyboard shortcuts`, icon: Keyboard },
  { id: 'remote', label: msg`Remote`, icon: Globe },
  { id: 'plugins', label: msg`Plugins`, icon: Puzzle },
  { id: 'files', label: msg`Config and logs`, icon: FileCog },
];
