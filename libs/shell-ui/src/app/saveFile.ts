import { t } from '@lingui/core/macro';
import type { MountedEditor } from './editorDrafts';
import type { FileService } from './fileService';
import { askSaveConflict } from './saveConflict';

export type SaveResult =
  | { outcome: 'saved' }
  /** The user wants the version on disk instead. */
  | { outcome: 'reload'; text: string }
  /** Nothing was written: the file changed, or cannot be read (any more). */
  | { outcome: 'conflict'; readError?: string };

/**
 * Save an editor's text to a file it read as `file.base`. The file is read
 * once more first: when something else changed it since, the user chooses
 * (`ask`), or nothing is written.
 */
export async function saveFile(
  service: FileService,
  file: MountedEditor['file'],
  contents: string,
  ask: boolean,
): Promise<SaveResult> {
  /** What may be overwritten; undefined: a file that cannot be read. */
  let known: string | undefined = file.base;
  for (;;) {
    let disk: string | undefined;
    let readError: string | undefined;
    try {
      disk = await service.readFile(file.path);
    } catch (e) {
      readError = String(e);
    }
    if (disk === known || disk === contents) {
      await service.writeFile(file.path, undefined, contents);
      return { outcome: 'saved' };
    }
    const choice = ask ? await askSaveConflict(file.path, readError) : null;
    if (choice === null) return { outcome: 'conflict', readError };
    if (choice === 'reload' && disk !== undefined) return { outcome: 'reload', text: disk };
    // Compared once more: it may have changed again while the question was open.
    known = disk;
  }
}

/** The editor's notice while its text and the file on disk disagree. */
export function conflictMessage({ readError }: { readError?: string }): string {
  return readError ?? t`Changed on disk, your text is not saved. Save to choose a version.`;
}
