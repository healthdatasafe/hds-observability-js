import { Aggregator } from './aggregator.ts';
import {
  SERVICE_FIELD_RE,
  STATUS_CLASSES,
  type DropReason,
  type Exporter,
  type ServiceIdentity,
  type StatusClass
} from './types.ts';

/** Floor on the window length. Shorter windows approach per-event reporting. */
export const MIN_WINDOW_MS = 60_000;
export const DEFAULT_WINDOW_MS = 300_000;
export const DEFAULT_MIN_CELL_COUNT = 5;
/** Longest a {@link Observability.stop} waits for the last export before giving up on it. */
export const DEFAULT_STOP_TIMEOUT_MS = 2_000;

/**
 * The part of `process` that {@link ObservabilityOptions.flushOnExit} uses.
 * Injectable for tests; defaults to the real `process`.
 */
export interface ExitHookTarget {
  readonly pid: number;
  prependListener: (event: string, listener: () => void) => unknown;
  removeListener: (event: string, listener: () => void) => unknown;
  listenerCount: (event: string) => number;
  kill: (pid: number, signal?: string) => unknown;
}

export interface StopOptions {
  /** Overrides {@link ObservabilityOptions.stopTimeoutMs} for this call. Only the first call's value counts. */
  timeoutMs?: number;
}

export interface ObservabilityOptions<M extends string, E extends string> {
  service: ServiceIdentity;
  /** Every method id that may be recorded. **Route patterns, never concrete paths.** */
  methods: readonly M[];
  /** Every error code that may be recorded. */
  errorCodes: readonly E[];
  exporter: Exporter;
  /** Export cadence and window length. Minimum {@link MIN_WINDOW_MS}. */
  windowMs?: number;
  /** Cells below this count are deferred, never emitted. */
  minCellCount?: number;
  /**
   * Called with the **offending value** every time a payload is refused.
   *
   * The wire carries only the refusal *reason*, and must: the value is a
   * runtime string, which is precisely what may not be emitted. But if it is
   * named nowhere at all, a rising `unknown_method` counter is undiagnosable —
   * the operator can see that something is wrong and has no way to discover
   * *which* method id. Wire this to the service's own logger: local logs stay
   * on our infrastructure and already carry identifiers, so naming it there
   * adds no exposure.
   *
   * Omitting it is supported but warned about once, because "refusals are
   * happening and nobody can tell you what they were" is the same silent
   * inertness this library exists to eliminate.
   *
   * (Defect #2 of the three pryv's post-deploy verification caught, which this
   * emitter shared by construction — found by plan 88 workstream D.)
   */
  onRefused?: (reason: DropReason, value: string) => void;
  /**
   * Bound on the last export done by {@link Observability.stop}, in ms. Default
   * {@link DEFAULT_STOP_TIMEOUT_MS}. Past it `stop()` resolves anyway and the
   * window is lost, named locally through `onRefused('export_failed', …)`.
   */
  stopTimeoutMs?: number;
  /**
   * Opt-in, default `false`: run {@link Observability.stop} on SIGTERM, SIGINT
   * and `beforeExit`, for a host that has no shutdown path of its own.
   *
   * It never changes how the process ends. If the host listens to the signal
   * too, the host keeps the decision to exit (it should `await obs.stop()`
   * itself, which returns the same promise). If nothing else listens, the
   * signal is raised again once the window is out (or the bound has passed), so
   * the process dies of it exactly as it would have without this library.
   * `beforeExit` does not fire on `process.exit()` or on an uncaught signal.
   *
   * A host that already handles its signals should leave this off and call
   * `stop()` from its handler.
   */
  flushOnExit?: boolean;
  /** Injectable clock/timer, for tests. */
  now?: () => number;
  setInterval?: typeof setInterval;
  /** Injectable process, for tests of {@link flushOnExit}. */
  process?: ExitHookTarget;
}

export interface Observability<M extends string, E extends string> {
  recordCall: (method: M, statusClass: StatusClass, durationMs: number) => void;
  recordError: (code: E) => void;
  /** Force a window close and export. Normally driven by the timer. */
  flush: () => Promise<void>;
  /**
   * Stop the timer and export the open window, once. Call it from the host's
   * shutdown path (SIGTERM / SIGINT handler).
   *
   * - **Idempotent:** every call returns the same promise; the window is
   *   exported once.
   * - **Bounded:** resolves within `timeoutMs` (default
   *   {@link ObservabilityOptions.stopTimeoutMs}) even if the exporter hangs.
   * - **Never rejects.**
   * - **Small cells still wait:** a cell under `minCellCount` is not sent
   *   early. It ends with the process, unsent (FENCES.md, fence 4).
   */
  stop: (options?: StopOptions) => Promise<void>;
}

/**
 * Build the emitter.
 *
 * `methods` and `errorCodes` are the allow-list. Anything not in them is
 * refused and counted, never sent — which is what stops a template literal such
 * as `` `GET /users/${username}` `` from reaching the vendor: it does not match
 * a registered pattern, so it is dropped rather than emitted.
 *
 * Refusals never throw. A telemetry path must not be able to take down the
 * service it observes.
 */
export function createObservability<M extends string, E extends string> (
  options: ObservabilityOptions<M, E>
): Observability<M, E> {
  const {
    service,
    methods,
    errorCodes,
    exporter,
    windowMs = DEFAULT_WINDOW_MS,
    minCellCount = DEFAULT_MIN_CELL_COUNT,
    onRefused,
    stopTimeoutMs = DEFAULT_STOP_TIMEOUT_MS,
    flushOnExit = false,
    now = Date.now,
    setInterval: setIntervalFn = setInterval
  } = options;

  for (const [field, value] of Object.entries(service)) {
    if (!SERVICE_FIELD_RE.test(value)) {
      throw new Error(`hds-observability: service.${field} must match ${SERVICE_FIELD_RE}`);
    }
  }
  // An empty allow-list refuses EVERY datapoint as unknown, producing an
  // emitter that reports itself configured and sends nothing but drop counts.
  // That is not a hypothetical: it is how the previous generation of this layer
  // sat inert for six weeks, and pryv hit the identical shape upstream. Fail at
  // construction, loudly, rather than at runtime, silently.
  if (methods.length === 0) {
    throw new Error('hds-observability: methods must not be empty — an empty allow-list refuses every call and emits only drop counts');
  }
  if (errorCodes.length === 0) {
    throw new Error('hds-observability: errorCodes must not be empty — an empty allow-list refuses every error and emits only drop counts');
  }
  if (windowMs < MIN_WINDOW_MS) {
    throw new Error(`hds-observability: windowMs must be >= ${MIN_WINDOW_MS}`);
  }
  if (minCellCount < 1) {
    throw new Error('hds-observability: minCellCount must be >= 1');
  }
  if (!Number.isFinite(stopTimeoutMs) || stopTimeoutMs < 0) {
    throw new Error('hds-observability: stopTimeoutMs must be a finite number >= 0');
  }

  const knownMethods = new Set<string>(methods);
  const knownCodes = new Set<string>(errorCodes);
  const knownStatus = new Set<string>(STATUS_CLASSES);
  const agg = new Aggregator(minCellCount, now());

  let exporting: Promise<void> = Promise.resolve();
  let warnedNoSink = false;

  /**
   * Count the refusal on the wire (reason only) AND name the offending value
   * locally. Never throws: a telemetry path must not be able to take down the
   * service it observes, and that includes a caller's faulty logger.
   */
  function refuse (reason: DropReason, value: unknown): void {
    agg.recordDrop(reason);
    if (onRefused === undefined) {
      if (!warnedNoSink) {
        warnedNoSink = true;
        console.warn(
          `hds-observability: refusing payloads (${reason}) but no onRefused sink is configured — ` +
          'the offending values are being discarded and these drops cannot be diagnosed. ' +
          'Pass onRefused to route them to your local logger.'
        );
      }
      return;
    }
    try {
      onRefused(reason, typeof value === 'string' ? value : String(value));
    } catch { /* a broken sink must not break the caller */ }
  }

  async function flush (): Promise<void> {
    const window = agg.flush(now());
    if (window === null) return;
    try {
      await exporter(window, service);
    } catch (err) {
      // Never surface a telemetry failure to the caller. The next window will
      // carry an `export_failed` count so the loss is itself observable — and
      // the reason goes to the local sink, because a count that says only
      // "export failed" leaves an operator with nothing to act on. (The
      // message is local-only; it never reaches the wire.)
      refuse('export_failed', err instanceof Error ? err.message : err);
    }
  }

  const timer = setIntervalFn(() => {
    exporting = exporting.then(flush, flush);
  }, windowMs);
  // Do not hold the process open for telemetry.
  (timer as { unref?: () => void }).unref?.();

  let stopping: Promise<void> | null = null;

  function stop (stopOptions: StopOptions = {}): Promise<void> {
    if (stopping !== null) return stopping;
    const timeoutMs = stopOptions.timeoutMs ?? stopTimeoutMs;
    clearInterval(timer);
    removeExitHooks();
    // After any export already in flight, so the open window is the last one.
    const last = exporting.then(flush, flush);
    exporting = last;
    let bound: ReturnType<typeof setTimeout> | undefined;
    // Kept referenced on purpose: under a signal with no other listener, an
    // exporter that hangs without holding the loop must still end in the
    // re-raise below, not in a quiet exit with code 0.
    const timedOut = new Promise<boolean>((resolve) => {
      bound = setTimeout(() => resolve(true), timeoutMs);
    });
    stopping = Promise.race([last.then(() => false), timedOut]).then((late) => {
      clearTimeout(bound);
      if (late) refuse('export_failed', `hds-observability: the shutdown export did not finish within ${timeoutMs} ms; the open window is lost`);
    });
    return stopping;
  }

  const hookTarget = options.process ?? (process as unknown as ExitHookTarget);
  let hooksInstalled = false;

  function onSignal (signal: 'SIGTERM' | 'SIGINT'): void {
    // Prepended, so this runs before any host listener, `once` ones included:
    // the count is still exact here.
    const hostHandles = hookTarget.listenerCount(signal) > 1;
    stop().then(() => {
      if (hostHandles) return; // the host decides how and when to exit
      try { hookTarget.kill(hookTarget.pid, signal); } catch { /* nothing left to do */ }
    });
  }
  const onSigterm = (): void => onSignal('SIGTERM');
  const onSigint = (): void => onSignal('SIGINT');
  const onBeforeExit = (): void => { stop(); };

  function removeExitHooks (): void {
    if (!hooksInstalled) return;
    hooksInstalled = false;
    hookTarget.removeListener('SIGTERM', onSigterm);
    hookTarget.removeListener('SIGINT', onSigint);
    hookTarget.removeListener('beforeExit', onBeforeExit);
  }

  if (flushOnExit) {
    hookTarget.prependListener('SIGTERM', onSigterm);
    hookTarget.prependListener('SIGINT', onSigint);
    hookTarget.prependListener('beforeExit', onBeforeExit);
    hooksInstalled = true;
  }

  return {
    recordCall (method, statusClass, durationMs) {
      if (!knownMethods.has(method)) return refuse('unknown_method', method);
      if (!knownStatus.has(statusClass)) return refuse('unknown_status_class', statusClass);
      if (!Number.isFinite(durationMs) || durationMs < 0) return refuse('invalid_duration', durationMs);
      agg.recordCall(method, statusClass, durationMs);
    },
    recordError (code) {
      if (!knownCodes.has(code)) return refuse('unknown_error_code', code);
      agg.recordError(code);
    },
    flush,
    stop
  };
}
