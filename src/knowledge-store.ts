/**
 * Knowledge store that redacts tool inputs more thoroughly before they are
 * written to disk.
 *
 * The core store records every tool call under the working directory. Its own
 * redaction only looks at top-level field names and a few value patterns, so
 * text typed into the browser (for example a wallet password via tl_type) or
 * a script passed to tl_evaluate would be stored verbatim.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { KnowledgeStore } from '@tronlink/tronlink-mcp-core';

type RecordStepParams = Parameters<KnowledgeStore['recordStep']>[0];

/** Free-form inputs that can carry secrets: typed text, clipboard text, scripts. */
const FREE_TEXT_FIELDS = new Set(['text', 'script', 'value']);

/** Field names that always hold secrets. */
const SENSITIVE_FIELD = /password|passphrase|mnemonic|seed|private.?key|secret/i;

/** Identifier fields whose 64-hex values are transaction or block hashes, not keys. */
const IDENTIFIER_FIELD = /^(tx_?id|transaction_?id|hash|block_?hash|ref_block_hash)$/i;

/** Values that look like secrets wherever they appear: 64-hex keys, 12+ word phrases. */
const SENSITIVE_VALUE = [/(^|[^0-9a-fA-F])(0x)?[0-9a-fA-F]{64}([^0-9a-fA-F]|$)/, /^([a-z]+\s+){11,}[a-z]+$/];

/** Redacted values shorter than this are not searched for elsewhere in the record (too common to replace). */
const MIN_SCRUBBED_LENGTH = 4;

/** Redact a tool input; every redacted string is added to `secrets`. */
function redact(value: unknown, key?: string, secrets: Set<string> = new Set()): unknown {
  if (typeof value === 'string') {
    if (key && (FREE_TEXT_FIELDS.has(key) || SENSITIVE_FIELD.test(key))) {
      secrets.add(value);
      return `[REDACTED ${value.length} chars]`;
    }
    if (key && IDENTIFIER_FIELD.test(key)) return value;
    if (!SENSITIVE_VALUE.some((pattern) => pattern.test(value.trim()))) return value;
    secrets.add(value);
    return '[REDACTED]';
  }
  if (Array.isArray(value)) return value.map((item) => redact(item, undefined, secrets));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => {
        if (!SENSITIVE_FIELD.test(k)) return [k, redact(v, k, secrets)];
        if (typeof v === 'string') secrets.add(v);
        return [k, '[REDACTED]'];
      }),
    );
  }
  return value;
}

/** Terminal colour and cursor codes, which Playwright puts into its error messages (also inside quoted input). */
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[A-Za-z]/g;

/**
 * An element as Playwright quotes it in a message, to the end of its line:
 * `<input type="password" value="…"/>`, `<textarea id="x">…</textarea>`.
 * It carries what the field holds — its value attribute, or its text — and
 * prints it unescaped, so a value containing a quote cannot be told from the
 * end of the attribute: the whole element is left out, not parts of it.
 * A bare tag name in a sentence ("is not an <input>, <textarea> or …") is not one.
 */
const QUOTED_ELEMENT = /<([a-zA-Z][\w-]*)(?:\s[^\n]*|>(?![,.]|\s+or\b|\s*$)[^\n]*)/gm;

/**
 * The forms in which a secret can appear in a message: as given, trimmed
 * (a trailing newline is often dropped) and JSON-escaped (a newline as "\n").
 */
function secretForms(secrets: Iterable<string>): string[] {
  const forms = new Set<string>();
  for (const secret of secrets) {
    for (const form of [secret, secret.trim(), JSON.stringify(secret).slice(1, -1)]) {
      if (form.length >= MIN_SCRUBBED_LENGTH) forms.add(form);
    }
  }
  // Longest first, so a secret is replaced whole before any shorter form of it
  return [...forms].sort((a, b) => b.length - a.length);
}

/**
 * Replace the secrets wherever they appear in the strings of `value` (e.g. a
 * typed password quoted in an error). Terminal codes are removed first: they
 * can split a quoted value, as Playwright does at each newline in it.
 */
function scrub<T>(value: T, secrets: string[]): T {
  if (typeof value === 'string') {
    const text = value.replace(ANSI_ESCAPE, '');
    const scrubbed = secrets.reduce((result: string, secret) => result.split(secret).join('[REDACTED]'), text);
    // What a field already holds (a password) is no part of this call's input,
    // so it is not among the secrets — but Playwright quotes the element it acted on
    return scrubbed.replace(QUOTED_ELEMENT, '<$1 [element not recorded]>') as T;
  }
  if (Array.isArray(value)) return value.map((item) => scrub(item, secrets)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, secrets)])) as T;
  }
  return value;
}

/**
 * The input of the tool call being handled, as the client sent it. Core
 * already replaces some input values with "[REDACTED]" before a step reaches
 * the store, so the originals — which an error message may still quote —
 * are taken from here.
 */
const callInput = new AsyncLocalStorage<Record<string, unknown>>();

/** Run a tool call, making its original input available to the store. */
export function withToolInput<T>(input: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  return callInput.run(input, fn);
}

/**
 * Set while the record of a call is held back. Core records a call as its
 * own handler answered it; the server may still answer it otherwise (a read
 * of a page that closed meanwhile, a screen TronLink left at once), and
 * records its own answer then: two records, the first of them wrong. The one
 * record of the call is written once its answer is final (see withFinalOutcome).
 */
const heldSteps = new AsyncLocalStorage<RecordStepParams[] | undefined>();

/**
 * Run a tool call, and write its record when it has ended: one record (the
 * last made for it), with the outcome `final` gives (undefined: as
 * recorded). The history then tells what the caller was told.
 */
export async function withFinalOutcome<T>(
  store: KnowledgeStore, run: () => Promise<T>, final: (value: T) => RecordStepParams['outcome'] | undefined,
): Promise<T> {
  const held: RecordStepParams[] = [];
  let step: RecordStepParams | undefined;
  let outcome: RecordStepParams['outcome'] | undefined;
  try {
    const value = await heldSteps.run(held, run);
    outcome = final(value);
    return value;
  } finally {
    step = held.at(-1);
    // Written outside the hold: a call run within another's (a batch's steps) writes its own record at its own end
    if (step) await heldSteps.run(undefined, () => store.recordStep(outcome ? { ...step!, outcome } : step!).then(() => {}, () => {}));
  }
}

/** Write a record now, as one of its own: not held as the record of the call it is made within (a batch's step that was not run). */
export const recordedApart = <T>(run: () => Promise<T>): Promise<T> => heldSteps.run(undefined, run);

export class RedactingKnowledgeStore extends KnowledgeStore {
  private readonly dir: string;
  /** Steps written so far: part of each file name, which keeps them apart. */
  private written = 0;

  constructor(baseDir: string) {
    super(baseDir);
    this.dir = baseDir;
  }

  /** The session's own record: without it the session is not listed by tl_knowledge_sessions. */
  override async writeSessionMetadata(metadata: Parameters<KnowledgeStore['writeSessionMetadata']>[0]): Promise<string> {
    const sessionDir = path.join(this.dir, metadata.sessionId);
    await fs.promises.mkdir(sessionDir, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(sessionDir, 0o700).catch(() => {});
    const filePath = await super.writeSessionMetadata(metadata);
    await fs.promises.chmod(filePath, 0o600).catch(() => {});
    return filePath;
  }

  override async recordStep(params: RecordStepParams): Promise<string> {
    const held = heldSteps.getStore();
    if (held) {
      held.push(params);
      return '';
    }
    // Create the directories private first, so the step file is never
    // reachable by other users — not even before its own mode is tightened
    const sessionDir = path.join(this.dir, params.sessionId);
    await fs.promises.mkdir(path.join(sessionDir, 'steps'), { recursive: true, mode: 0o700 });
    await fs.promises.chmod(sessionDir, 0o700).catch(() => {});
    await fs.promises.chmod(path.join(sessionDir, 'steps'), 0o700).catch(() => {});
    const found = new Set<string>();
    const input = redact(params.tool.input, undefined, found) as RecordStepParams['tool']['input'];
    const original = callInput.getStore();
    if (original) redact(original, undefined, found);
    // The rest of the record (error message, result summary, page observation)
    // can quote the input — a failed tl_type error contains the text it typed
    const secrets = secretForms(found);
    // Only the free-form parts: the session id and tool name make up the file
    // path, and the artifacts are paths to screenshots
    // Written here, not by core: core names the file after the millisecond
    // and the tool, so steps recorded at once overwrote each other
    const timestamp = new Date().toISOString();
    const record = {
      schemaVersion: 1,
      timestamp,
      sessionId: params.sessionId,
      context: params.context,
      tool: { ...params.tool, input },
      timing: params.timing,
      outcome: scrub(params.outcome, secrets),
      observation: scrub(params.observation, secrets),
      artifacts: params.artifacts,
      labels: params.labels,
    };
    // (a tool's name is what the caller sent, for one that does not exist: no part of a path)
    const filePath = path.join(sessionDir, 'steps', `${timestamp.replace(/[:.]/g, '-')}-${++this.written}-${params.tool.name.replace(/[^\w-]/g, '_').slice(0, 80)}.json`);
    await fs.promises.writeFile(filePath, JSON.stringify(record, null, 2), { mode: 0o600 });
    // Recorded steps describe what was done in the wallet; keep them private to the user
    await fs.promises.chmod(filePath, 0o600).catch(() => {});
    return filePath;
  }
}

/** Exported for tests. */
export { redact as redactToolInput };
