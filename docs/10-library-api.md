# Library API and JSON Contract

PALEE is published as `@kuldeep2822k/palee`. The CLI is the product; the package also ships a library entry point and a machine-readable CLI contract. This page states which parts are supported, so a consumer can tell an intentional API from an implementation detail.

## Importing the library

The documented entry point is the package root:

```typescript
import {
  loadTopics,
  computeTopicMastery,
  MASTERY_THRESHOLD,
  type LoadedTopic,
} from '@kuldeep2822k/palee';
```

`package.json` maps the root to `dist/src/index.js` (types at `dist/src/index.d.ts`). The complete root surface is listed in [`test/fixtures/public-api.golden.json`](https://github.com/Kuldeep2822k/cli/blob/main/test/fixtures/public-api.golden.json); `test/public-api-surface.test.ts` fails when an export is added or removed without updating that file. Treat the golden list as the API report: adding an export is a feature, removing or renaming one is a breaking change.

### Deep imports

The package predates its `exports` map, so every path that used to be importable still resolves:

```typescript
// Both spellings work for existing v1.x consumers.
const mastery = require('@kuldeep2822k/palee/dist/src/engine/mastery.js');
const same = require('@kuldeep2822k/palee/dist/src/engine/mastery');
```

The map keeps that compatibility with wildcard patterns (`./dist/*.js`, `./dist/*.d.ts`, `./dist/*.json`, and `./dist/*` → `./dist/*.js` for the extensionless spelling). Those paths are **not** part of the supported facade: a module can move between minor releases, and only the root barrel and `./package.json` are promised. If you depend on a deep path, import the root export instead where one exists.

`src/` and `test/` are deliberately not exposed through the package name.

## JSON contract

The `--json` / `PALEE_JSON` output of the CLI is a machine-readable contract. Three rules apply to every command.

### One error envelope

Every machine-readable failure is a single object on `stderr`:

```json
{"status":"error","error":"Vault path not found: /tmp/missing"}
```

`status` and `error` are always present. Command-specific fields ride along in the same object:

| Field | Commands | Meaning |
| --- | --- | --- |
| `code` | fatal entry-point errors | The process exit code (`5` for an unexpected exception). Handled refusals rely on the process exit status. |
| `remedy` | `config`, `session` | The human guidance line, when there is one. |
| `valid_actions` | `config`, `session` | The accepted action names for an unknown action. |
| `matches` | `progress --topic`, `session` | Candidate topic IDs for an ambiguous query. |

A success document never carries `status: "error"`. Fatal errors leave on `stderr` like every other failure; a consumer that parses only `stdout` cannot mistake a crash for a success payload.

Two exceptions are deliberate. `palee validate --json` writes its validation report (`valid` and `errors[]`) to `stdout` and exits `3`; it does not emit this envelope. Commander parse-time rejections — an unknown flag, a missing argument — remain text on `stderr` with exit `2`, because no command handler has run yet. Callers that need to classify those refusals should use the exit status.

### One mastery key

A topic-level score is emitted as `mastery`. `topic_mastery` is kept alongside it as a **deprecated alias** of the same value and will not be removed before v2. New consumers should read `mastery`; old parsers keep working. The aggregate `progress` document keeps its own names (`global_mastery`, `avg_mastery`) because those are vault-wide figures, not a topic score.

```json
{"id":"T-rust","title":"Rust","mastery":0.82,"topic_mastery":0.82}
```

### One `due_at` type

At the JSON boundary, `due_at` is an ISO 8601 timestamp or `null`:

```json
{"due_at":"2026-12-04T00:00:00.000Z"}
```

A vault note may spell `due_at` as a date-only `YYYY-MM-DD` or as a full ISO timestamp. Both are accepted on read through the shared due-date reader, so a hand-edited or older note still schedules correctly; the boundary always emits the ISO form so a consumer has one type to parse.

## Stability

| Surface | Stability |
| --- | --- |
| Root exports (`@kuldeep2822k/palee`) | Supported. Additive in minor releases; removal or rename is breaking. |
| JSON success documents | Additive fields are safe; documented keys keep their meaning. |
| Error envelope | `status` + `error` are stable; extra fields are additive. |
| `due_at` | ISO 8601 string or `null`. |
| Exit codes | `0` ok, `1` partial completion (some work already succeeded), `2` usage/config, `3` validation, `4` conflict, `5` unexpected. |
| `dist/**` deep imports | Kept working for v1.x, but not part of the supported facade. |
| `src/**`, `test/**` | Not exported. |

The CLI's exit-code and error contract is recorded in [ADR-0024](/adr/0024-exit-codes-and-error-contract); the invariant register is in `planning/invariants.md`, with an implementation-status table gated by `test/invariants-register-status.test.ts`.
