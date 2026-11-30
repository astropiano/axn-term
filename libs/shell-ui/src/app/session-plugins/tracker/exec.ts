import { appRuntime } from '../../appRuntime';
import { assertNotTruncated, compactCliError, forgeCliCommand, type ForgeCli } from '../forge';

/** Command runner — `appRuntime().exec` in the app, a stub in tests. */
export type Exec = (command: string) => Promise<string>;

let override: Exec | undefined;

/** Test hook: route every tracker command through `exec` (undefined restores the app runtime). */
export function setTrackerExec(exec: Exec | undefined): void {
  override = exec;
}

export async function runCommand(command: string): Promise<string> {
  if (override) return override(command);
  const rt = appRuntime();
  if (!rt) throw new Error('No session is open to run tracker commands in.');
  return rt.exec(command);
}

/** `gh …` / `glab …` with the presence guard; output-cap and error compaction applied. */
export async function runCli(cli: ForgeCli, args: string): Promise<string> {
  let out: string;
  try {
    out = await runCommand(forgeCliCommand(cli, args));
  } catch (e) {
    throw new Error(compactCliError(String(e instanceof Error ? e.message : e)));
  }
  assertNotTruncated(cli, out);
  return out;
}

export function parseJson<T>(out: string, what: string): T {
  try {
    return JSON.parse(out) as T;
  } catch {
    throw new Error(`${what}: unexpected response`);
  }
}
