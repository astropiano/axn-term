/** Kind of a failed agent spawn, derived from the raw OS / backend error text. */
export type SpawnErrorKind = 'not-found' | 'permission-denied' | 'other';

/**
 * Classify a `spawnProcess` rejection so the UI can show a readable
 * message. Matches Rust io::Error text (`os error 2` / `os error 13`),
 * libc wording and Node-style codes (`ENOENT` / `EACCES`).
 */
export function classifySpawnError(err: unknown): SpawnErrorKind {
  const msg = String(err);
  if (/\bENOENT\b|no such file or directory|os error 2\b|program not found/i.test(msg))
    return 'not-found';
  if (/\bEACCES\b|permission denied|os error 13\b/i.test(msg)) return 'permission-denied';
  return 'other';
}
