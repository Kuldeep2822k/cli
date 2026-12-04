/**
 * Lazily-loaded `yaml` runtime.
 *
 * @remarks
 * `yaml` is the largest module this package loads — the audit measured +117 ms
 * over bare Node, 2.6x the whole startup floor — and the storage barrel used to
 * pull it in at module scope, so every command paid for it before reading a
 * single note. `session list` and the config commands parse no note at all yet
 * cost the same import (WS6-004).
 *
 * The parser is reachable only through `parseFrontmatter`,
 * `updateFrontmatter` and the roadmap parser, all of them synchronous. This
 * module requires it on first use and caches the namespace for the rest of the
 * process, so a command that never parses YAML never loads the parser and one
 * that does pays exactly one load.
 *
 * `require` rather than a dynamic `import()`: both callers are synchronous, and
 * this package is CommonJS (`type: commonjs`), so the require cache is exactly
 * the process-level cache a promoted dynamic import would otherwise have to
 * re-implement by hand.
 */

/** The `yaml` module namespace, as `require('yaml')` returns it. */
type YamlRuntime = typeof import('yaml');

/** Process-level cache; `null` until the first parse. */
let runtime: YamlRuntime | null = null;

/**
 * Returns the `yaml` runtime, loading it on first use.
 *
 * @returns The `yaml` module namespace (`parse`, `parseDocument`, `Document`, …)
 *
 * @remarks
 * Idempotent and synchronous: every caller gets the same namespace object, so
 * the module is evaluated once per process. A load failure is not caught — a
 * package without its declared dependency cannot parse frontmatter, and the
 * throw is the honest outcome.
 */
function yamlRuntime(): YamlRuntime {
  if (runtime === null) {
    runtime = require('yaml') as YamlRuntime;
  }
  return runtime;
}

export { yamlRuntime };
