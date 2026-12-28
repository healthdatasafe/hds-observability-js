# Changelog

## [0.3.0] — 2026-12-28

### Fixed — a restart or deploy could drop the open window (B-2026-12-24-12)

Windows live in memory and export every `windowMs`, so a process stopped inside a
window lost it: on 2026-12-24 a container restart 20 s after a burst of errors meant
they never reached the backend. `stop()` already exported the open window, but it
could be called twice (two exports), had no bound of its own, and nothing ran it
unless the host did.

- `stop()` is now **idempotent** (one shared promise, one export), **bounded**
  (`stopTimeoutMs`, default 2 s, or `stop({ timeoutMs })`; past it the window is lost
  and named locally through `onRefused('export_failed', …)`), and **never rejects**.
- New opt-in **`flushOnExit`**: runs `stop()` on SIGTERM, SIGINT and `beforeExit`.
  The hooks are prepended and never change how the process ends: with a host
  listener on the signal the host keeps the exit; with none, the signal is raised
  again after the export. Default off; services that handle their own signals call
  `stop()` from their handler.
- Cells under `minCellCount` are **not** sent at shutdown: they end with the process
  (FENCES.md, new fence 14 and "Deliberate consequences").
- New exports: `DEFAULT_STOP_TIMEOUT_MS`, `StopOptions`, `ExitHookTarget`.
- Instrumentation scope version `0.3.0`.

### Changed
- Security: lockfile updates for the dev tools' brace-expansion and js-yaml (fixes the open advisories; dev only, no
  code change).
- Lint toolchain: eslint 10 and neostandard 0.14.1 (dev only, no code change).

## [0.2.2] — 2026-09-29

### Fixed — the emitted instrumentation scope version

`src/otlp.ts` still reported scope version `0.2.0` after the 0.2.1 release, so the
backend could not tell which emitter build produced a window (the check fence 13
relies on). It now reports `0.2.2`, matching `package.json`.

## [0.2.1]

### Changed — `exports` resolve to the built `dist/` (types + import), not the `.ts` source

## [0.2.0] — 2026-07-29

Plan 88 workstream D. Two defects found by **verifying against a running
collector** rather than reviewing the code — both of which a green suite had
already passed, and both of which pryv's own post-deploy verification caught in
their equivalent emitter. That is the whole argument for fence 13.

### Fixed — an empty allow-list produced a silently inert emitter

`createObservability` accepted `methods: []` / `errorCodes: []`. The result
refuses **every** datapoint as unknown, so the service reports itself
instrumented and ships nothing but drop counts. This is the exact shape that let
the previous generation of this layer sit inert for six weeks without a test
failing. Construction now throws instead. **Breaking** for anyone who was
(pointlessly) constructing with an empty list.

### Added — `onRefused`, so a refusal names the offending value

The wire carries only the refusal *reason*, and must: the value is a runtime
string, which is precisely what may not be emitted. But it was previously named
**nowhere at all**, which made a rising `unknown_method` counter undiagnosable —
an operator could see that something was wrong and had no way to discover which
method id. `onRefused(reason, value)` routes it to the service's own logger;
local logs stay on our infrastructure and already carry identifiers, so this
adds no exposure.

Omitting the sink is supported but warns **once**, because "refusals are
happening and nobody can tell you what they were" is the same blindness this
library exists to eliminate. Export failures now also report their cause to the
sink rather than being swallowed into a bare `export_failed` count.

### Added — the workstream D payload sweep (`tests/sweep.test.ts`)

Drives the **real `otlpExporter` at a real socket** and sweeps the bytes that
actually left the process. The pre-existing fence tests capture `Window` objects
from an in-memory exporter and assert against `buildPayload` — that asserts our
own objects and never exercises the transport, the one layer where a payload
could acquire something on the way out.

Ten identifier strings (username, email, record id, credential-bearing URL,
attachment path, bearer token, stream id, password, phone, national id) pushed
through **every position a caller can reach** — interpolated method, status
class, error code, and junk durations — each with positive controls, because a
sweep that finds nothing because nothing was sent proves nothing. Also asserts
the auth header does not bleed into the body, and **enumerates** the attribute
inventory rather than checking for absence.

**Verified end-to-end against the live dev collector** (`_local/scripts/obs/sweep-against-collector.ts`),
not just in-process: 30 identifier/position combinations refused, capture file
grew 92,606 → 94,596 bytes with the positive controls present, and zero
occurrences of any marker. Attribute inventory in the capture is exactly
`code`, `method`, `reason`, `service.instance.id`, `service.name`,
`service.version`, `status_class`.

### Not applicable — the third defect

pryv's third finding was `..` escaping their stack-frame sanitizer. There is no
frame sanitizer here to escape: no API accepts a stack, a message, or any
free-text field, so fence 3 holds by construction rather than by sanitisation.
Asserted as a test so that adding such a field breaks the build.

## [0.1.0]

- Initial library (plan 88, workstream 2). Allow-list telemetry emitter: aggregate
  metrics and error counts over OTLP/HTTP, no vendor SDK in the process, no
  free-text parameter anywhere in the API.
- `createObservability` — registered method patterns and error codes are the
  allow-list; anything else is refused and counted under
  `hds.telemetry.dropped`. Refusals never throw.
- `Aggregator` — fixed windows (default 5 min, floored at 60 s) with small-cell
  **deferral**: cells below `minCellCount` (default 5) accumulate into the next
  window rather than being dropped, so totals survive and only their timing is
  coarsened.
- `otlpExporter` / `buildPayload` — OTLP/HTTP JSON via `fetch`. Resource is
  exactly `service.name`, `service.version`, `service.instance.id`; nothing is
  detected or appended.
- `docs/FENCES.md` — the nine guarantees, the code enforcing each, the test
  proving it, and the deliberate gaps this library does not cover (transport
  metadata, collector-added attributes, egress).
- Fence tests assert what the **transport** would carry, including a probe sweep
  proving a caller-supplied value cannot reach the wire through any entry point.
