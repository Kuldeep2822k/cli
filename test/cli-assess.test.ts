import { describe, test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { PALEE_ARGV, CLI_SPAWN_TIMEOUT_MS } from './palee-cli';
import { assessCommand } from '../src/cli/assess';
import { planCommand } from '../src/cli/plan';
import { parseFrontmatter } from '../src/storage';

/**
 * Isolated temp vault + PALEE config, mirroring `cli-mastery-fallback.test.ts`:
 * `loadConfig()` honors `PALEE_CONFIG_DIR`, so the handlers under test resolve
 * the vault without touching the developer's real configuration.
 */
async function runInTempVault(
  files: Record<string, string>,
  fn: (vaultPath: string) => Promise<void>
): Promise<void> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-assess-'));
  const vaultPath = path.join(tempDir, 'vault');
  fs.mkdirSync(vaultPath, { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(vaultPath, name), body);
  }
  fs.writeFileSync(path.join(tempDir, 'config.json'), JSON.stringify({ vaultPath }, null, 2));

  const origConfigDir = process.env.PALEE_CONFIG_DIR;
  const origExitCode = process.exitCode;
  process.env.PALEE_CONFIG_DIR = tempDir;
  try {
    await fn(vaultPath);
  } finally {
    if (origConfigDir !== undefined) process.env.PALEE_CONFIG_DIR = origConfigDir;
    else delete process.env.PALEE_CONFIG_DIR;
    process.exitCode = origExitCode;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/** A note with the four pillars and an optional prerequisite list. */
function note(title: string, deps: string[] = [], mastery = 0, pillars = '0'): string {
  return [
    '---',
    'palee_schema: 1',
    `palee_id: T-${title.toLowerCase().replace(/\s+/g, '-')}`,
    `title: ${title}`,
    `depends_on: [${deps.join(', ')}]`,
    `topic_mastery: ${mastery}`,
    `conceptual: ${pillars}`,
    `practical: ${pillars}`,
    `debug: ${pillars}`,
    `feynman: ${pillars}`,
    '---',
    '',
    `# ${title}`,
    '',
  ].join('\n');
}

function readFrontmatter(vaultPath: string, filename: string): Record<string, unknown> {
  const { frontmatter } = parseFrontmatter(fs.readFileSync(path.join(vaultPath, filename), 'utf8'));
  return frontmatter || {};
}

/**
 * Runs `palee plan --json` in-process and returns the ids it reports as ready.
 * The ready list is the whole point of the command under test — a mastery score
 * that never moved the list would not have made anything reachable.
 */
async function readyIds(): Promise<string[]> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]): void => {
    lines.push(args.map(String).join(' '));
  };
  try {
    await planCommand({ json: true });
  } finally {
    console.log = original;
  }
  const payload = JSON.parse(lines.join('\n'));
  return (payload.ready_to_learn as { id: string }[]).map((t) => t.id);
}

/** Captures stdout and stderr while `fn` runs. */
async function captureOutput(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const log = console.log;
  const err = console.error;
  console.log = (...a: unknown[]): void => {
    chunks.push(a.map(String).join(' '));
  };
  console.error = (...a: unknown[]): void => {
    chunks.push(a.map(String).join(' '));
  };
  try {
    await fn();
  } finally {
    console.log = log;
    console.error = err;
  }
  return chunks.join('\n');
}

describe('CLI assess — making topic_mastery reachable', () => {
  test('assessing a prerequisite moves its dependent from hidden to ready', async () => {
    // The defect: nothing in v0.5.x ever raises `topic_mastery`, so a single
    // prerequisite below 0.70 hides its dependents permanently — `palee plan`
    // shows one topic and stays there forever.
    await runInTempVault(
      {
        'prereq.md': note('Prerequisites'),
        'gated.md': note('Gated Lesson', ['T-prerequisites']),
      },
      async (vaultPath) => {
        assert.deepStrictEqual(await readyIds(), ['T-prerequisites']);

        const output = await captureOutput(() =>
          assessCommand('Prerequisites', {
            conceptual: '0.8',
            practical: '0.7',
            debug: '0.9',
            feynman: '0.85',
          })
        );
        assert.strictEqual(process.exitCode ?? 0, 0, output);
        assert.match(output, /mastery\s+0 → 0\.82/);
        assert.match(output, /Mastered \(≥ 0\.70\)/);
        assert.match(output, /1 topic\(s\) newly offered by palee plan: T-gated-lesson/);

        assert.deepStrictEqual(
          await readyIds(),
          ['T-gated-lesson'],
          'the unlock must change which note is offered, not merely the counts'
        );
        assert.strictEqual(readFrontmatter(vaultPath, 'prereq.md').topic_mastery, 0.82);
      }
    );
  });

  test('exactly 0.70 satisfies the gate, which is a >= comparison', async () => {
    // (0.5 + 0.5 + 0.5 + 2*1) / 5 = 0.70 — the boundary the prerequisite rule
    // uses. An off-by-one to `>` would keep this note's dependent locked.
    await runInTempVault(
      {
        'prereq.md': note('Prerequisites'),
        'gated.md': note('Gated Lesson', ['T-prerequisites']),
      },
      async (vaultPath) => {
        const output = await captureOutput(() =>
          assessCommand('Prerequisites', {
            conceptual: '0.5',
            practical: '0.5',
            debug: '0.5',
            feynman: '1',
          })
        );
        assert.match(output, /Mastered \(≥ 0\.70\)/);
        assert.strictEqual(readFrontmatter(vaultPath, 'prereq.md').topic_mastery, 0.7);
        assert.deepStrictEqual(
          await readyIds(),
          ['T-gated-lesson'],
          'a prerequisite at exactly the threshold must unlock its dependent'
        );
      }
    );
  });

  test('an all-zero assessment takes a mastered note back below the gate', async () => {
    // `resolveTopicMastery({ precedence: 'pillars-first' })` treats "every
    // pillar is 0" as "no assessment data" and keeps the existing value. That is
    // right for `review`, which is not trying to record a score, and wrong here:
    // an assessment is exactly the act of stating the pillars.
    await runInTempVault(
      {
        'strong.md': note('Strong Topic', [], 0.9, '0.9'),
        'gated.md': note('Gated Lesson', ['T-strong-topic']),
      },
      async (vaultPath) => {
        const output = await captureOutput(() =>
          assessCommand('Strong Topic', {
            conceptual: '0',
            practical: '0',
            debug: '0',
            feynman: '0',
          })
        );
        assert.match(output, /mastery\s+0\.9 → 0/);
        assert.strictEqual(readFrontmatter(vaultPath, 'strong.md').topic_mastery, 0);
        assert.deepStrictEqual(
          await readyIds(),
          ['T-strong-topic'],
          'a demoted prerequisite must re-lock what depended on it'
        );
      }
    );
  });

  test('unmentioned pillars keep their stored values and say so', async () => {
    await runInTempVault(
      { 'mixed.md': note('Mixed Topic', [], 0, '0.4') },
      async (vaultPath) => {
        const output = await captureOutput(() =>
          assessCommand('Mixed Topic', { feynman: '1' })
        );
        assert.match(output, /conceptual\s+0\.4 \(unchanged\)/);
        assert.match(output, /feynman\s+1\s*$/m);

        const fm = readFrontmatter(vaultPath, 'mixed.md');
        assert.strictEqual(fm.conceptual, 0.4);
        assert.strictEqual(fm.practical, 0.4);
        assert.strictEqual(fm.debug, 0.4);
        assert.strictEqual(fm.feynman, 1);
        // (0.4 + 0.4 + 0.4 + 2*1) / 5 = 0.64
        assert.strictEqual(fm.topic_mastery, 0.64);
        assert.strictEqual(typeof fm.assessed_at, 'string');
        assert.match(String(fm.assessed_at), /^\d{4}-\d{2}-\d{2}T.*Z$/);
        assert.deepStrictEqual(fm.depends_on, [], 'the write must not disturb other keys');
      }
    );
  });

  test('a score outside 0-1 is rejected rather than clamped', async () => {
    // `normalizeScore` clamps, which is correct for reading disk and wrong for a
    // number the learner typed: `--conceptual 85` meaning 85% would silently
    // become a contribution of 1.0 and the mastery score would stop being
    // traceable to its inputs.
    await runInTempVault({ 'one.md': note('One Topic') }, async (vaultPath) => {
      const before = fs.readFileSync(path.join(vaultPath, 'one.md'), 'utf8');

      const outOfRange = await captureOutput(() => assessCommand('One Topic', { conceptual: '85' }));
      assert.match(outOfRange, /expects a number between 0 and 1 \(received 85\)/);
      assert.strictEqual(process.exitCode, 2);

      const negative = await captureOutput(() => assessCommand('One Topic', { debug: '-0.2' }));
      assert.match(negative, /expects a number between 0 and 1/);
      assert.strictEqual(process.exitCode, 2);

      const notANumber = await captureOutput(() => assessCommand('One Topic', { practical: 'high' }));
      assert.match(notANumber, /expects a number between 0 and 1 \(received "high"\)/);
      assert.strictEqual(process.exitCode, 2);

      assert.strictEqual(fs.readFileSync(path.join(vaultPath, 'one.md'), 'utf8'), before);
    });
  });

  test('naming no pillar is a usage error, not a timestamp-only write', async () => {
    await runInTempVault({ 'one.md': note('One Topic') }, async (vaultPath) => {
      const before = fs.readFileSync(path.join(vaultPath, 'one.md'), 'utf8');
      const output = await captureOutput(() => assessCommand('One Topic', {}));
      assert.match(output, /at least one pillar score/);
      assert.strictEqual(process.exitCode, 2);
      assert.strictEqual(fs.readFileSync(path.join(vaultPath, 'one.md'), 'utf8'), before);
    });
  });

  test('an unknown or ambiguous topic exits 2 and writes nothing', async () => {
    await runInTempVault(
      {
        'alpha.md': note('Alpha Topic'),
        'alphabeta.md': note('Alphabeta Topic'),
      },
      async (vaultPath) => {
        const missing = await captureOutput(() => assessCommand('No Such Topic', { debug: '0.5' }));
        assert.match(missing, /No topic found matching "No Such Topic"/);
        assert.strictEqual(process.exitCode, 2);

        const ambiguous = await captureOutput(() => assessCommand('Alpha', { debug: '0.5' }));
        assert.match(ambiguous, /Multiple topics match "Alpha"/);
        assert.strictEqual(process.exitCode, 2);

        for (const file of ['alpha.md', 'alphabeta.md']) {
          assert.strictEqual(readFrontmatter(vaultPath, file).topic_mastery, 0, `${file} untouched`);
        }
      }
    );
  });

  test('a corrupt stored pillar is refused, not clamped into an unlock', async () => {
    // `normalizeScore` clamps, so reading `feynman: 2` as 1.0 and recomputing
    // mastery from it would open a prerequisite gate on the strength of a number
    // the learner never entered. The note is left alone and the problem named.
    const gate = [
      '---', 'palee_schema: 1', 'palee_id: T-gate', 'title: Corrupt Gate', 'depends_on: []',
      'topic_mastery: 0', 'conceptual: 0', 'practical: 0', 'debug: 0', 'feynman: 2', '---', '', '# Gate', '',
    ].join('\n');
    await runInTempVault(
      { 'gate.md': gate, 'child.md': note('Behind Gate', ['T-gate']) },
      async (vaultPath) => {
        const before = fs.readFileSync(path.join(vaultPath, 'gate.md'), 'utf8');
        assert.deepStrictEqual(await readyIds(), ['T-gate']);

        const output = await captureOutput(() => assessCommand('Corrupt Gate', { debug: '0.5' }));
        assert.match(output, /stored feynman score .* is not a number between 0 and 1/);
        assert.strictEqual(process.exitCode ?? 0, 2);
        assert.strictEqual(fs.readFileSync(path.join(vaultPath, 'gate.md'), 'utf8'), before, 'nothing written');
        assert.deepStrictEqual(await readyIds(), ['T-gate'], 'the dependent stays gated');

        // Naming the pillar explicitly is still the way past it.
        const repaired = await captureOutput(() =>
          assessCommand('Corrupt Gate', { conceptual: '1', practical: '1', debug: '1', feynman: '1' })
        );
        assert.match(repaired, /mastery\s+0 → 1/);
        assert.deepStrictEqual(await readyIds(), ['T-behind-gate']);
      }
    );
  });

  test('a sequence in a pillar field is not read as a score', async () => {
    // `Number(String([1]))` is `1`, so a one-element YAML sequence would count as
    // a perfect mark here while `loadTopics` reads it as 0 and `palee validate`
    // rejects the field — and this command is the one that opens gates.
    const gate = [
      '---', 'palee_schema: 1', 'palee_id: T-seq-gate', 'title: Sequence Gate', 'depends_on: []',
      'topic_mastery: 0', 'conceptual: 0', 'practical: 0', 'debug: 0', 'feynman: [1]', '---', '', '# Gate', '',
    ].join('\n');
    await runInTempVault(
      { 'seq.md': gate, 'seqchild.md': note('Seq Child', ['T-seq-gate']) },
      async (vaultPath) => {
        const before = fs.readFileSync(path.join(vaultPath, 'seq.md'), 'utf8');
        const output = await captureOutput(() => assessCommand('Sequence Gate', { debug: '0.5' }));
        assert.match(output, /stored feynman score .* is not a number between 0 and 1/);
        assert.strictEqual(process.exitCode ?? 0, 2);
        assert.strictEqual(fs.readFileSync(path.join(vaultPath, 'seq.md'), 'utf8'), before);
        assert.deepStrictEqual(await readyIds(), ['T-seq-gate'], 'the dependent must stay gated');
      }
    );
  });

  test('a pillar the learner did not name is not rewritten', async () => {
    // The stored value is read for the computation, but writing it back through
    // `normalizeScore` would silently round a learner's `0.123456789` to four
    // decimals on an unrelated assess call.
    const partial = [
      '---', 'palee_schema: 1', 'palee_id: T-partial', 'title: Partial Pillars', 'depends_on: []',
      'topic_mastery: 0', 'conceptual: 0.123456789', 'practical: 0', 'debug: 0', 'feynman: 0', '---',
      '', '# Partial', '',
    ].join('\n');
    await runInTempVault({ 'partial.md': partial }, async (vaultPath) => {
      await captureOutput(() => assessCommand('Partial Pillars', { practical: '1' }));
      const raw = fs.readFileSync(path.join(vaultPath, 'partial.md'), 'utf8');
      assert.ok(raw.includes('conceptual: 0.123456789'), `conceptual was rewritten:\n${raw}`);
      assert.strictEqual(readFrontmatter(vaultPath, 'partial.md').practical, 1);
      // (0.1235 + 1 + 0 + 0) / 5
      assert.strictEqual(readFrontmatter(vaultPath, 'partial.md').topic_mastery, 0.2247);
    });
  });

  test('the unlock count reports what plan really offers, not a dependents tally', async () => {
    // A dependent carrying a second unmet prerequisite stays blocked, and one
    // inside a cycle is excluded from the ready list altogether — both were
    // reported as "reachable" when the count was a depends_on scan.
    await runInTempVault(
      {
        'a.md': note('Topic A'),
        'b.md': note('Topic B'),
        'needs-both.md': note('Needs Both', ['T-topic-a', 'T-topic-b']),
      },
      async () => {
        const output = await captureOutput(() =>
          assessCommand('Topic A', { conceptual: '1', practical: '1', debug: '1', feynman: '1' })
        );
        assert.match(output, /Mastered \(≥ 0\.70\)/);
        assert.match(output, /No topic changes availability; a dependent may gate on something else\./);
        assert.doesNotMatch(output, /newly offered/);
        // A is mastered so it leaves the list, B is still unmastered with no
        // prerequisites, and Needs Both stays blocked behind B — not behind A.
        assert.deepStrictEqual(await readyIds(), ['T-topic-b']);
      }
    );
  });

  test('maxing the three ordinary pillars names --feynman as the missing pillar', async () => {
    // (1 + 1 + 1 + 2*0) / 5 = 0.6. Because feynman is the only double-weighted
    // term, the three ordinary pillars can never reach the 0.70 gate on their
    // own, so a below-threshold score with no feynman mark must say which pillar
    // is short and why — not just report a low number.
    await runInTempVault({ 'three.md': note('Three Pillars') }, async () => {
      const output = await captureOutput(() =>
        assessCommand('Three Pillars', { conceptual: '1', practical: '1', debug: '1' })
      );
      assert.strictEqual(process.exitCode ?? 0, 0, output);
      assert.match(output, /mastery\s+0 → 0\.6/);
      assert.match(output, /Below the 0\.70 threshold/);
      assert.match(output, /--feynman/, 'the hint must name the --feynman flag');
      assert.match(output, /2 \* feynman/, 'the hint must show the weighting arithmetic');
    });
  });

  test('a below-threshold score that did use --feynman does not blame it', async () => {
    // (1 + 0 + 0 + 2*0.5) / 5 = 0.4 — below the gate, but the learner scored
    // feynman. The hint must stay honest and not name a pillar already given.
    await runInTempVault({ 'low.md': note('Low Score') }, async () => {
      const output = await captureOutput(() =>
        assessCommand('Low Score', { conceptual: '1', practical: '0', debug: '0', feynman: '0.5' })
      );
      assert.strictEqual(process.exitCode ?? 0, 0, output);
      assert.match(output, /Below the 0\.70 threshold/);
      assert.doesNotMatch(output, /--feynman/, 'the hint must not blame a pillar the learner scored');
    });
  });

  test('an explicit --feynman 0 is described as a zero, not as a missing flag', async () => {
    // `scores` defaults every pillar to 0, so an absent flag and `--feynman 0`
    // reach the hint through the same branch. The line must therefore state the
    // pillar's value, which is true both ways, rather than claim no score was
    // given when the learner typed one.
    await runInTempVault({ 'zero.md': note('Zero Feynman') }, async () => {
      const output = await captureOutput(() =>
        assessCommand('Zero Feynman', { conceptual: '1', practical: '1', debug: '1', feynman: '0' })
      );
      assert.strictEqual(process.exitCode ?? 0, 0, output);
      assert.match(output, /feynman pillar is 0/, 'must name the value, not the absence of a flag');
      assert.match(output, /--feynman/);
      assert.doesNotMatch(output, /With no --feynman score/);
    });
  });

  test('an exact palee_id wins over a neighbour that contains it', async () => {
    // `T-math` is a substring of `T-math-2`, so a substring scan matched both and
    // the command refused to write either — the learner had named the topic
    // precisely and got an ambiguity error instead.
    await runInTempVault(
      {
        'math.md': note('Math Basics', [], 0, '0').replace('T-math-basics', 'T-math'),
        'math2.md': note('Math Two', [], 0, '0').replace('T-math-two', 'T-math-2'),
      },
      async (vaultPath) => {
        const output = await captureOutput(() => assessCommand('T-math', { conceptual: '1', practical: '1', debug: '1', feynman: '1' }));
        assert.match(output, /Assessment recorded for Math Basics \(T-math\)/);
        assert.strictEqual(process.exitCode ?? 0, 0, output);
        assert.strictEqual(readFrontmatter(vaultPath, 'math.md').topic_mastery, 1);
        assert.strictEqual(readFrontmatter(vaultPath, 'math2.md').topic_mastery, 0, 'the neighbour was not touched');
      }
    );
  });
});

describe('CLI assess — previewing a lowering and naming what it re-hides (#269)', () => {
  /** A mastered prerequisite, and the one lesson that sits behind its gate. */
  function gateVault(): Record<string, string> {
    return {
      'strong.md': note('Strong Topic', [], 0.9, '0.9'),
      'gated.md': note('Gated Lesson', ['T-strong-topic']),
    };
  }

  /** Zeroing all four pillars takes 0.9 back to 0, which re-hides `T-gated-lesson`. */
  const zeroed = { conceptual: '0', practical: '0', debug: '0', feynman: '0' };

  test('--dry-run reports the re-hide and changes nothing', async () => {
    // The complaint in #269 is ordering, not honesty: the effect was always
    // reported, but only after the note had been rewritten. A preview has to
    // report the same effect having written nothing at all.
    await runInTempVault(gateVault(), async (vaultPath) => {
      const file = path.join(vaultPath, 'strong.md');
      const before = fs.readFileSync(file, 'utf8');
      const beforeMtime = fs.statSync(file).mtimeMs;

      const output = await captureOutput(() => assessCommand('Strong Topic', { ...zeroed, dryRun: true }));

      assert.strictEqual(process.exitCode ?? 0, 0, output);
      assert.match(output, /Assessment preview for Strong Topic \(T-strong-topic\)/);
      assert.match(output, /mastery\s+0\.9 → 0/);
      assert.match(output, /1 topic\(s\) are no longer offered by palee plan: T-gated-lesson/);
      assert.match(output, /Dry-run complete\. No files were modified\./);
      assert.doesNotMatch(output, /Assessment recorded/, 'a preview must not report a write it did not make');
      assert.doesNotMatch(output, /⚠/, 'the warning describes what a recording did; a preview did nothing');
      assert.doesNotMatch(output, /--force/, 'a preview has nothing to force');
      assert.strictEqual(fs.readFileSync(file, 'utf8'), before, 'a dry run leaves the note byte-identical');
      assert.strictEqual(fs.statSync(file).mtimeMs, beforeMtime, 'and does not even rewrite its mtime');
      assert.deepStrictEqual(
        await readyIds(),
        ['T-gated-lesson'],
        'the dependent is still offered: nothing was lowered'
      );
    });
  });

  test('a recorded lowering names the notes it re-hid', async () => {
    // This assertion pair is the one the finding actually needed: the plain
    // "no longer offered" line existed in the source and no test anywhere in
    // `test/` matched it, so deleting the branch that prints it kept the suite
    // green while removing the only notice a learner gets.
    await runInTempVault(gateVault(), async (vaultPath) => {
      const output = await captureOutput(() => assessCommand('Strong Topic', zeroed));

      assert.strictEqual(process.exitCode ?? 0, 0, output);
      assert.match(output, /1 topic\(s\) are no longer offered by palee plan: T-gated-lesson/);
      assert.match(output, /⚠ Lowered from 0\.9 to 0 /);
      assert.match(output, /Pass --force to record a lowering assessment without this warning/);
      assert.strictEqual(readFrontmatter(vaultPath, 'strong.md').topic_mastery, 0, 'the lowering is recorded, not refused');
      assert.deepStrictEqual(
        await readyIds(),
        ['T-strong-topic'],
        'the lesson left the ready list behind its lowered gate'
      );
    });
  });

  test('--force silences the notice and still records the lowering', async () => {
    // `palee review --force` established that this flag "silences the notice,
    // not the record". Anything else would give one flag two meanings across
    // two commands, and would turn an honest re-assessment into a two-step call.
    await runInTempVault(gateVault(), async (vaultPath) => {
      const output = await captureOutput(() => assessCommand('Strong Topic', { ...zeroed, force: true }));

      assert.strictEqual(process.exitCode ?? 0, 0, output);
      assert.doesNotMatch(output, /⚠/, 'the warning is what --force buys');
      assert.doesNotMatch(output, /--force/, 'and its own hint must go with it');
      assert.match(output, /1 topic\(s\) are no longer offered by palee plan: T-gated-lesson/, 'the report stays: the flag hides the warning, not the fact');
      assert.strictEqual(readFrontmatter(vaultPath, 'strong.md').topic_mastery, 0);
      assert.deepStrictEqual(await readyIds(), ['T-strong-topic']);
    });
  });

  test('the preview predicts exactly what the recording reports', async () => {
    // Shared code, so the claim must be pinned rather than promised: a `--dry-run`
    // that forecast a different effect than the write produced would be worse
    // than no preview, because the learner acted on it.
    await runInTempVault(gateVault(), async () => {
      const effect = (output: string): string => output
        .split('\n')
        .filter((line) => /^ {2}(mastery|\d+ topic\(s\)|Below the)/.test(line))
        .join('\n');

      const preview = await captureOutput(() => assessCommand('Strong Topic', { ...zeroed, dryRun: true }));
      const recorded = await captureOutput(() => assessCommand('Strong Topic', zeroed));

      assert.strictEqual(effect(preview), effect(recorded), 'the preview must say what the write will say');
      assert.ok(effect(recorded).length > 0, 'the filter matched nothing, so the comparison above is vacuous');
    });
  });

  test('--dry-run wins over --force: a preview has nothing to silence', async () => {
    // The two flags answer different questions. `--dry-run` previews an
    // assessment that was never written; `--force` silences the "this lowered
    // mastery" warning that only a *recording* prints. Combining them must
    // therefore behave exactly like the preview alone — not record, not warn,
    // and not let the flag quietly disarm the preview.
    await runInTempVault(gateVault(), async (vaultPath) => {
      const file = path.join(vaultPath, 'strong.md');
      const before = fs.readFileSync(file, 'utf8');
      const beforeMtime = fs.statSync(file).mtimeMs;

      const preview = await captureOutput(() => assessCommand('Strong Topic', { ...zeroed, dryRun: true }));
      const combined = await captureOutput(() =>
        assessCommand('Strong Topic', { ...zeroed, dryRun: true, force: true })
      );

      assert.strictEqual(process.exitCode ?? 0, 0, combined);
      assert.strictEqual(combined, preview, '--force must not change a single line of the preview');
      assert.match(combined, /Dry-run complete\. No files were modified\./);
      assert.doesNotMatch(combined, /Assessment recorded/, 'the combination still writes nothing');
      assert.doesNotMatch(combined, /⚠/, 'a preview prints no lowering warning for --force to silence');
      assert.strictEqual(fs.readFileSync(file, 'utf8'), before, 'and leaves the note byte-identical');
      assert.strictEqual(fs.statSync(file).mtimeMs, beforeMtime, 'and does not even rewrite its mtime');
      assert.deepStrictEqual(
        await readyIds(),
        ['T-gated-lesson'],
        'nothing was lowered, so the dependent is still offered'
      );
    });
  });

  test('the CLI parses --dry-run and --force together, and still previews', async () => {
    // The handler test above proves the *precedence*; this one proves the wiring
    // between commander and the handler. It can fail where the unit test cannot:
    // a dropped option declaration rejects the flag, and a handler called without
    // its options would record instead of preview.
    await runInTempVault(gateVault(), async (vaultPath) => {
      const file = path.join(vaultPath, 'strong.md');
      const before = fs.readFileSync(file, 'utf8');
      const configDir = path.dirname(vaultPath);
      const baseArgs = [
        'assess',
        'Strong Topic',
        '--conceptual',
        '0',
        '--practical',
        '0',
        '--debug',
        '0',
        '--feynman',
        '0',
      ];
      const run = (extra: string[]) =>
        spawnSync(process.execPath, [...PALEE_ARGV, ...baseArgs, ...extra], {
          cwd: path.resolve(__dirname, '..'),
          env: { ...process.env, PALEE_CONFIG_DIR: configDir },
          encoding: 'utf8',
          stdio: 'pipe',
          timeout: CLI_SPAWN_TIMEOUT_MS,
        });

      const preview = run(['--dry-run', '--force']);
      const previewOut = preview.stdout ?? '';
      assert.strictEqual(preview.status, 0, preview.stderr);
      assert.match(previewOut, /Assessment preview for Strong Topic/);
      assert.doesNotMatch(previewOut, /Assessment recorded/);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), before, 'the combined flags wrote nothing');

      // Without --force the recording is the observable proof that the flag was
      // forwarded at all: the preview suppresses the warning it would silence.
      const forced = run(['--force']);
      const forcedOut = forced.stdout ?? '';
      assert.strictEqual(forced.status, 0, forced.stderr);
      assert.match(forcedOut, /Assessment recorded for Strong Topic/);
      assert.doesNotMatch(forcedOut, /⚠/, 'the CLI forwarded --force: no lowering warning');
      assert.strictEqual(readFrontmatter(vaultPath, 'strong.md').topic_mastery, 0);
    });
  });

  test('--dry-run still refuses what a recording would refuse', async () => {
    // A preview that skipped validation would be a lie about whether the call
    // can be made at all: the unusable stored pillar and the unknown topic are
    // both rejected before anything is written, with or without --dry-run.
    await runInTempVault(
      { 'bad.md': note('Bad Pillar', [], 0.9, '0.9').replace('feynman: 0.9', 'feynman: 2') },
      async (vaultPath) => {
        const file = path.join(vaultPath, 'bad.md');
        const before = fs.readFileSync(file, 'utf8');

        const corrupt = await captureOutput(() => assessCommand('Bad Pillar', { conceptual: '0.5', dryRun: true }));
        assert.strictEqual(process.exitCode, 2, corrupt);
        assert.match(corrupt, /Error: /);
        assert.doesNotMatch(corrupt, /Dry-run complete/, 'a refused preview must not report a clean simulation');
        assert.strictEqual(fs.readFileSync(file, 'utf8'), before);

        process.exitCode = undefined;
        const missing = await captureOutput(() => assessCommand('No Such Topic', { conceptual: '0.5', dryRun: true }));
        assert.strictEqual(process.exitCode, 2, missing);
        assert.match(missing, /No topic found/);
      }
    );
  });
});
