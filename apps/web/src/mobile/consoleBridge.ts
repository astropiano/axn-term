import { isNative } from './native';

/**
 * Capacitor forwards each console.* call to logcat as one text line —
 * Error and object arguments arrive as `[object Object]`, which makes
 * remote bugs undebuggable on-device. On native, serialize every argument
 * to readable text (errors keep their stack, objects become JSON) so the
 * log shows what actually failed. Browser devtools render objects fine,
 * so the patch stays native-only.
 */
function safeJson(value: unknown): string {
  const seen = new WeakSet<object>();
  return (
    JSON.stringify(value, (_k, v: unknown) => {
      if (v instanceof Error) return `${v.name}: ${v.message}`;
      if (typeof v === 'bigint') return `${v}n`;
      if (typeof v === 'object' && v !== null) {
        if (seen.has(v)) return '[circular]';
        seen.add(v);
      }
      return v;
    }) ?? 'undefined'
  );
}

function argText(arg: unknown): string {
  if (typeof arg === 'string') return arg;
  if (arg instanceof Error) return arg.stack ?? `${arg.name}: ${arg.message}`;
  if (arg === undefined) return 'undefined';
  if (typeof arg === 'number' || typeof arg === 'boolean' || arg === null || typeof arg === 'bigint') {
    return String(arg);
  }
  // DOMException and friends: {name, message} but JSON.stringify gives {}.
  if (typeof arg === 'object' && 'message' in arg && typeof (arg as { message?: unknown }).message === 'string') {
    const a = arg as { name?: unknown; message: string; stack?: unknown };
    return typeof a.stack === 'string'
      ? a.stack
      : `${typeof a.name === 'string' ? a.name : 'Error'}: ${a.message}`;
  }
  try {
    return safeJson(arg);
  } catch {
    try {
      return String(arg);
    } catch {
      return '[unprintable]';
    }
  }
}

if (isNative) {
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    const orig = console[level].bind(console);
    console[level] = (...args: unknown[]) => orig(args.map(argText).join(' '));
  }
}
