import type { LogLevel } from './config.js';

export type LogContext = Record<string, unknown>;

/** Replacement for sensitive keys and registered secret values. */
export const REDACTED = '<redacted>';
const CIRCULAR = '[Circular]';
const TRUNCATED = '[Truncated]';
/** A context value that throws while being read cannot be logged safely. */
const UNSERIALISABLE = '[Unserialisable]';
const MAX_DEPTH = 6;
/** Values shorter than this are too generic to replace safely. */
const MIN_SECRET_LENGTH = 6;
const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
/** Matched against the key with separators stripped, e.g. `access_token` → `accesstoken`. */
const SENSITIVE_SUFFIX = /(token|secret|password|passwd|apikey|privatekey|credential|authorization|cookie|session)$/;
/**
 * Credential words that keep their meaning after a qualifier, e.g. `secret_key`,
 * `passwordHash`, or `tokenValue`. Matching whole words avoids redacting names
 * such as `author` or `tokenizer`, which merely contain a credential word.
 */
const SENSITIVE_WORDS = new Set([
  'auth', 'cookie', 'cookies', 'credential', 'credentials', 'encryption',
  'passwd', 'password', 'passwords', 'secret', 'secrets', 'session',
  'sessions', 'signing', 'token', 'tokens',
]);

/** Splits `secret_key`, `secretKey`, and `secret-key` into lower-case words. */
function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^a-z0-9]+/i)
    .map((word) => word.toLowerCase())
    .filter(Boolean);
}

function isSensitiveKey(key: string): boolean {
  const words = keyWords(key);
  const normalised = words.join('');
  return normalised === 'jwt'
    || normalised === 'bearer'
    || SENSITIVE_SUFFIX.test(normalised)
    || words.some((word) => SENSITIVE_WORDS.has(word));
}

function redactText(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) result = result.split(secret).join(REDACTED);
  return result;
}

/** Best-effort reason for a context value that threw while being serialised. */
function describeError(error: unknown, secrets: readonly string[]): string {
  try {
    if (error instanceof Error) return redactText(error.message, secrets);
    return typeof error === 'string' ? redactText(error, secrets) : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** An invalid Date must not turn a diagnostic log line into a thrown RangeError. */
function toIsoTimestamp(value: Date): string {
  return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
}

function serialise(value: unknown, secrets: readonly string[], seen: WeakSet<object>, depth: number): unknown {
  if (typeof value === 'string') return redactText(value, secrets);
  if (typeof value === 'bigint') return value.toString();
  // Functions are not JSON data. Copying one (notably an own `toJSON`) would let
  // JSON.stringify call it after redaction, leaking its result or throwing.
  if (typeof value === 'function') return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (depth > MAX_DEPTH) return TRUNCATED;
  if (value instanceof Date) return toIsoTimestamp(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message, secrets),
      stack: value.stack === undefined ? undefined : redactText(value.stack, secrets),
    };
  }
  if (seen.has(value)) return CIRCULAR;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => serialise(item, secrets, seen, depth + 1));
    // Null prototype: a `__proto__` key from untrusted JSON stays data instead of
    // replacing the result's prototype (which could hide fields or inject toJSON).
    const result = Object.create(null) as Record<string, unknown>;
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      // A registered secret can also arrive as a key (for example a map built
      // from untrusted input), so redact the key itself and not only its value.
      // A key that merely names a credential keeps its name and loses its value.
      const redactedKey = redactText(key, secrets);
      // When the key itself was a registered secret it is already hidden, and
      // the credential-name heuristic no longer applies: the key was a value,
      // not a name, so its value must not be swallowed as well.
      const keyWasSecret = redactedKey !== key;
      result[redactedKey] = !keyWasSecret && isSensitiveKey(key) ? REDACTED : serialise(item, secrets, seen, depth + 1);
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

export interface LoggerOptions {
  level: LogLevel;
  /** Base context merged into every line. */
  context?: LogContext;
  /** Secret values (for example the bot token) replaced wherever they appear. */
  secrets?: readonly string[];
  /** Injectable clock keeps `ts` deterministic in tests. */
  now?: () => number | Date;
  /** Injectable sink keeps stdout clean in tests. */
  sink?: (line: string) => void;
}

export interface Logger {
  readonly level: LogLevel;
  log(level: LogLevel, message: string, context?: LogContext): void;
  child(context: LogContext): Logger;
}

class JsonLogger implements Logger {
  private readonly secrets: readonly string[];
  private readonly now: () => number | Date;
  private readonly sink: (line: string) => void;
  constructor(readonly level: LogLevel, private readonly context: LogContext, options: LoggerOptions) {
    this.secrets = (options.secrets ?? []).filter((secret) => secret.length >= MIN_SECRET_LENGTH);
    this.now = options.now ?? (() => new Date());
    this.sink = options.sink ?? ((line) => { process.stdout.write(`${line}\n`); });
  }

  log(level: LogLevel, message: string, context: LogContext = {}): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.level]) return;
    let merged: LogContext;
    try {
      // Spreading invokes getters, and serialise walks untrusted objects. A
      // throwing getter or Proxy trap must not abort the log line or escape to
      // the caller: keep the message, drop the unsafe context, and name why.
      merged = serialise({ ...this.context, ...context }, this.secrets, new WeakSet(), 0) as LogContext;
    } catch (error) {
      merged = {
        context: UNSERIALISABLE,
        context_error: describeError(error, this.secrets),
      };
    }
    const line = {
      ...merged,
      ts: toIsoTimestamp(new Date(this.now())),
      level,
      msg: redactText(message, this.secrets),
    };
    this.sink(JSON.stringify(line));
  }

  child(context: LogContext): Logger {
    return new JsonLogger(this.level, { ...this.context, ...context }, {
      level: this.level, secrets: this.secrets, now: this.now, sink: this.sink,
    });
  }
}

/**
 * Dependency-free JSON-lines logger: one object per line, levels, child context,
 * and best-effort redaction. Logging must never throw on the boot path, so
 * circular or excessively deep values degrade to `[Circular]`/`[Truncated]`.
 */
export function createLogger(options: LoggerOptions): Logger {
  return new JsonLogger(options.level, options.context ?? {}, options);
}
