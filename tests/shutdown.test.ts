import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createObservability, type ExitHookTarget } from '../src/observability.ts';
import type { DropReason, Exporter, ServiceIdentity, Window } from '../src/types.ts';

/**
 * B-2026-12-24-12: a restart or deploy dropped the open window. These tests
 * cover the shutdown export: once, bounded, never rejecting, small cells still
 * withheld, and opt-in exit hooks that never change how the process ends.
 */

const SERVICE: ServiceIdentity = { name: 'bridge-test', version: '1.0.0', instance: 'i-01' };
const METHODS = ['POST /sync'] as const;
const CODES = ['SYNC_TIMEOUT', 'AUTH_FAILED'] as const;

/** A stand-in for `process`: real listener bookkeeping, recorded `kill`. */
class FakeProcess extends EventEmitter implements ExitHookTarget {
  readonly pid = 4242;
  kills: Array<{ pid: number, signal?: string }> = [];
  kill (pid: number, signal?: string): boolean {
    this.kills.push({ pid, signal });
    return true;
  }
}

interface HarnessOptions {
  exporter?: Exporter;
  flushOnExit?: boolean;
  stopTimeoutMs?: number;
  proc?: FakeProcess;
}

function harness (opts: HarnessOptions = {}) {
  const sent: Window[] = [];
  const refused: Array<[DropReason, string]> = [];
  const proc = opts.proc ?? new FakeProcess();
  const obs = createObservability({
    service: SERVICE,
    methods: METHODS,
    errorCodes: CODES,
    exporter: opts.exporter ?? (async (w) => { sent.push(w); }),
    minCellCount: 5,
    onRefused: (reason, value) => { refused.push([reason, value]); },
    stopTimeoutMs: opts.stopTimeoutMs,
    flushOnExit: opts.flushOnExit,
    process: proc,
    setInterval: (() => ({ unref () {} })) as unknown as typeof setInterval
  });
  return { obs, sent, refused, proc };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('shutdown: stop() exports the open window', () => {
  it('sends the cells at or above the threshold', async () => {
    const { obs, sent } = harness();
    for (let i = 0; i < 8; i++) obs.recordError('SYNC_TIMEOUT');
    await obs.stop();
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].errors, [{ code: 'SYNC_TIMEOUT', count: 8 }]);
  });

  it('does not send a cell under the threshold early', async () => {
    const { obs, sent } = harness();
    for (let i = 0; i < 6; i++) obs.recordCall('POST /sync', '2xx', 3);
    obs.recordError('AUTH_FAILED'); // a single rare event
    await obs.stop();
    assert.equal(sent.length, 1, 'positive control: the window above the threshold left');
    assert.deepEqual(sent[0].errors, [], 'a cell of 1 was sent at shutdown');
    assert.equal(sent[0].calls[0].count, 6);
  });

  it('is idempotent: one export however many times it is called', async () => {
    const { obs, sent } = harness();
    for (let i = 0; i < 5; i++) obs.recordError('SYNC_TIMEOUT');
    const a = obs.stop();
    const b = obs.stop();
    assert.equal(a, b, 'a second call started a second stop');
    await Promise.all([a, b, obs.stop()]);
    assert.equal(sent.length, 1);
  });

  it('is bounded: a hanging exporter does not hold the stop, and the loss is named locally', async () => {
    const { obs, refused } = harness({ exporter: () => new Promise<void>(() => {}), stopTimeoutMs: 30 });
    for (let i = 0; i < 5; i++) obs.recordError('SYNC_TIMEOUT');
    const t0 = Date.now();
    await obs.stop();
    assert.ok(Date.now() - t0 < 1_000, 'stop() waited past its bound');
    assert.equal(refused.length, 1);
    assert.equal(refused[0][0], 'export_failed');
    assert.match(refused[0][1], /did not finish within 30 ms/);
  });

  it('a per-call timeout overrides the default', async () => {
    const { obs, refused } = harness({ exporter: () => new Promise<void>(() => {}), stopTimeoutMs: 60_000 });
    for (let i = 0; i < 5; i++) obs.recordError('SYNC_TIMEOUT');
    await obs.stop({ timeoutMs: 10 });
    assert.match(refused[0][1], /within 10 ms/);
  });

  it('never rejects when the exporter fails', async () => {
    const { obs, refused } = harness({ exporter: async () => { throw new Error('collector down'); } });
    for (let i = 0; i < 5; i++) obs.recordError('SYNC_TIMEOUT');
    await obs.stop();
    assert.deepEqual(refused, [['export_failed', 'collector down']]);
  });

  it('an export in flight at stop time still delivers, and the stop sends the rest', async () => {
    let release!: () => void;
    const sent: Window[] = [];
    let first = true;
    const exporter: Exporter = async (w) => {
      if (first) { first = false; await new Promise<void>((resolve) => { release = resolve; }); }
      sent.push(w);
    };
    const { obs } = harness({ exporter });
    for (let i = 0; i < 5; i++) obs.recordError('SYNC_TIMEOUT');
    const inFlight = obs.flush();
    for (let i = 0; i < 5; i++) obs.recordError('AUTH_FAILED');
    const stopped = obs.stop();
    await tick();
    release();
    await Promise.all([inFlight, stopped]);
    assert.deepEqual(sent.map((w) => w.errors[0].code).sort(), ['AUTH_FAILED', 'SYNC_TIMEOUT']);
  });

  it('rejects a negative stopTimeoutMs at construction', () => {
    assert.throws(() => harness({ stopTimeoutMs: -1 }), /stopTimeoutMs must be/);
  });
});

describe('shutdown: flushOnExit hooks', () => {
  it('installs nothing unless asked', () => {
    const { proc } = harness();
    assert.equal(proc.listenerCount('SIGTERM'), 0);
    assert.equal(proc.listenerCount('SIGINT'), 0);
    assert.equal(proc.listenerCount('beforeExit'), 0);
  });

  it('SIGTERM with no host listener: exports, removes its hooks, then re-raises the signal', async () => {
    const { obs, sent, proc } = harness({ flushOnExit: true });
    for (let i = 0; i < 5; i++) obs.recordError('SYNC_TIMEOUT');
    proc.emit('SIGTERM');
    await obs.stop();
    await tick();
    assert.equal(sent.length, 1);
    assert.deepEqual(proc.kills, [{ pid: 4242, signal: 'SIGTERM' }],
      'the default end of the process (death by the signal) was not restored');
    assert.equal(proc.listenerCount('SIGTERM'), 0);
    assert.equal(proc.listenerCount('SIGINT'), 0);
    assert.equal(proc.listenerCount('beforeExit'), 0);
  });

  it('SIGINT with no host listener re-raises SIGINT', async () => {
    const { obs, proc } = harness({ flushOnExit: true });
    proc.emit('SIGINT');
    await obs.stop();
    await tick();
    assert.deepEqual(proc.kills, [{ pid: 4242, signal: 'SIGINT' }]);
  });

  it('SIGTERM with a host listener (even a `once` one registered first): exports, never re-raises, the host still runs', async () => {
    const proc = new FakeProcess();
    let hostCalls = 0;
    let hostStop: Promise<void> | undefined;
    const ref: { h?: ReturnType<typeof harness> } = {};
    proc.once('SIGTERM', () => { hostCalls++; hostStop = ref.h?.obs.stop(); });
    ref.h = harness({ flushOnExit: true, proc });
    const { obs, sent } = ref.h;
    for (let i = 0; i < 5; i++) obs.recordError('SYNC_TIMEOUT');
    proc.emit('SIGTERM');
    assert.equal(hostCalls, 1, 'the host handler did not run');
    await hostStop;
    await tick();
    assert.equal(sent.length, 1, 'the host stop and the hook exported twice');
    assert.deepEqual(proc.kills, [], 'the library re-raised a signal the host handles');
  });

  it('beforeExit exports once, even when the event fires again', async () => {
    const { obs, sent, proc } = harness({ flushOnExit: true });
    for (let i = 0; i < 5; i++) obs.recordError('SYNC_TIMEOUT');
    proc.emit('beforeExit', 0);
    proc.emit('beforeExit', 0);
    await obs.stop();
    assert.equal(sent.length, 1);
    assert.deepEqual(proc.kills, []);
  });

  it('an explicit stop() removes the hooks, so a later signal keeps its default action', async () => {
    const { obs, proc } = harness({ flushOnExit: true });
    await obs.stop();
    assert.equal(proc.listenerCount('SIGTERM'), 0);
    assert.equal(proc.listenerCount('beforeExit'), 0);
  });
});

/**
 * The same hooks on a real `process`, exporting over a real socket: what
 * reaches the collector, and how the child ends (exit code or signal).
 */
describe('shutdown: flushOnExit in a real child process', function () {
  this.timeout(20_000);
  const CHILD = fileURLToPath(new URL('./fixtures/exit-child.ts', import.meta.url));

  async function run (mode: 'signal' | 'host' | 'natural') {
    const bodies: string[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => { bodies.push(Buffer.concat(chunks).toString('utf8')); res.writeHead(200).end('{}'); });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const child = spawn(process.execPath, [CHILD, `http://127.0.0.1:${port}/v1/metrics`, mode], { stdio: ['ignore', 'pipe', 'inherit'] });
      const ended = new Promise<{ code: number | null, signal: NodeJS.Signals | null }>((resolve) => {
        child.on('exit', (code, signal) => resolve({ code, signal }));
      });
      await new Promise<void>((resolve) => {
        child.stdout.on('data', (d: Buffer) => { if (d.toString().includes('ready')) resolve(); });
      });
      if (mode !== 'natural') child.kill('SIGTERM');
      return { ...(await ended), bodies };
    } finally {
      server.close();
    }
  }

  it('no host handler: the window reaches the collector, then the child dies of SIGTERM', async () => {
    const r = await run('signal');
    assert.equal(r.bodies.length, 1);
    assert.ok(r.bodies[0].includes('SYNC_TIMEOUT'));
    assert.deepEqual([r.code, r.signal], [null, 'SIGTERM'], 'the end of the process changed');
  });

  it('host handler: the window reaches the collector and the host exit code is kept', async () => {
    const r = await run('host');
    assert.equal(r.bodies.length, 1);
    assert.deepEqual([r.code, r.signal], [3, null]);
  });

  it('natural end (beforeExit): the window reaches the collector and the exit code stays 0', async () => {
    const r = await run('natural');
    assert.equal(r.bodies.length, 1);
    assert.deepEqual([r.code, r.signal], [0, null]);
  });
});
