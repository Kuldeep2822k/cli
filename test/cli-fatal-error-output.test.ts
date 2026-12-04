import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { PALEE_ARGV } from './palee-cli';

/**
 * #320 + #338 — the entry point's fatal path, exercised as a real redirected
 * process.
 *
 * Reachability is the interesting part: every command handler owns a try/catch,
 * so a *data*-driven failure (an unreadable config, a bad note) never reaches
 * `bin/palee.ts`. The only code that can throw past those catches is the
 * dispatcher itself, so the probe below registers a commander lifecycle hook —
 * real commander, running inside the promise chain that
 * `program.parseAsync(...).catch(...)` awaits — and throws from it. Nothing in
 * the probe knows about the fix; the same injection reproduces identically on
 * an unfixed tree, where it demonstrates the defects instead of the contract.
 *
 * Contracts pinned here:
 * - the fatal path ends by setting `process.exitCode` and returning, never
 *   `process.exit()`, so writes still queued to a redirected stream are flushed
 *   before the process ends and a piped caller receives complete JSON (#320);
 * - the fatal payload leaves on `stderr`, where every other machine-readable
 *   failure goes, so a stdout-only parser cannot mistake a crash for a
 *   success document (WS4-007);
 * - a human gets the message, not the stack; the stack is opt-in through
 *   `PALEE_DEBUG` (#338);
 * - JSON mode is the command's parsed `--json` option, not a positional sniff
 *   of `process.argv`, which misfires when `--json` is merely a value (#338);
 *   the argv sniff survives only as the fallback for a failure before any
 *   action ran.
 * - a floating rejection or a synchronous throw that bypasses the dispatcher
 *   is caught by the process-level backstops, reported through the same
 *   JSON/human/stack policy, and exits 5 rather than Node's default 1 (#480).
 */

const ROOT = path.resolve(__dirname, '..');
const MARKER = 'palee-fatal-probe';

/** Frames in a V8 stack trace; their presence means the raw error was dumped. */
const STACK_FRAME = /^\s+at\s+\S/mu;

function payloadLine(stream: string): string | undefined {
  return stream.split('\n').find((line) => line.startsWith('{"status":"error"'));
}

describe('Entry-point fatal output contract (#320, #338)', () => {
  let tmpDir: string;
  let configDir: string;
  let probePath: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-fatal-probe-'));
    configDir = path.join(tmpDir, 'config');
    const vault = path.join(configDir, 'vault');
    fs.mkdirSync(vault, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'config.json'),
      JSON.stringify({ vaultPath: vault }),
      'utf8'
    );

    // Registered against the very commander instance `bin/palee.ts` uses, so the
    // hook joins the CLI's own dispatch chain rather than a parallel fake CLI.
    probePath = path.join(tmpDir, 'fatal-probe.cjs');
    fs.writeFileSync(
      probePath,
      [
        "const path = require('path');",
        "const { createRequire } = require('module');",
        "const req = createRequire(path.join(process.env.PALEE_PROBE_ROOT, 'package.json'));",
        "const { program } = req('commander');",
        "const stage = process.env.PALEE_FATAL_PROBE_STAGE || 'postAction';",
        "const repeat = Number(process.env.PALEE_FATAL_PROBE_REPEAT || 0);",
        "const mode = process.env.PALEE_FATAL_PROBE_MODE || 'throw';",
        'program.hook(stage, () => {',
        "  const message = '" + MARKER + " ' + 'x'.repeat(repeat);",
        "  if (mode === 'rejection') {",
        '    void Promise.reject(new Error(message));',
        '    return;',
        '  }',
        "  if (mode === 'uncaught') {",
        '    setImmediate(() => { throw new Error(message); });',
        '    return;',
        '  }',
        '  throw new Error(message);',
        '});',
      ].join('\n'),
      'utf8'
    );
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  interface Run {
    status: number | null;
    stdout: string;
    stderr: string;
  }

  function runFatal(
    args: string[],
    opts: {
      repeat?: number;
      stage?: string;
      mode?: 'throw' | 'rejection' | 'uncaught';
      debug?: string;
      paleeJson?: string;
    } = {}
  ): Run {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PALEE_CONFIG_DIR: configDir,
      PALEE_PROBE_ROOT: ROOT,
      PALEE_FATAL_PROBE_REPEAT: String(opts.repeat ?? 0),
    };
    delete env.PALEE_DEBUG;
    delete env.PALEE_JSON;
    if (opts.stage !== undefined) env.PALEE_FATAL_PROBE_STAGE = opts.stage;
    if (opts.mode !== undefined) env.PALEE_FATAL_PROBE_MODE = opts.mode;
    if (opts.debug !== undefined) env.PALEE_DEBUG = opts.debug;
    if (opts.paleeJson !== undefined) env.PALEE_JSON = opts.paleeJson;

    const result = spawnSync(
      process.execPath,
      ['--require', probePath, ...PALEE_ARGV, ...args],
      { cwd: ROOT, env, encoding: 'utf8', stdio: 'pipe', maxBuffer: 128 * 1024 * 1024 }
    );
    assert.ok(!result.error, `the CLI must spawn, got ${result.error?.message}`);
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  }

  test('a redirected --json caller receives the complete fatal payload (#320)', () => {
    // Big enough to overrun any OS pipe buffer, so a payload written and then
    // abandoned by `process.exit()` shows up as a short, unparseable tail. On
    // platforms where a piped stdout write blocks until drained (Windows) this
    // passes before the fix as well; the source-level test below is the part
    // that is red everywhere.
    const run = runFatal(['dashboard', '--json'], { repeat: 2_000_000 });
    assert.strictEqual(run.status, 5);

    const line = payloadLine(run.stderr);
    assert.ok(line, `the JSON payload must reach stderr, got ${run.stderr.length} bytes`);
    assert.ok(
      run.stderr.endsWith('}\n'),
      `stderr must end with the closed payload, got ...${JSON.stringify(run.stderr.slice(-40))}`
    );
    assert.strictEqual(payloadLine(run.stdout), undefined, 'the fatal payload must not appear on stdout');
    assert.ok(
      !run.stdout.includes('"status":"error"'),
      'a stdout-only parser must never receive a fatal error document',
    );

    const parsed = JSON.parse(line) as { status: string; code: number; error: string };
    assert.strictEqual(parsed.status, 'error');
    assert.strictEqual(parsed.code, 5);
    assert.strictEqual(
      parsed.error.length,
      `${MARKER} `.length + 2_000_000,
      'no byte of the message may be lost to an unflushed write'
    );
  });

  test('the fatal path sets the exit code and returns; it never calls process.exit (#320, #480)', () => {
    const dispatcher = fs.readFileSync(path.join(ROOT, 'bin', 'palee.ts'), 'utf8');
    const reporterStart = dispatcher.indexOf('function reportFatal(');
    assert.ok(reporterStart >= 0, 'one reporter owns the fatal output and exit code');
    const fatalBranch = dispatcher.slice(reporterStart);
    assert.ok(
      !/process\.exit\s*\(/u.test(fatalBranch),
      '#320: process.exit discards queued stdout writes; the fatal path must set process.exitCode'
    );
    assert.match(
      fatalBranch,
      /process\.exitCode\s*=\s*ExitCode\.Unexpected/u,
      'the documented exit code 5 is still the fatal outcome'
    );

    const parseStart = dispatcher.indexOf('.parseAsync(process.argv)');
    assert.ok(parseStart >= 0, 'the entry point parses through parseAsync so rejections reach the catch');
    assert.match(
      dispatcher.slice(parseStart),
      /reportFatal\(err\)/u,
      'the async catch must delegate to the shared reporter'
    );
    assert.match(
      dispatcher,
      /process\.on\('unhandledRejection'[\s\S]*?reportFatal\(reason\)/u,
      'the unhandled-rejection backstop must delegate to the shared reporter'
    );
    assert.match(
      dispatcher,
      /process\.on\('uncaughtException'[\s\S]*?reportFatal\(error\)/u,
      'the uncaught-exception backstop must delegate to the shared reporter'
    );
  });

  test('a human sees the message, not the stack (#338)', () => {
    const run = runFatal(['dashboard']);
    assert.strictEqual(run.status, 5);
    assert.match(run.stderr, new RegExp(MARKER, 'u'), 'the message is still reported');
    assert.ok(
      !STACK_FRAME.test(run.stderr),
      `the raw stack must stay off the user's screen, got: ${JSON.stringify(run.stderr)}`
    );
    assert.strictEqual(payloadLine(run.stdout), undefined, 'plain mode writes no JSON payload');
  });

  test('PALEE_DEBUG=1 opts into the stack (#338)', () => {
    const run = runFatal(['dashboard'], { debug: '1' });
    assert.strictEqual(run.status, 5);
    assert.match(run.stderr, new RegExp(MARKER, 'u'));
    assert.ok(
      STACK_FRAME.test(run.stderr),
      'the opt-in must surface the trace that is hidden by default'
    );
  });

  test('PALEE_DEBUG=0 and the empty string keep the stack hidden', () => {
    for (const debug of ['0', '']) {
      const run = runFatal(['dashboard'], { debug });
      assert.strictEqual(run.status, 5);
      assert.ok(
        !STACK_FRAME.test(run.stderr),
        `PALEE_DEBUG=${JSON.stringify(debug)} is not an opt-in, got: ${JSON.stringify(run.stderr)}`
      );
    }
  });

  test('process-level rejections and exceptions use the fatal contract (#480)', () => {
    for (const mode of ['rejection', 'uncaught'] as const) {
      const json = runFatal(['dashboard', '--json'], { mode, repeat: 32 });
      assert.strictEqual(json.status, 5, `${mode}: the unexpected-exception code must win`);
      const line = payloadLine(json.stderr);
      assert.ok(line, `${mode}: JSON mode must still receive the fatal payload`);
      const parsed = JSON.parse(line) as { status: string; code: number; error: string };
      assert.strictEqual(parsed.status, 'error');
      assert.strictEqual(parsed.code, 5);
      assert.ok(parsed.error.startsWith(`${MARKER} `), `${mode}: the message must be preserved`);
      assert.ok(!STACK_FRAME.test(json.stderr), `${mode}: the stack stays off stderr`);

      const human = runFatal(['dashboard'], { mode, repeat: 32 });
      assert.strictEqual(human.status, 5, `${mode}: human mode uses the same exit code`);
      assert.match(human.stderr, new RegExp(MARKER, 'u'), `${mode}: the message is still reported`);
      assert.strictEqual(payloadLine(human.stdout), undefined, `${mode}: plain mode writes no JSON`);
      assert.ok(!STACK_FRAME.test(human.stderr), `${mode}: the stack stays off stderr`);
    }
  });

  test('JSON mode is the parsed option, not a --json value in argv (#338)', () => {
    // `palee config -- --json` passes the literal token `--json` as the command
    // argument, so argv contains it while the parsed `json` option is unset. The
    // old `process.argv.includes('--json')` sniff answered JSON to a caller that
    // asked for text.
    const run = runFatal(['config', '--', '--json']);
    assert.strictEqual(run.status, 5);
    assert.strictEqual(
      payloadLine(run.stderr),
      undefined,
      `a positional --json value must not switch the fatal path to JSON, got: ${JSON.stringify(run.stderr.slice(-200))}`
    );
    assert.match(run.stderr, new RegExp(MARKER, 'u'), 'it stays a plain-text message on stderr');
    assert.ok(!STACK_FRAME.test(run.stderr));
  });

  test('the argv sniff remains the fallback when no action ran (#338)', () => {
    // A preAction throw happens before the capture hook records any parsed
    // options, so the catch has nothing parsed to consult and must still answer
    // a `--json` caller in JSON.
    const json = runFatal(['dashboard', '--json'], { stage: 'preAction', repeat: 32 });
    assert.strictEqual(json.status, 5);
    const line = payloadLine(json.stderr);
    assert.ok(line, 'with no parsed options the argv sniff still emits JSON');
    assert.strictEqual((JSON.parse(line) as { code: number }).code, 5);

    const text = runFatal(['dashboard'], { stage: 'preAction', repeat: 32 });
    assert.strictEqual(text.status, 5);
    assert.strictEqual(payloadLine(text.stdout), undefined);
    assert.match(text.stderr, new RegExp(MARKER, 'u'));
  });

  test('PALEE_JSON selects JSON on the fatal path without --json (#357)', () => {
    // The command's parsed --json option is unset, so the old fatal handler
    // (Boolean(parsedActionOptions.json)) answered plain text. Routing it
    // through isJsonOutput means PALEE_JSON=1 selects the JSON payload on the
    // escaped-exception path too, matching every command's success path.
    const run = runFatal(['dashboard'], { paleeJson: '1', repeat: 32 });
    assert.strictEqual(run.status, 5);
    const line = payloadLine(run.stderr);
    assert.ok(line, 'PALEE_JSON=1 must emit the JSON fatal payload on stderr');
    assert.strictEqual((JSON.parse(line) as { code: number }).code, 5);

    const off = runFatal(['dashboard'], { paleeJson: 'no', repeat: 32 });
    assert.strictEqual(payloadLine(off.stderr), undefined, "PALEE_JSON='no' is not an opt-in");
    assert.match(off.stderr, new RegExp(MARKER, 'u'));
  });

  test('PALEE_JSON leaves a command that declares no --json human on the fatal path too (#357)', () => {
    // `review` never emits a document, so a JSON fatal payload under a global
    // PALEE_JSON would be its only machine-readable line. The preAction hook
    // records whether the command declares the option, and this path answers
    // plain text for the commands that do not.
    const run = runFatal(['review', 'T-json-only-topic', '4'], { paleeJson: '1', repeat: 32 });
    assert.strictEqual(run.status, 5);
    assert.strictEqual(
      payloadLine(run.stderr),
      undefined,
      'a command with no JSON mode must not answer a JSON payload'
    );
    assert.match(run.stderr, new RegExp(MARKER, 'u'));
  });
});
