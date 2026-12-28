import { createObservability } from '../../src/observability.ts';
import { otlpExporter } from '../../src/otlp.ts';

/**
 * Child process for `shutdown.test.ts`: a real `process`, a real socket.
 * argv: <endpoint> <mode>, mode one of `signal` (no host handler), `host` (the
 * host handles SIGTERM and exits 3), `natural` (the event loop empties).
 */
const [endpoint, mode] = process.argv.slice(2);

const obs = createObservability({
  service: { name: 'exit-child', version: '1.0.0', instance: 'i-01' },
  methods: ['POST /sync'],
  errorCodes: ['SYNC_TIMEOUT'],
  exporter: otlpExporter({ endpoint }),
  onRefused: () => {},
  flushOnExit: true
});

for (let i = 0; i < 5; i++) obs.recordError('SYNC_TIMEOUT');

if (mode === 'host') {
  process.once('SIGTERM', () => {
    obs.stop().then(() => process.exit(3));
  });
}
if (mode !== 'natural') {
  setInterval(() => {}, 60_000);
}
process.stdout.write('ready\n');
