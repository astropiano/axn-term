/**
 * Shells set the terminal title to `user@host: dir` (bash/zsh defaults). The
 * user knows who and where they are, so a session's name keeps only the
 * folder part. Titles without that prefix (agent titles, `vim file`) pass
 * through untouched; a title that is nothing but the prefix is kept as is.
 *
 * MSYS2/Git-Bash titles report the cwd POSIX-style — `UCRT64:/c/work`,
 * `MINGW64:/d/src` or a bare `/c/work` — so the MSYSTEM prefix is dropped
 * and a `/x/` drive path becomes `X:\`; a session name on Windows stays a
 * native path. Genuine unix paths survive: only a single-letter top
 * directory counts as a drive.
 */
const USER_HOST_PREFIX = /^[\w.+-]+@[\w.-]+:\s*(?=\S)/;
const MSYSTEM_PREFIX =
  /^(?:UCRT64|MINGW64|MINGW32|CLANG64|CLANGARM64|CLANG32|MSYS2?|CYGWIN[^:]*):\s*/;
const MSYS_DRIVE_PATH = /^\/([a-zA-Z])(?:\/(.*))?$/;

export function stripUserHost(title: string): string {
  const stripped = title.replace(USER_HOST_PREFIX, '').replace(MSYSTEM_PREFIX, '');
  const drive = MSYS_DRIVE_PATH.exec(stripped);
  if (drive) {
    return `${drive[1].toUpperCase()}:\\${(drive[2] ?? '').replace(/\//g, '\\')}`;
  }
  return stripped;
}
