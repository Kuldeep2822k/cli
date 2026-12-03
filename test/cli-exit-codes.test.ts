import { test, describe, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import configCommand, { saveConfig } from '../src/cli/config';
import migrateCommand from '../src/cli/migrate';
import roadmapCommand from '../src/cli/roadmap';
import dashboardCommand from '../src/cli/dashboard';
import nextCommand from '../src/cli/next';
import planCommand from '../src/cli/plan';
import progressCommand from '../src/cli/progress';
import validateCommand from '../src/cli/validate';
import { parseFrontmatter } from '../src/storage/frontmatter';
import { RoadmapOptions } from '../src/types';
import { exitCodeFor, ExitCode } from '../src/cli/exit-codes';
import { ProviderError } from '../src/ai';

describe('CLI Command In-Process Exit Codes & Coverage', () => {
  let tempDir: string;
  let vaultDir: string;
  let prevConfigDir: string | undefined;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-cli-cov-'));
    vaultDir = path.join(tempDir, 'vault');
    fs.mkdirSync(vaultDir, { recursive: true });

    prevConfigDir = process.env.PALEE_CONFIG_DIR;
    process.env.PALEE_CONFIG_DIR = tempDir;
  });

  after(() => {
    process.exitCode = 0;
    if (prevConfigDir !== undefined) {
      process.env.PALEE_CONFIG_DIR = prevConfigDir;
    } else {
      delete process.env.PALEE_CONFIG_DIR;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    process.exitCode = undefined;
  });

  afterEach(() => {
    process.exitCode = undefined;
  });

  describe('configCommand', () => {
    test('show displays current config with code 0', async () => {
      saveConfig({ vaultPath: vaultDir, aiProvider: 'test-provider', model: 'test-model' });
      await configCommand('show');
      assert.strictEqual(process.exitCode, undefined);
    });

    test('set-vault without value sets exitCode 2', async () => {
      await configCommand('set-vault');
      assert.strictEqual(process.exitCode, 2);
    });

    test('set-vault with non-existent path sets exitCode 2', async () => {
      await configCommand('set-vault', path.join(tempDir, 'non-existent'));
      assert.strictEqual(process.exitCode, 2);
    });

    test('set-vault with file instead of directory sets exitCode 2', async () => {
      const filePath = path.join(tempDir, 'a-file.txt');
      fs.writeFileSync(filePath, 'sample');
      await configCommand('set-vault', filePath);
      assert.strictEqual(process.exitCode, 2);
    });

    test('set-vault with valid directory succeeds', async () => {
      await configCommand('set-vault', vaultDir);
      assert.strictEqual(process.exitCode, undefined);
    });

    test('set-provider without value sets exitCode 2', async () => {
      await configCommand('set-provider');
      assert.strictEqual(process.exitCode, 2);
    });

    test('set-provider with value succeeds', async () => {
      await configCommand('set-provider', 'anthropic');
      assert.strictEqual(process.exitCode, undefined);
    });

    test('set-model without value sets exitCode 2', async () => {
      await configCommand('set-model');
      assert.strictEqual(process.exitCode, 2);
    });

    test('set-model with value succeeds', async () => {
      await configCommand('set-model', 'claude-3-5-sonnet');
      assert.strictEqual(process.exitCode, undefined);
    });

    test('unknown action sets exitCode 2', async () => {
      await configCommand('unknown-action');
      assert.strictEqual(process.exitCode, 2);
    });

    test('recovers gracefully from corrupted config.json with fallback to default', async () => {
      const configPath = path.join(tempDir, 'config.json');
      fs.writeFileSync(configPath, '{ "vaultPath": corrupt json');
      await configCommand('show');
      assert.strictEqual(process.exitCode, undefined);
    });
  });

  describe('migrateCommand', () => {
    test('without configured vault sets exitCode 2', async () => {
      saveConfig({});
      await migrateCommand();
      assert.strictEqual(process.exitCode, 2);
    });

    test('with valid schema v1 notes succeeds', async () => {
      saveConfig({ vaultPath: vaultDir });
      const notePath = path.join(vaultDir, 'topic-v1.md');
      fs.writeFileSync(
        notePath,
        '---\npalee_id: T-v1-test\npalee_schema: 1\ntitle: V1 Test\n---\n# Topic\n'
      );
      await migrateCommand();
      assert.strictEqual(process.exitCode, undefined);
    });

    test('with missing schema property sets exitCode 3 when --fix is false', async () => {
      saveConfig({ vaultPath: vaultDir });
      const missingSchemaNote = path.join(vaultDir, 'topic-missing-schema.md');
      fs.writeFileSync(
        missingSchemaNote,
        '---\npalee_id: T-no-schema\ntitle: No Schema\n---\n# Topic\n'
      );
      await migrateCommand({ fix: false });
      assert.strictEqual(process.exitCode, 3);
    });

    test('with --fix upgrades schema-less notes to Schema v1', async () => {
      saveConfig({ vaultPath: vaultDir });
      const missingSchemaNote = path.join(vaultDir, 'topic-missing-schema.md');
      await migrateCommand({ fix: true });
      assert.strictEqual(process.exitCode, undefined);
      const updated = fs.readFileSync(missingSchemaNote, 'utf8');
      assert.ok(updated.includes('palee_schema: 1'));
      fs.unlinkSync(missingSchemaNote);
    });

    test('with unrecognized schema version sets exitCode 3', async () => {
      saveConfig({ vaultPath: vaultDir });
      const badNote = path.join(vaultDir, 'topic-v2.md');
      fs.writeFileSync(
        badNote,
        '---\npalee_id: T-v2-test\npalee_schema: 2\ntitle: V2 Test\n---\n# Topic\n'
      );
      await migrateCommand();
      assert.strictEqual(process.exitCode, 3);
      fs.unlinkSync(badNote);
    });

    test('with --fix exits 4 on OCC conflict and continues migrating remaining notes', async () => {
      saveConfig({ vaultPath: vaultDir });
      const conflictedNote = path.join(vaultDir, 'topic-conflict.md');
      const laterNote = path.join(vaultDir, 'topic-later.md');
      fs.writeFileSync(
        conflictedNote,
        '---\npalee_id: T-conflict\ntitle: Conflict Topic\n---\n# Conflict\nInitial content.\n'
      );
      fs.writeFileSync(
        laterNote,
        '---\npalee_id: T-later\ntitle: Later Topic\n---\n# Later\nInitial content.\n'
      );

      // Spy on fs.readFileSync: let loadTopics()'s scan read behave normally,
      // then mutate the real file before the migration loop's fresh read so
      // atomicWrite() detects the fingerprint mismatch (TOCTOU).
      const origReadFileSync = fs.readFileSync;
      let readCount = 0;
      (fs as any).readFileSync = (p: any, options: any) => {
        const content = origReadFileSync(p, options);
        if (typeof p === 'string' && p.includes('topic-conflict.md')) {
          readCount++;
          if (readCount > 1) {
            // Concurrent external edit between scan and write
            fs.writeFileSync(p, String(content).replace('Initial content.', 'Externally modified.'), 'utf8');
          }
        }
        return content;
      };

      const originalError = console.error;
      let loggedError = '';
      console.error = (msg: string) => { loggedError += msg; };
      const originalLog = console.log;
      let loggedOutput = '';
      console.log = (...args: unknown[]) => { loggedOutput += args.join(' ') + '\n'; };

      try {
        await migrateCommand({ fix: true });
        assert.strictEqual(process.exitCode, 4, 'Expected exitCode 4 on OCC conflict during --fix');
        assert.match(loggedError, /Failed to migrate/);
        // The concurrently modified note must remain untouched by migration
        const conflictedContent = origReadFileSync(conflictedNote, 'utf8');
        assert.ok(!conflictedContent.includes('palee_schema'), 'Conflicted note must not be migrated');
        assert.ok(conflictedContent.includes('Externally modified.'), 'External edit preserved');
        // The later note was still processed, proving batch continuation
        const laterContent = origReadFileSync(laterNote, 'utf8');
        assert.ok(laterContent.includes('palee_schema: 1'), 'Migration continued after conflict');
        assert.match(loggedOutput, /1 notes/);
      } finally {
        fs.readFileSync = origReadFileSync;
        console.error = originalError;
        console.log = originalLog;
        fs.unlinkSync(conflictedNote);
        fs.unlinkSync(laterNote);
      }
    });

    test('with --fix exits 5 for a write failure and never calls it an unrecognized schema (#540)', async () => {
      // A vault of its own, so exactly these two notes are in the batch and the
      // continuation claim cannot ride on whatever else happened to be staged.
      const failureVault = path.join(vaultDir, 'write-failure-vault');
      fs.mkdirSync(failureVault, { recursive: true });
      saveConfig({ vaultPath: failureVault });
      const firstNote = path.join(failureVault, 'topic-write-failure.md');
      const secondNote = path.join(failureVault, 'topic-after-failure.md');
      fs.writeFileSync(
        firstNote,
        '---\npalee_id: T-write-failure\ntitle: Write Failure\n---\n# Write Failure\n'
      );
      fs.writeFileSync(
        secondNote,
        '---\npalee_id: T-after-failure\ntitle: After Failure\n---\n# After Failure\n'
      );

      // Refusing atomicWrite's rename reproduces a permission failure without
      // chmod, so it behaves the same on POSIX and Windows; EACCES is not in the
      // win32 EPERM/EBUSY retry set, so it propagates on the first attempt.
      // Matched by basename: atomicWrite renames onto a realpath-resolved target
      // while the fixture path is not resolved (macOS /var -> /private/var).
      const origRenameSync = fs.renameSync;
      const origReadFileSync = fs.readFileSync;
      const noteNames = new Set([path.basename(firstNote), path.basename(secondNote)]);
      const attempted: string[] = [];
      let refusedName: string | null = null;
      (fs as any).renameSync = (from: any, to: any) => {
        const name = path.basename(String(to));
        if (noteNames.has(name)) {
          attempted.push(name);
          // Refuse the batch's *first* write, whichever note readdir put first: the
          // continuation claim must not depend on directory order.
          if (refusedName === null) {
            refusedName = name;
            throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          }
        }
        return origRenameSync(from, to);
      };

      const originalError = console.error;
      let loggedError = '';
      console.error = (msg: string) => { loggedError += msg; };
      const originalLog = console.log;
      let loggedOutput = '';
      console.log = (...args: unknown[]) => { loggedOutput += args.join(' ') + '\n'; };

      try {
        await migrateCommand({ fix: true });
        assert.strictEqual(
          process.exitCode,
          5,
          'a permission failure on the write is an unexpected runtime exception, not a schema finding'
        );
        assert.match(loggedError, /Failed to migrate/);
        assert.match(loggedError, /write failed/);
        assert.match(loggedOutput, /Write failures: 1 notes/);
        // The whole report must stay free of the schema wording: it sent the
        // learner looking for a frontmatter repair that does not exist.
        assert.doesNotMatch(loggedOutput + loggedError, /Unrecognized schema/);
        assert.doesNotMatch(loggedOutput + loggedError, /Phase 1 only supports schema v1/);
        // Every note was attempted after the refusal, and the one that was not
        // refused carries the migration.
        assert.strictEqual(attempted.length, 2, 'the batch must attempt the note it did not refuse');
        assert.ok(refusedName, 'the batch offered at least one write to refuse');
        const survivorPath = refusedName === path.basename(firstNote) ? secondNote : firstNote;
        const refusedPath = survivorPath === firstNote ? secondNote : firstNote;
        assert.ok(!origReadFileSync(refusedPath, 'utf8').includes('palee_schema'), 'the refused note must not be migrated');
        assert.ok(origReadFileSync(survivorPath, 'utf8').includes('palee_schema: 1'), 'migration continued after the write failure');
      } finally {
        fs.renameSync = origRenameSync;
        console.error = originalError;
        console.log = originalLog;
        saveConfig({ vaultPath: vaultDir });
        fs.rmSync(failureVault, { recursive: true, force: true });
      }
    });

    test('a conflict and a write failure in one batch are reported apart and exit 4 (#540)', async () => {
      const mixedVault = path.join(vaultDir, 'mixed-batch-vault');
      fs.mkdirSync(mixedVault, { recursive: true });
      saveConfig({ vaultPath: mixedVault });
      const conflictedNote = path.join(mixedVault, 'note-conflict.md');
      const refusedNote = path.join(mixedVault, 'note-refused.md');
      fs.writeFileSync(
        conflictedNote,
        '---\npalee_id: T-mixed-conflict\ntitle: Mixed Conflict\n---\n# Conflict\nInitial content.\n'
      );
      fs.writeFileSync(
        refusedNote,
        '---\npalee_id: T-mixed-refused\ntitle: Mixed Refused\n---\n# Refused\n'
      );

      const origReadFileSync = fs.readFileSync;
      const origRenameSync = fs.renameSync;
      let conflictReads = 0;
      (fs as any).readFileSync = (p: any, options: any) => {
        const content = origReadFileSync(p, options);
        if (typeof p === 'string' && p.endsWith('note-conflict.md')) {
          conflictReads++;
          if (conflictReads > 1) {
            fs.writeFileSync(p, String(content).replace('Initial content.', 'Externally modified.'), 'utf8');
          }
        }
        return content;
      };
      (fs as any).renameSync = (from: any, to: any) => {
        if (path.basename(String(to)) === 'note-refused.md') {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return origRenameSync(from, to);
      };

      const originalError = console.error;
      let loggedError = '';
      console.error = (msg: string) => { loggedError += msg; };
      const originalLog = console.log;
      let loggedOutput = '';
      console.log = (...args: unknown[]) => { loggedOutput += args.join(' ') + '\n'; };

      try {
        await migrateCommand({ fix: true });
        assert.strictEqual(process.exitCode, 4, 'the conflict still outranks the write failure');
        assert.match(loggedOutput, /Locked or changed \(re-run to retry\): 1 notes/);
        assert.match(loggedOutput, /Write failures: 1 notes/, 'the refused write keeps its own heading');
        assert.doesNotMatch(
          loggedOutput,
          /Unrecognized schema/,
          'neither a conflict nor a refused write is a schema finding'
        );
        assert.match(loggedError, /OCC conflict or active lock detected during migration/);
      } finally {
        fs.readFileSync = origReadFileSync;
        fs.renameSync = origRenameSync;
        console.error = originalError;
        console.log = originalLog;
        saveConfig({ vaultPath: vaultDir });
        fs.rmSync(mixedVault, { recursive: true, force: true });
      }
    });

    test('a write failure still names the notes with an unsupported schema (#540)', async () => {
      const mixedVault = path.join(vaultDir, 'write-failure-schema-vault');
      fs.mkdirSync(mixedVault, { recursive: true });
      saveConfig({ vaultPath: mixedVault });
      const refusedNote = path.join(mixedVault, 'topic-refused.md');
      const v2Note = path.join(mixedVault, 'topic-v2-sibling.md');
      fs.writeFileSync(
        refusedNote,
        '---\npalee_id: T-refused\ntitle: Refused\n---\n# Refused\n'
      );
      fs.writeFileSync(
        v2Note,
        '---\npalee_id: T-v2-sibling\npalee_schema: 2\ntitle: V2 Sibling\n---\n# V2\n'
      );

      const origRenameSync = fs.renameSync;
      (fs as any).renameSync = (from: any, to: any) => {
        if (path.basename(String(to)) === 'topic-refused.md') {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return origRenameSync(from, to);
      };

      const originalError = console.error;
      let loggedError = '';
      console.error = (msg: string) => { loggedError += msg; };
      const originalLog = console.log;
      let loggedOutput = '';
      console.log = (...args: unknown[]) => { loggedOutput += args.join(' ') + '\n'; };

      try {
        await migrateCommand({ fix: true });
        assert.strictEqual(process.exitCode, 5);
        assert.match(loggedOutput, /Write failures: 1 notes/);
        assert.match(
          loggedOutput,
          /Unrecognized schema: 1 notes/,
          'the unsupported schema is reported in the same run, not hidden behind the refusal'
        );
        assert.match(loggedOutput, /topic-v2-sibling\.md \(schema: 2\)/);
        assert.doesNotMatch(loggedOutput, /topic-refused\.md \(schema/);
        // The unexpected write refusal is the code and the message that win; the
        // unsupported schema is reported, not promoted to the exit code.
        assert.match(loggedError, /write failed/);
        assert.doesNotMatch(loggedError, /Phase 1 only supports schema v1/);
      } finally {
        fs.renameSync = origRenameSync;
        console.error = originalError;
        console.log = originalLog;
        saveConfig({ vaultPath: vaultDir });
        fs.rmSync(mixedVault, { recursive: true, force: true });
      }
    });

    test('a note that is gone and a note that cannot be read get their own apart-from-write headings (#540)', async () => {
      const brokenVault = path.join(vaultDir, 'unreadable-batch-vault');
      fs.mkdirSync(brokenVault, { recursive: true });
      saveConfig({ vaultPath: brokenVault });
      const vanishedNote = path.join(brokenVault, 'topic-vanished.md');
      const unreadableNote = path.join(brokenVault, 'topic-unreadable.md');
      const healthyNote = path.join(brokenVault, 'topic-healthy.md');
      fs.writeFileSync(vanishedNote, '---\npalee_id: T-vanished\ntitle: Vanished\n---\n# Vanished\n');
      fs.writeFileSync(unreadableNote, '---\npalee_id: T-unreadable\ntitle: Unreadable\n---\n# Unreadable\n');
      fs.writeFileSync(healthyNote, '---\npalee_id: T-healthy\ntitle: Healthy\n---\n# Healthy\n');

      // Both failures happen on the migration pass's own read, after the scan that
      // staged them: one note is deleted under the pass, the other refuses to be
      // read for a permission reason. Neither is a refused write, and neither is a
      // schema problem.
      const origReadFileSync = fs.readFileSync;
      const reads = new Map<string, number>();
      (fs as any).readFileSync = (p: any, options: any) => {
        if (typeof p === 'string') {
          const name = path.basename(p);
          const seen = (reads.get(name) ?? 0) + 1;
          reads.set(name, seen);
          if (seen > 1 && name === 'topic-vanished.md') {
            fs.rmSync(p, { force: true });
            throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
          }
          if (seen > 1 && name === 'topic-unreadable.md') {
            throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
          }
        }
        return origReadFileSync(p, options);
      };

      const originalError = console.error;
      let loggedError = '';
      console.error = (msg: string) => { loggedError += msg; };
      const originalLog = console.log;
      let loggedOutput = '';
      console.log = (...args: unknown[]) => { loggedOutput += args.join(' ') + '\n'; };

      try {
        await migrateCommand({ fix: true });
        assert.strictEqual(process.exitCode, 5, 'an unreadable note is an unfinished migration');
        assert.match(loggedOutput, /Unreadable: 1 notes/);
        assert.match(loggedOutput, /No longer present \(nothing to migrate\): 1 notes/);
        assert.doesNotMatch(loggedOutput, /Write failures/);
        assert.doesNotMatch(loggedOutput, /Unrecognized schema/);
        assert.match(loggedError, /could not be read or rewritten/);
        // The healthy note still migrated.
        assert.ok(origReadFileSync(healthyNote, 'utf8').includes('palee_schema: 1'));
      } finally {
        fs.readFileSync = origReadFileSync;
        console.error = originalError;
        console.log = originalLog;
        saveConfig({ vaultPath: vaultDir });
        fs.rmSync(brokenVault, { recursive: true, force: true });
      }
    });
  });

  describe('roadmapCommand', () => {
    test('without --from sets exitCode 2', async () => {
      await roadmapCommand({} as unknown as RoadmapOptions);
      assert.strictEqual(process.exitCode, 2);
    });

    test('with non-existent --from file sets exitCode 2', async () => {
      saveConfig({ vaultPath: vaultDir });
      await roadmapCommand({ from: path.join(tempDir, 'missing.yaml') });
      assert.strictEqual(process.exitCode, 2);
    });

    test('with invalid roadmap content sets exitCode 2', async () => {
      saveConfig({ vaultPath: vaultDir });
      const invalidRoadmap = path.join(tempDir, 'invalid-roadmap.yaml');
      fs.writeFileSync(invalidRoadmap, 'title: Invalid without topics\n');
      await roadmapCommand({ from: invalidRoadmap });
      assert.strictEqual(process.exitCode, 2);
    });

    test('with dependency cycle sets exitCode 3', async () => {
      saveConfig({ vaultPath: vaultDir });
      const cycleRoadmap = path.join(tempDir, 'cycle-roadmap.yaml');
      fs.writeFileSync(
        cycleRoadmap,
        'topics:\n  - id: T-cycle-a\n    title: Cycle A\n    path: a.md\n    depends_on: [T-cycle-b]\n  - id: T-cycle-b\n    title: Cycle B\n    path: b.md\n    depends_on: [T-cycle-a]\n'
      );
      await roadmapCommand({ from: cycleRoadmap });
      assert.strictEqual(process.exitCode, 3);
    });

    test('with two disjoint cycles each emits a separate diagnostic', async () => {
      saveConfig({ vaultPath: vaultDir });
      const cycleRoadmap = path.join(tempDir, 'multi-cycle-roadmap.yaml');
      fs.writeFileSync(
        cycleRoadmap,
        'topics:\n  - id: T-x\n    title: X\n    path: x.md\n    depends_on: [T-y]\n  - id: T-y\n    title: Y\n    path: y.md\n    depends_on: [T-x]\n  - id: T-p\n    title: P\n    path: p.md\n    depends_on: [T-q]\n  - id: T-q\n    title: Q\n    path: q.md\n    depends_on: [T-p]\n'
      );
      const errorLogs: string[] = [];
      const origError = console.error;
      console.error = (...args: unknown[]) => {
        errorLogs.push(args.map(a => String(a)).join(' '));
      };
      try {
        await roadmapCommand({ from: cycleRoadmap });
      } finally {
        console.error = origError;
      }
      assert.strictEqual(process.exitCode, 3);
      const cycleCount = errorLogs.join('\n').match(/Dependency cycle detected/g)?.length ?? 0;
      assert.strictEqual(cycleCount, 2, 'two disjoint cycles should each produce a diagnostic');
    });

    test('with dense graph exceeding 1000 cycles surfaces truncation diagnostic', async () => {
      saveConfig({ vaultPath: vaultDir });
      // Complete digraph K8: every node depends on every other node.
      // K8 contains exponentially many elementary cycles — well over the
      // detectCyclesBounded default cap of 1000. Roadmap must report a
      // bounded sample AND surface the truncation warning (roadmap.ts:233-235).
      let yaml = 'topics:\n';
      for (let i = 0; i < 8; i++) {
        const deps = Array.from({ length: 8 }, (_, j) => 'T-' + j).filter((d) => d !== `T-${i}`);
        yaml += `  - id: T-${i}\n    title: Node ${i}\n    path: n${i}.md\n    depends_on: [${deps.join(', ')}]\n`;
      }
      const denseRoadmap = path.join(tempDir, 'dense-cycle-roadmap.yaml');
      fs.writeFileSync(denseRoadmap, yaml);

      const errorLogs: string[] = [];
      const origError = console.error;
      console.error = (...args: unknown[]) => {
        errorLogs.push(args.map(a => String(a)).join(' '));
      };
      try {
        await roadmapCommand({ from: denseRoadmap });
      } finally {
        console.error = origError;
      }

      assert.strictEqual(process.exitCode, 3, 'dense cycle graph should fail validation');
      const combined = errorLogs.join('\n');
      assert.ok(
        combined.includes('Dependency cycle enumeration truncated at 1000 cycles'),
        'truncation diagnostic must appear when cycle count exceeds the cap'
      );
    });

    test('roadmapCommand without configured vault sets exitCode 2', async () => {
      saveConfig({});
      const validRoadmap = path.join(tempDir, 'valid-roadmap.yaml');
      fs.writeFileSync(validRoadmap, 'topics:\n  - id: T-1\n    title: T1\n    path: t1.md\n');
      await roadmapCommand({ from: validRoadmap });
      assert.strictEqual(process.exitCode, 2);
    });

    test('roadmapCommand in non-interactive environment without --yes sets exitCode 2', async () => {
      saveConfig({ vaultPath: vaultDir });
      const validRoadmap = path.join(tempDir, 'valid-roadmap.yaml');
      fs.writeFileSync(validRoadmap, 'topics:\n  - id: T-1\n    title: T1\n    path: t1.md\n');
      await roadmapCommand({ from: validRoadmap, yes: false });
      assert.strictEqual(process.exitCode, 2);
    });

    test('roadmapCommand settles its confirmation prompt on EOF instead of hanging', { timeout: 15000 }, async () => {
      // A TTY whose input ends is the case the non-interactive guard above never
      // reaches: readline closes the interface without calling the question
      // callback, so the run waited on a promise that could not settle and exited 0
      // with nothing imported and nothing said about why (#565).
      //
      // The prompt itself moved to `src/cli/prompt.ts` (#548 A15/A43), which writes
      // it through the stream readline was given rather than through `console.log`,
      // so this test captures `stdout.write` to see it and `console.log` for the
      // handler's own lines. The shared prompt's answer semantics (y/yes, EOF,
      // Ctrl+C) are pinned in `test/cli-prompt.test.ts`.
      saveConfig({ vaultPath: vaultDir });
      const eofRoadmap = path.join(tempDir, 'eof-roadmap.yaml');
      fs.writeFileSync(
        eofRoadmap,
        'topics:\n  - id: T-eof-prompt\n    title: EOF Prompt\n    path: eof-prompt.md\n'
      );

      const { Readable } = await import('node:stream');
      const realStdin = process.stdin;
      const realLog = console.log;
      const realWrite = process.stdout.write;
      const lines: string[] = [];
      const promptBytes: string[] = [];
      const prevIsTTY = process.stdout.isTTY;
      Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
      Object.defineProperty(process, 'stdin', {
        value: Object.assign(Readable.from([]), { isTTY: true }),
        configurable: true,
        writable: true,
      });
      console.log = (...args: unknown[]) => {
        lines.push(args.map((a) => String(a)).join(' '));
      };
      process.stdout.write = ((chunk: unknown) => {
        promptBytes.push(String(chunk));
        return true;
      }) as typeof process.stdout.write;
      try {
        await roadmapCommand({ from: eofRoadmap });
      } finally {
        console.log = realLog;
        process.stdout.write = realWrite;
        Object.defineProperty(process, 'stdin', { value: realStdin, configurable: true, writable: true });
        Object.defineProperty(process.stdout, 'isTTY', { value: prevIsTTY, configurable: true });
      }

      assert.match(promptBytes.join(''), /Proceed\? \(y\/N\): /, 'the run really reached the question');
      assert.match(lines.join('\n'), /Aborted\./, 'EOF declines, the same way an empty answer does');
      assert.strictEqual(lines[lines.length - 1], 'Aborted.', 'and the run ends on the decline line');
      assert.strictEqual(process.exitCode, undefined, 'a declined import leaves the exit code untouched');
      assert.ok(
        !fs.existsSync(path.join(vaultDir, 'eof-prompt.md')),
        'and the aborted import writes no note'
      );
    });

    test('with valid roadmap and --yes succeeds', async () => {
      saveConfig({ vaultPath: vaultDir });
      const validRoadmap = path.join(tempDir, 'valid-roadmap.yaml');
      fs.writeFileSync(
        validRoadmap,
        'topics:\n  - id: T-roadmap-item\n    title: Roadmap Item\n    path: roadmap-item.md\n'
      );
      await roadmapCommand({ from: validRoadmap, yes: true });
      assert.strictEqual(process.exitCode, 0);
    });

    test('roadmapCommand preserves explicit empty depends_on array without reviving existing dependencies', async () => {
      saveConfig({ vaultPath: vaultDir });
      const notePath = path.join(vaultDir, 'cleared-deps.md');
      fs.writeFileSync(
        notePath,
        `---
palee_schema: 1
palee_id: T-clear-deps
title: Topic To Clear
dependencies:
  - T-old-dep
---
# Topic To Clear
`,
        'utf8'
      );

      const clearRoadmap = path.join(tempDir, 'clear-roadmap.yaml');
      fs.writeFileSync(
        clearRoadmap,
        `topics:
  - id: T-clear-deps
    title: Topic To Clear
    path: cleared-deps.md
    depends_on: []
`
      );

      await roadmapCommand({ from: clearRoadmap, yes: true });
      assert.strictEqual(process.exitCode, 0);

      const updatedContent = fs.readFileSync(notePath, 'utf8');
      const { frontmatter } = parseFrontmatter(updatedContent);
      assert.deepStrictEqual(frontmatter?.depends_on, []);
      assert.ok(!('dependencies' in (frontmatter ?? {})));
      assert.ok(!updatedContent.includes('T-old-dep'), 'T-old-dep should have been cleared');
    });

    test('roadmapCommand detects cycle from preserved existing deps when depends_on is omitted in roadmap', async () => {
      saveConfig({ vaultPath: vaultDir });

      // Set up existing on-disk notes: A depends on B, B has no deps
      const noteA = path.join(vaultDir, 'cycle-preserve-a.md');
      const noteB = path.join(vaultDir, 'cycle-preserve-b.md');
      fs.writeFileSync(
        noteA,
        `---
palee_schema: 1
palee_id: T-cycle-preserve-a
title: Topic A
depends_on:
  - T-cycle-preserve-b
---
# Topic A
`,
        'utf8'
      );
      fs.writeFileSync(
        noteB,
        `---
palee_schema: 1
palee_id: T-cycle-preserve-b
title: Topic B
depends_on: []
---
# Topic B
`,
        'utf8'
      );

      // Roadmap re-import: A omits depends_on (should preserve existing [B]),
      // B adds a new reverse edge [A]. Effective graph: A→B, B→A — cycle.
      const cycleRoadmap = path.join(tempDir, 'cycle-preserve-roadmap.yaml');
      fs.writeFileSync(
        cycleRoadmap,
        `topics:
  - id: T-cycle-preserve-a
    title: Topic A
    path: cycle-preserve-a.md
  - id: T-cycle-preserve-b
    title: Topic B
    path: cycle-preserve-b.md
    depends_on: [T-cycle-preserve-a]
`
      );

      await roadmapCommand({ from: cycleRoadmap, yes: true });
      assert.strictEqual(process.exitCode, 3, 'Expected exitCode 3 — cycle from preserved deps must be caught during validation');

      // Verify files were NOT modified (validation rejects before import)
      const contentA = fs.readFileSync(noteA, 'utf8');
      const contentB = fs.readFileSync(noteB, 'utf8');
      const fmB = parseFrontmatter(contentB);
      assert.deepStrictEqual(fmB.frontmatter?.depends_on, [], 'B should still have empty deps — import should not have run');
      assert.ok(contentA.includes('T-cycle-preserve-b'), 'A should still have its original dep on B');

      // Cleanup
      fs.unlinkSync(noteA);
      fs.unlinkSync(noteB);
    });

    test('roadmapCommand resolves effective difficulty identically for validation and writeback (#139)', async () => {
      saveConfig({ vaultPath: vaultDir });

      // Pre-existing note at the target path with an on-disk difficulty of
      // 'advanced'. The roadmap omits difficulty for this topic, so the
      // effective value the import writes must fall back to the on-disk value.
      const notePath = path.join(vaultDir, 'difficulty-fallback.md');
      fs.writeFileSync(
        notePath,
        `---
palee_schema: 1
palee_id: T-difficulty-fallback
title: Difficulty Fallback
difficulty: advanced
depends_on: []
---
# Difficulty Fallback
`,
        'utf8'
      );

      const roadmapFile = path.join(tempDir, 'difficulty-fallback-roadmap.yaml');
      fs.writeFileSync(
        roadmapFile,
        `topics:
  - id: T-difficulty-fallback
    title: Difficulty Fallback
    path: difficulty-fallback.md
`
      );

      await roadmapCommand({ from: roadmapFile, yes: true });
      assert.strictEqual(process.exitCode, 0);

      // Both passes consumed resolveTopicUpdates: the omitted difficulty falls
      // back to the on-disk 'advanced' (not the blind 'intermediate' default).
      const updatedContent = fs.readFileSync(notePath, 'utf8');
      const { frontmatter } = parseFrontmatter(updatedContent);
      assert.strictEqual(
        frontmatter?.difficulty,
        'advanced',
        'omitted roadmap difficulty must preserve the on-disk value via the shared derivation'
      );

      fs.unlinkSync(notePath);
    });

    test('batch import with corrupted note creates valid topics, logs error, and sets exitCode 1', async () => {
      saveConfig({ vaultPath: vaultDir });

      // Create a corrupted note on disk that will cause updateFrontmatter to throw Malformed frontmatter
      const corruptNotePath = path.join(vaultDir, 'corrupt-topic.md');
      fs.writeFileSync(corruptNotePath, '---\npalee_id: [unclosed\n---\n# Corrupt Note\n', 'utf8');

      const mixedRoadmap = path.join(tempDir, 'corrupt-batch-roadmap.yaml');
      fs.writeFileSync(
        mixedRoadmap,
        `topics:
  - id: T-valid-first
    title: Valid First Topic
    path: valid-first.md
  - id: T-corrupt
    title: Corrupt Topic
    path: corrupt-topic.md
  - id: T-valid-second
    title: Valid Second Topic
    path: valid-second.md
`
      );

      const errorLogs: string[] = [];
      const origError = console.error;
      console.error = (...args: unknown[]) => {
        errorLogs.push(args.map(a => String(a)).join(' '));
      };

      try {
        await roadmapCommand({ from: mixedRoadmap, yes: true });
      } finally {
        console.error = origError;
      }

      assert.strictEqual(process.exitCode, 1, 'Expected exitCode 1 on partial batch failure');

      // Verify valid topics were created
      const validFirstPath = path.join(vaultDir, 'valid-first.md');
      const validSecondPath = path.join(vaultDir, 'valid-second.md');
      assert.ok(fs.existsSync(validFirstPath), 'valid-first.md should exist');
      assert.ok(fs.existsSync(validSecondPath), 'valid-second.md should exist');

      // Verify error was logged for corrupted topic
      const combinedErrors = errorLogs.join('\n');
      assert.match(combinedErrors, /Failed T-corrupt \(corrupt-topic\.md\)/);
      assert.match(combinedErrors, /Malformed frontmatter/);
      assert.match(combinedErrors, /Failed to import 1 topics/);

      // Cleanup
      if (fs.existsSync(corruptNotePath)) fs.unlinkSync(corruptNotePath);
      if (fs.existsSync(validFirstPath)) fs.unlinkSync(validFirstPath);
      if (fs.existsSync(validSecondPath)) fs.unlinkSync(validSecondPath);
      if (fs.existsSync(mixedRoadmap)) fs.unlinkSync(mixedRoadmap);
    });
  });

  describe('dashboardCommand, nextCommand, planCommand, progressCommand, validateCommand', () => {
    before(() => {
      saveConfig({ vaultPath: vaultDir });
    });

    test('dashboardCommand executes cleanly', async () => {
      await dashboardCommand();
      assert.strictEqual(process.exitCode, undefined);
    });

    test('nextCommand executes cleanly', async () => {
      await nextCommand({});
      assert.strictEqual(process.exitCode, undefined);
    });

    test('planCommand executes cleanly', async () => {
      await planCommand({});
      assert.strictEqual(process.exitCode, undefined);
    });

    test('progressCommand executes cleanly', async () => {
      await progressCommand({});
      assert.strictEqual(process.exitCode, undefined);
    });

    test('validateCommand executes cleanly', async () => {
      await validateCommand({});
      assert.strictEqual(process.exitCode, undefined);
    });
  });

  describe('Handler catch blocks set exitCode 5 on unexpected errors', () => {
    let corruptConfigDir: string;
    let originalConfigDir: string | undefined;

    before(() => {
      corruptConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-corrupt-'));
      // Create config.json as a directory to trigger an unexpected EISDIR error on read
      fs.mkdirSync(path.join(corruptConfigDir, 'config.json'));
      originalConfigDir = process.env.PALEE_CONFIG_DIR;
      process.env.PALEE_CONFIG_DIR = corruptConfigDir;
    });

    after(() => {
      if (originalConfigDir !== undefined) {
        process.env.PALEE_CONFIG_DIR = originalConfigDir;
      } else {
        delete process.env.PALEE_CONFIG_DIR;
      }
      fs.rmSync(corruptConfigDir, { recursive: true, force: true });
    });

    test('configCommand catch sets exitCode 5', async () => {
      await configCommand('show');
      assert.strictEqual(process.exitCode, 5);
    });

    test('dashboardCommand catch sets exitCode 5', async () => {
      await dashboardCommand();
      assert.strictEqual(process.exitCode, 5);
    });

    test('nextCommand catch sets exitCode 5', async () => {
      await nextCommand({});
      assert.strictEqual(process.exitCode, 5);
    });

    test('planCommand catch sets exitCode 5', async () => {
      await planCommand({});
      assert.strictEqual(process.exitCode, 5);
    });

    test('progressCommand catch sets exitCode 5', async () => {
      await progressCommand({});
      assert.strictEqual(process.exitCode, 5);
    });

    test('validateCommand catch sets exitCode 5', async () => {
      await validateCommand({});
      assert.strictEqual(process.exitCode, 5);
    });

    test('migrateCommand catch sets exitCode 5', async () => {
      await migrateCommand();
      assert.strictEqual(process.exitCode, 5);
    });

    test('roadmapCommand catch sets exitCode 5', async () => {
      const validRoadmap = path.join(tempDir, 'valid-roadmap.yaml');
      await roadmapCommand({ from: validRoadmap });
      assert.strictEqual(process.exitCode, 5);
    });
  });
});

/**
 * The handler catches now all route through {@link exitCodeFor}, so the mapping it
 * applies is the contract every command's exit code depends on. The in-process cases
 * above only ever drive the generic → 5 path (nothing reachable there raises a
 * conflict, containment or provider error), so without this the classifier's other
 * branches — and the whole point of the refactor — would be unenforced: a change that
 * reverted a handler to a hard-coded `5`, or that re-mapped a provider 401 to 5, would
 * keep every test green.
 */
describe('exitCodeFor classification contract', () => {
  /** An error carrying the `code` the storage layer tags conflict/containment with. */
  function errWithCode(code: string): Error {
    const e = new Error(code) as Error & { code?: string };
    e.code = code;
    return e;
  }

  test('an OCC/lock conflict is Conflict (4)', () => {
    assert.strictEqual(exitCodeFor(errWithCode('ECONFLICT')), ExitCode.Conflict);
  });

  test('a vault-containment refusal is Validation (3), not a crash', () => {
    assert.strictEqual(exitCodeFor(errWithCode('ECONTAINMENT')), ExitCode.Validation);
  });

  test('a provider config error is Usage (2)', () => {
    assert.strictEqual(exitCodeFor(new ProviderError('config', 'bad base url')), ExitCode.Usage);
  });

  test('a provider schema error is Validation (3)', () => {
    assert.strictEqual(exitCodeFor(new ProviderError('schema', 'reply broke the contract')), ExitCode.Validation);
  });

  test('a 401/403 from the provider is a credential Usage error (2), not Unexpected', () => {
    assert.strictEqual(exitCodeFor(new ProviderError('provider', 'unauthorized', 401)), ExitCode.Usage);
    assert.strictEqual(exitCodeFor(new ProviderError('provider', 'forbidden', 403)), ExitCode.Usage);
  });

  test('a 5xx or an unreachable provider stays in the I/O class, Unexpected (5)', () => {
    assert.strictEqual(exitCodeFor(new ProviderError('provider', 'server error', 500)), ExitCode.Unexpected);
    assert.strictEqual(exitCodeFor(new ProviderError('network', 'host unreachable')), ExitCode.Unexpected);
  });

  test('a generic error and a non-error value both fall through to Unexpected (5)', () => {
    assert.strictEqual(exitCodeFor(new Error('boom')), ExitCode.Unexpected);
    assert.strictEqual(exitCodeFor('a string, not an error'), ExitCode.Unexpected);
    assert.strictEqual(exitCodeFor(undefined), ExitCode.Unexpected);
  });
});
