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

/**
 * Shells whose prompt title carries the cwd on Windows: cmd's PROMPT
 * gains an `ESC]0;$P` prefix, pwsh/powershell get a prompt function
 * emitting the provider path, and MSYS2/Cygwin shells (Git Bash's
 * `bash.exe`, `sh.exe`, …) emit `MSYSTEM:/x/path` titles from their
 * stock profiles — all normalized by `stripUserHost` to a native path.
 * The `.exe` suffix is required for POSIX shells so unix `/bin/bash`
 * never matches.
 */
const TITLE_CWD_SHELL =
  /^(?:(?:cmd|powershell|pwsh)(?:\.exe)?|(?:bash|sh|zsh|fish|git-bash)\.exe)$/i;
/**
 * Shells whose process cwd never follows the location — PowerShell keeps
 * one location per runspace and MSYS2/Cygwin tracks it internally (native
 * children get it via CreateProcess's lpCurrentDirectory), so the PEB
 * read freezes at the spawn dir. For these the title report is the only
 * live cwd source; cmd.exe does update its process cwd and keeps the poll.
 */
const PEB_STALE_SHELL =
  /^(?:(?:powershell|pwsh)(?:\.exe)?|(?:bash|sh|zsh|fish|git-bash)\.exe)$/i;
/** A Windows drive (`C:\…`/`C:/…`) or UNC (`\\srv\share`) absolute path. */
const WINDOWS_ABS_PATH = /^(?:[a-zA-Z]:[\\/]|\\\\)/;

function shellBasename(shell: string): string {
  return shell.split(/[/\\]/).pop()!.toLowerCase();
}

/**
 * The cwd a Windows shell's prompt title carries, or undefined when the
 * title is not a cwd report — a program-set title, a non-Windows shell, or
 * a provider path that is not a filesystem directory (`HKCU:\…`,
 * `Env:\…` — never a bare drive letter, so they fail the path check).
 */
export function windowsCwdFromTitle(title: string, shell: string | undefined): string | undefined {
  if (!shell || !TITLE_CWD_SHELL.test(shellBasename(shell))) return undefined;
  const t = stripUserHost(title.trim());
  if (!WINDOWS_ABS_PATH.test(t)) return undefined;
  // `C:\`/`\\srv\share` roots keep their trailing separator; `C:\foo\` doesn't have one.
  return t.length > 3 && /[\\/]$/.test(t) ? t.slice(0, -1) : t;
}

/**
 * Whether the backend's process-cwd read can report this shell's live
 * directory. False for PowerShell/pwsh on Windows: their location is
 * per-runspace state, so the PEB field the backend reads stays at the
 * spawn directory forever — polling it would overwrite the title-reported
 * cwd with a stale value.
 */
export function processCwdTracksLocation(shell: string | undefined): boolean {
  return !shell || !PEB_STALE_SHELL.test(shellBasename(shell));
}
