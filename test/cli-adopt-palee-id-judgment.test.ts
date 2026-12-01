import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { PALEE_ARGV, CLI_SPAWN_TIMEOUT_MS } from './palee-cli';
import { parseFrontmatter } from '../src/storage/frontmatter';
import { FileCache, loadTopics, type LoadedTopic } from '../src/storage';

describe('CLI adopt: one judgment for a present-but-unusable palee_id (P3-13, B7)', () => {
  let tempDir: string;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-id-judgment-'));
  });

  after(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  /**
   * Runs the real CLI through the shared launch prefix (`PALEE_ARGV`: the
   * prebuilt dist entry normally, the TypeScript sources behind tsx under
   * coverage) with `PALEE_CONFIG_DIR` pointed at {@link configDir}; captures
   * exit status, stdout and stderr instead of throwing on a non-zero exit.
   *
   * The argv array is spawned directly, never through a shell: the vault and
   * config paths are temp dirs this suite just created, and a shell would
   * expand a `$` or `%` in one (or split it on a space) before the CLI saw it.
   */
  function runCLI(args: string[], configDir: string): { status: number; stdout: string; stderr: string } {
    const result = spawnSync(process.execPath, [...PALEE_ARGV, ...args], {
      cwd: path.resolve(__dirname, '..'),
      env: { ...process.env, PALEE_CONFIG_DIR: configDir },
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: CLI_SPAWN_TIMEOUT_MS,
    });
    return { status: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  }

  /** Creates a fresh vault with the given relPath -> content files and points config at it. */
  function freshVault(files: Record<string, string>): { vaultDir: string; configDir: string } {
    const vaultDir = fs.mkdtempSync(path.join(tempDir, 'vault-'));
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(vaultDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
    const configDir = fs.mkdtempSync(path.join(tempDir, 'cfg-'));
    const setResult = runCLI(['config', 'set-vault', vaultDir], configDir);
    assert.strictEqual(setResult.status, 0, `set-vault failed: ${setResult.stderr}`);
    return { vaultDir, configDir };
  }

  /** A note carrying the truthy non-string id the whole issue is about. */
  const NUMERIC_NOTE = ['---', 'palee_id: 12345', 'palee_schema: 1', 'title: Numeric', '---', '', '# Numeric', ''].join('\n');

  /**
   * The repair path every reporter of this condition must print (P3-13): the
   * same sentence, so no surface can send the learner to a different fix.
   */
  const REPAIR =
    /Repair: delete `palee_id` and re-run `palee adopt` to adopt the note and write its initial state; or keep a non-empty id — PALEE then treats the note as already adopted, so `adopt` refuses it\./;

  /**
   * The reversal's repair path. `adopt --undo` names the command that met the
   * condition, because adoption's advice is a dead end there: correcting the id
   * makes `adopt` refuse the note as already adopted, and deleting the key
   * leaves `--undo` no note to select.
   */
  const UNDO_REPAIR =
    /Repair: make `palee_id` a non-empty string, then re-run `palee adopt --undo` with the same target\./;

  test('single-file adoption refuses a numeric palee_id with the shared repair path, never "already adopted"', () => {
    const { vaultDir, configDir } = freshVault({ 'numeric.md': NUMERIC_NOTE });
    const before = fs.readFileSync(path.join(vaultDir, 'numeric.md'), 'utf8');

    const result = runCLI(['adopt', 'numeric.md'], configDir);
    assert.strictEqual(result.status, 2, `expected exit 2, got ${result.status}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /has a palee_id that is not a usable string \(12345\)/);
    assert.match(result.stderr, REPAIR, 'the one repair path is named');
    assert.doesNotMatch(
      result.stderr,
      /already adopted as topic/,
      'a numeric id is not an adopted topic — the old verdict contradicted the loader'
    );
    assert.strictEqual(
      fs.readFileSync(path.join(vaultDir, 'numeric.md'), 'utf8'),
      before,
      'a present-but-unusable id is never rewritten'
    );
  });

  test('the single-file refusal sanitizes the path it echoes back', () => {
    // U+202E is legal in a filename and in argv on every platform this suite
    // runs on, and it reaches stderr only through this message — the refusal is
    // the one adopt path that names the note without writing it. Every
    // neighbouring refusal passes its path through `sanitizePathForDisplay`.
    const BIDI = '\u202e';
    const { vaultDir, configDir } = freshVault({ [`unsafe${BIDI}note.md`]: NUMERIC_NOTE });

    const result = runCLI(['adopt', `unsafe${BIDI}note.md`], configDir);
    assert.strictEqual(result.status, 2, `expected exit 2, got ${result.status}: ${result.stdout}${result.stderr}`);
    assert.ok(!result.stderr.includes(BIDI), `the refusal must not emit U+202E: ${JSON.stringify(result.stderr)}`);
    assert.match(result.stderr, /unsafenote\.md has a palee_id that is not a usable string \(12345\)/);
    assert.strictEqual(
      fs.readFileSync(path.join(vaultDir, `unsafe${BIDI}note.md`), 'utf8'),
      NUMERIC_NOTE,
      'nothing was adopted'
    );
  });

  test('the refusal sanitizes a bidi override carried inside the id value', () => {
    // A composite `palee_id` reaches this message through `formatDiagnosticValue`,
    // whose JSON rendering preserves U+202E (it escapes C0 only), and the value
    // comes from the note, not from this run. YAML decodes the escape inside the
    // double-quoted scalar, so the fixture holds a real override without putting
    // one in this source.
    const BIDI = '\u202e';
    const noteWithBidi = [
      '---',
      'palee_id: {x: "\\u202eabc"}',
      'palee_schema: 1',
      'title: Bidi',
      '---',
      '',
      '# Bidi',
      '',
    ].join('\n');
    const { vaultDir, configDir } = freshVault({ 'bidi.md': noteWithBidi });
    const before = fs.readFileSync(path.join(vaultDir, 'bidi.md'), 'utf8');

    const result = runCLI(['adopt', 'bidi.md'], configDir);
    assert.strictEqual(result.status, 2, `expected exit 2, got ${result.status}: ${result.stdout}${result.stderr}`);
    assert.ok(!result.stderr.includes(BIDI), `the refusal must not emit U+202E: ${JSON.stringify(result.stderr)}`);
    assert.match(
      result.stderr,
      /has a palee_id that is not a usable string \(\{"x":"abc"\}\)/,
      'the value stays readable once the override is removed'
    );
    assert.strictEqual(fs.readFileSync(path.join(vaultDir, 'bidi.md'), 'utf8'), before, 'nothing was adopted');
  });

  test('the already-adopted refusal sanitizes the vault-supplied id it echoes', () => {
    // `isValidPaleeId` only demands a non-empty string, so an id carrying a
    // bidi override passes it and would otherwise reach the terminal raw — the
    // same P2-06 vector the invalid-id branch above sanitizes.
    const BIDI = '\u202e';
    const adoptedWithBidi = [
      '---',
      'palee_id: "T-\\u202eabc"',
      'palee_schema: 1',
      'title: Adopted',
      '---',
      '',
      '# Adopted',
      '',
    ].join('\n');
    const { configDir } = freshVault({ 'adopted.md': adoptedWithBidi });

    const result = runCLI(['adopt', 'adopted.md'], configDir);
    assert.strictEqual(result.status, 2, `expected exit 2, got ${result.status}: ${result.stdout}${result.stderr}`);
    assert.ok(!result.stderr.includes(BIDI), `the refusal must not emit U+202E: ${JSON.stringify(result.stderr)}`);
    assert.match(result.stderr, /already adopted as topic T-abc/, 'the id stays identifiable once sanitized');
  });

  test('single-file adoption still refuses a genuinely adopted note as already adopted', () => {
    const { configDir } = freshVault({
      'real.md': ['---', 'palee_id: T-real-id', 'palee_schema: 1', 'title: Real', '---', '', '# Real', ''].join('\n'),
    });

    const result = runCLI(['adopt', 'real.md'], configDir);
    assert.strictEqual(result.status, 2, `expected exit 2, got ${result.status}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /already adopted as topic T-real-id/);
    assert.doesNotMatch(result.stderr, /not a usable string/);
  });

  test('a plain batch skips a numeric palee_id with the counted B7 reason, not under "Already Adopted"', () => {
    const { vaultDir, configDir } = freshVault({
      'MOD/01-numeric.md': NUMERIC_NOTE,
      'MOD/02-fresh.md': '# Fresh\n',
    });
    const before = fs.readFileSync(path.join(vaultDir, 'MOD/01-numeric.md'), 'utf8');

    const result = runCLI(['adopt', 'MOD', '--verbose', '-y'], configDir);
    assert.strictEqual(result.status, 0, `${result.stdout}${result.stderr}`);
    // The counted skip with its repair path — previously `--auto-chain`-only,
    // so a plain batch filed the note under "Already Adopted" instead.
    assert.match(result.stdout, /Invalid palee_id: 1 notes \(not adopted, not chained\)/);
    assert.match(result.stdout, REPAIR, 'the one repair path is named');
    assert.match(result.stdout, /palee_id is not a usable string \(B7\):[\s\S]*MOD\/01-numeric\.md/);
    assert.match(result.stdout, /Already Adopted:\s+0 notes/, 'an unusable id is not an adopted topic');
    assert.match(result.stdout, /Ready to Adopt:\s+1 notes/, 'the rest of the batch is untouched by the skip');
    // The skipped note keeps its frontmatter exactly as found.
    assert.strictEqual(fs.readFileSync(path.join(vaultDir, 'MOD/01-numeric.md'), 'utf8'), before);
    // ...and the fresh sibling still adopts.
    const fresh = parseFrontmatter(fs.readFileSync(path.join(vaultDir, 'MOD/02-fresh.md'), 'utf8'));
    assert.ok(typeof fresh.frontmatter?.palee_id === 'string' && fresh.frontmatter.palee_id.startsWith('T-'));
  });

  /**
   * Present-but-unusable ids that are falsy in JavaScript. The old truthy gate
   * fell through to a fresh adoption and overwrote them, while `--undo` already
   * judged them unusable. `0` is a number, `""` an empty string: neither is an id.
   */
  const FALSY_UNUSABLE_IDS = [
    { yaml: '0', rendered: '0' },
    { yaml: '""', rendered: '""' },
  ] as const;

  /** A note carrying the given raw `palee_id` value. */
  function noteWithPaleeId(raw: string): string {
    return ['---', `palee_id: ${raw}`, 'palee_schema: 1', 'title: Present', '---', '', '# Present', ''].join('\n');
  }

  for (const { yaml, rendered } of FALSY_UNUSABLE_IDS) {
    test(`single-file adoption and --undo agree that palee_id: ${rendered} is unusable and leave it alone`, () => {
      const { vaultDir, configDir } = freshVault({ 'falsy.md': noteWithPaleeId(yaml) });
      const before = fs.readFileSync(path.join(vaultDir, 'falsy.md'), 'utf8');

      const adopt = runCLI(['adopt', 'falsy.md'], configDir);
      assert.strictEqual(adopt.status, 2, `expected exit 2, got ${adopt.status}: ${adopt.stdout}${adopt.stderr}`);
      assert.ok(
        adopt.stderr.includes(`has a palee_id that is not a usable string (${rendered})`),
        `single-file adoption names the value it refused: ${adopt.stderr}`
      );
      assert.match(adopt.stderr, REPAIR);
      assert.doesNotMatch(adopt.stderr, /already adopted as topic/);
      assert.strictEqual(fs.readFileSync(path.join(vaultDir, 'falsy.md'), 'utf8'), before, 'adoption never rewrites it');

      // The inverse operation already judged this shape unusable; the fix is
      // that adoption now reaches the same verdict instead of minting over it.
      const undo = runCLI(['adopt', '--all', '--undo', '--verbose', '--yes'], configDir);
      assert.strictEqual(undo.status, 0, `${undo.stdout}${undo.stderr}`);
      assert.match(undo.stdout, /Unusable palee_id:\s+1 notes/);
      assert.match(undo.stdout, UNDO_REPAIR);
      assert.strictEqual(fs.readFileSync(path.join(vaultDir, 'falsy.md'), 'utf8'), before, '--undo leaves it alone too');
    });

    test(`a plain batch leaves palee_id: ${rendered} untouched and counts the skip`, () => {
      const { vaultDir, configDir } = freshVault({
        'MOD/01-falsy.md': noteWithPaleeId(yaml),
        'MOD/02-fresh.md': '# Fresh\n',
      });
      const before = fs.readFileSync(path.join(vaultDir, 'MOD/01-falsy.md'), 'utf8');

      const result = runCLI(['adopt', 'MOD', '--verbose', '-y'], configDir);
      assert.strictEqual(result.status, 0, `${result.stdout}${result.stderr}`);
      assert.match(result.stdout, /Invalid palee_id: 1 notes \(not adopted, not chained\)/);
      assert.match(result.stdout, REPAIR);
      assert.match(result.stdout, /palee_id is not a usable string \(B7\):[\s\S]*MOD\/01-falsy\.md/);
      assert.match(result.stdout, /Already Adopted:\s+0 notes/, 'a present-but-unusable id is not an adopted topic');
      assert.match(result.stdout, /Ready to Adopt:\s+1 notes/, 'the rest of the batch is untouched by the skip');
      assert.strictEqual(fs.readFileSync(path.join(vaultDir, 'MOD/01-falsy.md'), 'utf8'), before);
      const fresh = parseFrontmatter(fs.readFileSync(path.join(vaultDir, 'MOD/02-fresh.md'), 'utf8'));
      assert.ok(typeof fresh.frontmatter?.palee_id === 'string' && fresh.frontmatter.palee_id.startsWith('T-'));
    });
  }

  test('single-file adoption refuses a cyclic palee_id without a serialization failure', () => {
    // `yaml` preserves an alias cycle, so `palee_id: &a {x: *a}` parses to an
    // object holding itself. Plain JSON.stringify threw before the refusal could
    // print, turning the promised exit 2 into the fatal handler's exit 5.
    const CYCLE_NOTE = ['---', 'palee_id: &a {x: *a}', 'palee_schema: 1', 'title: Cycle', '---', '', '# Cycle', ''].join('\n');
    const parsedId = parseFrontmatter(CYCLE_NOTE).frontmatter?.palee_id as { x?: unknown } | undefined;
    assert.ok(parsedId !== undefined && parsedId.x === parsedId, 'the fixture is a real yaml alias cycle');

    const { vaultDir, configDir } = freshVault({ 'cycle.md': CYCLE_NOTE });
    const before = fs.readFileSync(path.join(vaultDir, 'cycle.md'), 'utf8');

    const result = runCLI(['adopt', 'cycle.md'], configDir);
    assert.strictEqual(result.status, 2, `expected exit 2, got ${result.status}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /has a palee_id that is not a usable string \(\[circular\]\)/);
    assert.match(result.stderr, REPAIR, 'the one repair path is named');
    assert.doesNotMatch(result.stderr, /already adopted as topic/);
    assert.strictEqual(fs.readFileSync(path.join(vaultDir, 'cycle.md'), 'utf8'), before, 'the id is never rewritten');
  });

  test('under --auto-chain the same judgment holds and the dependent is never chained to the unusable id', () => {
    const { vaultDir, configDir } = freshVault({
      'MOD/01-numeric.md': NUMERIC_NOTE,
      'MOD/02-fresh.md': '# Fresh\n',
    });

    const result = runCLI(['adopt', 'MOD', '--auto-chain', '--verbose', '-y'], configDir);
    assert.strictEqual(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /Invalid palee_id: 1 notes \(not adopted, not chained\)/);
    assert.match(result.stdout, REPAIR);
    const fresh = parseFrontmatter(fs.readFileSync(path.join(vaultDir, 'MOD/02-fresh.md'), 'utf8'));
    assert.deepStrictEqual(fresh.frontmatter?.depends_on, [], 'nothing may gate on an id the loader cannot resolve');
    assert.strictEqual(
      parseFrontmatter(fs.readFileSync(path.join(vaultDir, 'MOD/01-numeric.md'), 'utf8')).frontmatter?.palee_id,
      12345,
      'the numeric id survives untouched'
    );
  });

  test('batch --undo names the reversal\'s repair path for an unusable id and leaves the note alone', () => {
    const { vaultDir, configDir } = freshVault({ 'numeric.md': NUMERIC_NOTE });
    const before = fs.readFileSync(path.join(vaultDir, 'numeric.md'), 'utf8');

    const result = runCLI(['adopt', '--all', '--undo', '--verbose', '--yes'], configDir);
    assert.strictEqual(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.match(result.stdout, /Unusable palee_id:\s+1 notes/);
    assert.match(result.stdout, UNDO_REPAIR, 'reversal names its own repair path, not adoption\'s');
    assert.strictEqual(fs.readFileSync(path.join(vaultDir, 'numeric.md'), 'utf8'), before);
  });

  test('loadTopics judges by the same predicate: a numeric id is not a topic, a usable id is', () => {
    const { vaultDir } = freshVault({
      'numeric.md': NUMERIC_NOTE,
      'real.md': ['---', 'palee_id: T-real-id', 'palee_schema: 1', 'title: Real', '---', '', '# Real', ''].join('\n'),
    });

    // Isolated cache so the suite never writes the shared loader state.
    const topics = loadTopics(vaultDir, { cache: new FileCache<LoadedTopic>() });
    const ids = topics.map((t) => t.palee_id).sort();
    assert.deepStrictEqual(ids, ['T-real-id'], 'only ids the shared predicate accepts load');
  });
});
