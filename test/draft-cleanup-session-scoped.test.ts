import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { sessionCommand } from '../src/cli/session';
import { saveConfig } from '../src/cli/config';
import { deleteSessionNote, deleteTopicDrafts, getConsumedDraftPaths, getTopicDrafts, recoverDraft, writeDraftCheckpoint, Lock } from '../src/storage';
import { parseFrontmatter, computeFingerprint } from '../src/storage/frontmatter';

/**
 * #565 (P3-02) — draft cleanup is session-scoped and lock-aware.
 *
 * `session end` used to call `deleteTopicDrafts(vaultPath, topicId)`, which
 * re-scanned `.palee/sessions/` at delete time and unlinked every same-topic
 * draft without taking the target's lock. Two consequences: a draft created
 * after the session's Tier-1 scan — a concurrent `session draft` on the same
 * topic — was destroyed although the ending session never recorded it, and the
 * unlink raced a concurrent `atomicWrite` on the same draft mid-rename.
 *
 * The fix passes the ending session's recorded draft list to `deleteTopicDrafts`
 * (only consumed checkpoints are deleted) and takes each target's lock before
 * the unlink, yielding like `clearActiveSession` when a live writer holds it.
 *
 * The deciding predicates are pinned at two levels: `deleteTopicDrafts` must
 * delete only the caller-supplied consumed list (removing the scoping param or
 * ignoring it deletes the untouched same-topic draft below), and `session end`
 * must leave a draft that appeared after its scan — and a draft whose target
 * lock is held — in place.
 */
describe('Draft cleanup session scoping and lock awareness (#565 P3-02)', () => {
  let tempDir: string;
  let vaultDir: string;
  let prevConfigDir: string | undefined;

  before(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'palee-draft-scoped-'));
    vaultDir = path.join(tempDir, 'vault');
    fs.mkdirSync(vaultDir, { recursive: true });

    prevConfigDir = process.env.PALEE_CONFIG_DIR;
    process.env.PALEE_CONFIG_DIR = tempDir;
    saveConfig({ vaultPath: vaultDir });

    // `session` resolves an explicit `--topic` against the vault, so every id the
    // actions below pass has to be a real adopted note.
    for (const id of ['T-scoped', 'T-race', 'T-locky']) {
      seedTopic(id);
    }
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
    const paleeDir = path.join(vaultDir, '.palee');
    if (fs.existsSync(paleeDir)) {
      fs.rmSync(paleeDir, { recursive: true, force: true });
    }
    fs.mkdirSync(paleeDir, { recursive: true });
  });

  /** Writes one minimal adopted topic note into the fixture vault. */
  function seedTopic(id: string): void {
    fs.writeFileSync(
      path.join(vaultDir, `${id}.md`),
      [
        '---',
        'palee_schema: 1',
        `palee_id: ${id}`,
        `title: ${id}`,
        'depends_on: []',
        'topic_mastery: 0',
        '---',
        '',
        `# ${id}`,
        '',
      ].join('\n'),
      'utf8'
    );
  }

  /** Absolute path of a draft checkpoint file with the supplied id. */
  function draftPath(draftId: string): string {
    return path.join(vaultDir, '.palee', 'sessions', `${draftId}.md`);
  }

  /** Writes one draft checkpoint file, returning its absolute path. */
  function writeDraft(draftId: string, topicId: string, startedAt: string): string {
    const target = draftPath(draftId);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(
      target,
      `---\npalee_schema: 1\nsession_id: ${draftId}\ntopic_id: ${topicId}\nstarted_at: "${startedAt}"\nended_at: null\nstatus: draft\n---\n# Draft Session: ${draftId}\n\nDraft body\n`,
      'utf8'
    );
    return target;
  }

  function minutesAgo(minutes: number): string {
    return new Date(Date.now() - minutes * 60 * 1000).toISOString();
  }

  /** Confirmed session notes currently in `.palee/sessions/` (drafts excluded). */
  function completedSessionPaths(): string[] {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    if (!fs.existsSync(sessionsDir)) return [];
    return fs
      .readdirSync(sessionsDir)
      .sort()
      .filter((f) => f.startsWith('S-') && !f.startsWith('DRAFT-S-') && f.endsWith('.md'))
      .map((f) => path.join(sessionsDir, f));
  }

  test('deleteTopicDrafts deletes only the drafts the caller marks consumed', () => {
    const consumed = writeDraft('DRAFT-S-aaaa0001', 'T-scoped', minutesAgo(30));
    const untouchedSameTopic = writeDraft('DRAFT-S-bbbb0002', 'T-scoped', minutesAgo(20));
    const otherTopic = writeDraft('DRAFT-S-cccc0003', 'T-scoped-not', minutesAgo(30));

    const result = deleteTopicDrafts(vaultDir, 'T-scoped', [consumed]);

    assert.deepStrictEqual(result.errors, []);
    assert.deepStrictEqual(result.deleted, [consumed]);
    assert.strictEqual(fs.existsSync(consumed), false);
    // The deciding assertions: a same-topic draft outside the consumed list, and a
    // draft of another topic, both survive. Reverting `deleteTopicDrafts` to the
    // historical re-scan (ignoring the list, deleting every same-topic draft)
    // deletes `untouchedSameTopic` and fails here.
    assert.strictEqual(fs.existsSync(untouchedSameTopic), true, 'a same-topic draft outside the consumed list must survive');
    assert.strictEqual(fs.existsSync(otherTopic), true, 'a different-topic draft must survive');
  });

  test('deleteTopicDrafts counts an already-gone listed draft as deleted, not an error', () => {
    const survivor = writeDraft('DRAFT-S-jjjj0014', 'T-scoped', minutesAgo(10));
    const gone = draftPath('DRAFT-S-kkkk0015');
    assert.strictEqual(fs.existsSync(gone), false, 'the listed draft is absent before cleanup');

    const result = deleteTopicDrafts(vaultDir, 'T-scoped', [survivor, gone]);

    // The deciding assertion: a draft someone else already removed is the goal
    // state, not a cleanup failure. Reverting the read-side ENOENT branch files
    // it under `errors` and fails here.
    assert.deepStrictEqual(result.errors, [], 'a vanished draft is not a cleanup failure');
    assert.deepStrictEqual(result.deleted, [survivor, gone].sort(), 'both listed drafts are accounted for as deleted');
    assert.strictEqual(fs.existsSync(survivor), false, 'the draft still present is deleted');
    assert.strictEqual(fs.existsSync(gone), false);
  });

  test('deleteSessionNote yields a draft whose target lock a live process holds', async () => {
    const draft = writeDraft('DRAFT-S-dddd0004', 'T-scoped', minutesAgo(10));
    const lock = new Lock(vaultDir, draft);
    try {
      await lock.acquire();
      const deleted = deleteSessionNote(vaultDir, draft);
      // The deciding assertions: while a live lock is held the unlink is skipped
      // and reported as not-deleted. Removing the lock from `deleteSessionNote`
      // lets the unlink through and fails here.
      assert.strictEqual(deleted, false, 'a locked target must be reported as not-deleted');
      assert.strictEqual(fs.existsSync(draft), true, 'a locked draft must survive the unlink');
    } finally {
      lock.release();
    }
    // Once released, the same unlink succeeds.
    assert.strictEqual(deleteSessionNote(vaultDir, draft), true);
    assert.strictEqual(fs.existsSync(draft), false);
  });

  test('recoverDraft reports a discard skipped by the target lock', async () => {
    const draft = writeDraft('DRAFT-S-gggg0011', 'T-scoped', minutesAgo(10));

    const lock = new Lock(vaultDir, draft);
    try {
      await lock.acquire();
      // The deciding assertion: the discard could not take the target's lock,
      // so the choice is reported as not applied. The pre-fix `recoverDraft`
      // resolved void here, and the interactive flow would start a session on
      // top of a draft the user asked to discard.
      assert.strictEqual(await recoverDraft(vaultDir, draft, 'discard'), false);
      assert.strictEqual(fs.existsSync(draft), true, 'a locked draft must survive a skipped discard');
    } finally {
      lock.release();
    }
    // Once the holder is done, the same discard applies.
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'discard'), true);
    assert.strictEqual(fs.existsSync(draft), false);
  });

  test('recoverDraft reports deliberate keeps and a save skipped by the lock', async () => {
    const kept = writeDraft('DRAFT-S-hhhh0012', 'T-scoped', minutesAgo(10));
    assert.strictEqual(await recoverDraft(vaultDir, kept, 'ignore'), true);
    assert.strictEqual(await recoverDraft(vaultDir, kept, 'resume'), true);
    assert.strictEqual(fs.existsSync(kept), true, 'ignore and resume keep the draft by choice');

    const saved = writeDraft('DRAFT-S-iiii0013', 'T-scoped', minutesAgo(10));
    const lock = new Lock(vaultDir, saved);
    try {
      await lock.acquire();
      // The save itself lands (the session note is written before the draft is
      // retired), but the retiring unlink is skipped while the lock is held.
      assert.strictEqual(await recoverDraft(vaultDir, saved, 'save'), false);
      assert.strictEqual(fs.existsSync(saved), true, 'a locked draft must survive a skipped retirement');
    } finally {
      lock.release();
    }
    // The retry is recognized as already saved (#328) and retires the draft.
    assert.strictEqual(await recoverDraft(vaultDir, saved, 'save'), true);
    assert.strictEqual(fs.existsSync(saved), false);
  });

  test('session end deletes exactly the drafts its note records; a draft created after the scan survives', async () => {
    const consumedEarly = writeDraft('DRAFT-S-11110005', 'T-race', minutesAgo(10));
    const consumedLate = writeDraft('DRAFT-S-22220006', 'T-race', minutesAgo(5));

    // Inject a same-topic draft at the moment the session note is renamed into
    // place: after the end handler's Tier-1 scan (which therefore never recorded
    // it) and before cleanup runs. `fs` is the fault-injection surface the suite
    // already uses; the injection must ride the first confirmed-session rename,
    // which in this flow is `writeSessionNote`'s `atomicWrite`.
    const injectedId = 'DRAFT-S-33330007';
    const injectedPath = draftPath(injectedId);
    const realRenameSync = fs.renameSync;
    const realWriteFileSync = fs.writeFileSync;
    let injected = false;
    (fs as unknown as { renameSync: (src: string, dest: string) => void }).renameSync = (src: string, dest: string) => {
      realRenameSync(src, dest);
      const base = path.basename(dest);
      if (!injected && base.startsWith('S-') && base.endsWith('.md') && dest.includes(path.join('.palee', 'sessions'))) {
        injected = true;
        realWriteFileSync(
          injectedPath,
          `---\npalee_schema: 1\nsession_id: ${injectedId}\ntopic_id: T-race\nstarted_at: "${minutesAgo(1)}"\nended_at: null\nstatus: draft\n---\n# Draft Session: ${injectedId}\n\nConcurrent draft body\n`,
          'utf8'
        );
      }
    };

    try {
      await sessionCommand('end', { topic: 'T-race' });
    } finally {
      fs.renameSync = realRenameSync;
    }

    assert.strictEqual(injected, true, 'the injection must have fired on the session-note rename');
    assert.deepStrictEqual(completedSessionPaths().length, 1, 'the end writes one confirmed session');

    const notePath = completedSessionPaths()[0];
    assert.ok(notePath !== undefined);
    const noteBody = parseFrontmatter(fs.readFileSync(notePath, 'utf8')).body;
    assert.ok(noteBody.includes(`Draft checkpoint: ${path.basename(consumedEarly)}`), 'the note records the scanned draft');
    assert.ok(noteBody.includes(`Draft checkpoint: ${path.basename(consumedLate)}`), 'the note records the scanned draft');
    assert.ok(!noteBody.includes(`Draft checkpoint: ${injectedId}.md`), 'the note never records the post-scan draft');

    // The deciding assertion: cleanup deletes the two drafts the session consumed,
    // and leaves the post-scan draft — which a concurrent `session draft` holds —
    // for the session that owns it. Reverting session.ts to the historical
    // `deleteTopicDrafts(vaultPath, topicId)` re-scan deletes it and fails here.
    assert.strictEqual(fs.existsSync(consumedEarly), false);
    assert.strictEqual(fs.existsSync(consumedLate), false);
    assert.strictEqual(fs.existsSync(injectedPath), true, 'a draft created after the session scan must survive cleanup');
  });

  test('cleanup preserves a same-path checkpoint refreshed after the scan', async () => {
    const unchanged = writeDraft('DRAFT-S-abcd0016', 'T-scoped', minutesAgo(10));
    const refreshed = writeDraft('DRAFT-S-abcd0017', 'T-scoped', minutesAgo(5));
    const scanned = getTopicDrafts(vaultDir, 'T-scoped');
    const fingerprints = new Map(scanned.map((draft) => [draft.path, draft.fingerprint]));

    await writeDraftCheckpoint(vaultDir, 'DRAFT-S-abcd0017', {
      topic_id: 'T-scoped',
      started_at: minutesAgo(1),
    }, 'Notes written after the scan');
    const refreshedContent = fs.readFileSync(refreshed, 'utf8');
    const result = deleteTopicDrafts(vaultDir, 'T-scoped', scanned.map((draft) => draft.path), fingerprints);

    assert.deepStrictEqual(result.errors, []);
    assert.deepStrictEqual(result.deleted, [unchanged]);
    assert.strictEqual(fs.existsSync(unchanged), false);
    assert.strictEqual(fs.readFileSync(refreshed, 'utf8'), refreshedContent);
    // A stale fingerprint must not authorize the unlink: the file on disk is the
    // refreshed revision, and the caller's snapshot names a different one. (The
    // assertion this replaces targeted an already-deleted path, so it passed for any
    // fingerprint value and pinned nothing.)
    let staleReason: 'locked' | 'fingerprint_mismatch' | null = null;
    assert.strictEqual(
      deleteSessionNote(vaultDir, refreshed, fingerprints.get(refreshed), (reason) => {
        staleReason = reason;
      }),
      false,
      'a stale fingerprint must not authorize the unlink'
    );
    assert.strictEqual(staleReason, 'fingerprint_mismatch');
    assert.strictEqual(fs.readFileSync(refreshed, 'utf8'), refreshedContent, 'the refreshed draft survives');
  });

  test('cleanup checks the fingerprint after acquiring the target lock', () => {
    const draft = writeDraft('DRAFT-S-abcd0018', 'T-scoped', minutesAgo(10));
    const content = fs.readFileSync(draft, 'utf8');
    const fingerprint = computeFingerprint(content);
    const refreshedContent = content
      .replace('topic_id: T-scoped', 'topic_id: T-race')
      .replace('Draft body', 'Refreshed before lock acquisition');
    const acquireSync = Lock.prototype.acquireSync;
    let refreshed = false;
    Lock.prototype.acquireSync = function () {
      fs.writeFileSync(draft, refreshedContent);
      refreshed = true;
      acquireSync.call(this);
    };

    try {
      const result = deleteTopicDrafts(vaultDir, 'T-scoped', [draft], new Map([[draft, fingerprint]]));
      // The deciding assertion: the refresh is detected and named, not merely left
      // undeleted. A caller that infers "locked" from absence would tell the learner
      // to hunt for a process that does not exist.
      assert.deepStrictEqual(result.deleted, []);
      assert.deepStrictEqual(result.errors, []);
      assert.deepStrictEqual(result.retained, [{ path: draft, reason: 'fingerprint_mismatch' }]);
    } finally {
      Lock.prototype.acquireSync = acquireSync;
    }
    assert.strictEqual(refreshed, true);
    assert.strictEqual(fs.readFileSync(draft, 'utf8'), refreshedContent);
    const lock = new Lock(vaultDir, draft);
    lock.acquireSync();
    lock.release();
  });

  test('a supplied fingerprint map never authorizes a path without a snapshot', () => {
    const draft = writeDraft('DRAFT-S-abcd0019', 'T-scoped', minutesAgo(10));
    const content = fs.readFileSync(draft, 'utf8');
    const result = deleteTopicDrafts(vaultDir, 'T-scoped', [draft], new Map());

    assert.deepStrictEqual(result.deleted, []);
    assert.deepStrictEqual(result.errors, []);
    // Reported as retained-unverified: the caller learns the path was skipped, not
    // that cleanup succeeded.
    assert.deepStrictEqual(result.retained, [{ path: draft, reason: 'unverified' }]);
    assert.strictEqual(fs.readFileSync(draft, 'utf8'), content);
  });

  const refreshCases = [
    // Same topic, new bytes: this case must survive on the fingerprint guard, and
    // dies if `deleteSessionNote` stops checking it.
    { refreshedTopicId: 'T-race', label: 'refreshed in place' },
    // Topic rewritten after the scan: this one survives on the topic guard instead.
    // Naming the cases separately keeps the second from reading as fingerprint
    // coverage it never provided.
    { refreshedTopicId: 'T-scoped', label: 'whose topic changed after the scan' },
  ] as const;
  for (const { refreshedTopicId, label } of refreshCases) {
    test(`session end preserves a scanned checkpoint ${label}`, async () => {
      const draft = writeDraft('DRAFT-S-abcd0020', 'T-race', minutesAgo(10));
      const content = fs.readFileSync(draft, 'utf8');
      const refreshedContent = content
        .replace('topic_id: T-race', `topic_id: ${refreshedTopicId}`)
        .replace('Draft body', 'New checkpoint notes');
      const renameSync = fs.renameSync;
      let refreshed = false;
      fs.renameSync = (src, dest) => {
        renameSync(src, dest);
        if (!refreshed && path.basename(String(dest)).startsWith('S-') && String(dest).endsWith('.md')) {
          refreshed = true;
          const lock = new Lock(vaultDir, draft);
          lock.acquireSync();
          try {
            fs.writeFileSync(draft, refreshedContent);
          } finally {
            lock.release();
          }
        }
      };

      try {
        await sessionCommand('end', { topic: 'T-race' });
      } finally {
        fs.renameSync = renameSync;
      }
      assert.strictEqual(refreshed, true);
      assert.strictEqual(fs.existsSync(draft), true, 'a refreshed checkpoint must survive cleanup');
      assert.strictEqual(fs.readFileSync(draft, 'utf8'), refreshedContent);
      assert.strictEqual(process.exitCode, undefined);
      const [sessionPath] = completedSessionPaths();
      assert.ok(sessionPath !== undefined);
      assert.ok(fs.readFileSync(sessionPath, 'utf8').includes(`Draft checkpoint: ${path.basename(draft)}`));
    });
  }

  test('session end leaves a scanned draft in place while its target lock is held', async () => {
    const unlocked = writeDraft('DRAFT-S-eeee0008', 'T-locky', minutesAgo(10));
    const locked = writeDraft('DRAFT-S-ffff0009', 'T-locky', minutesAgo(5));

    const lock = new Lock(vaultDir, locked);
    try {
      await lock.acquire();
      await sessionCommand('end', { topic: 'T-locky' });

      assert.strictEqual(fs.existsSync(unlocked), false, 'the unlocked draft is consumed as recorded');
      // The deciding assertion: the locked draft is yielded, not deleted. Removing
      // the target lock from `deleteSessionNote` unlinks it and fails here.
      assert.strictEqual(fs.existsSync(locked), true, 'a draft whose target lock is held must survive cleanup');
      // The yield is not a cleanup failure: the session still ends cleanly.
      assert.strictEqual(process.exitCode, undefined);
    } finally {
      lock.release();
    }

    // The session note was written before cleanup, so both scanned drafts stay
    // recorded as consumed markers there — the yield retires the file only.
    const notePath = completedSessionPaths()[0];
    assert.ok(notePath !== undefined);
    const noteBody = parseFrontmatter(fs.readFileSync(notePath, 'utf8')).body;
    assert.ok(noteBody.includes(`Draft checkpoint: ${path.basename(unlocked)}`));
    assert.ok(noteBody.includes(`Draft checkpoint: ${path.basename(locked)}`));
  });

  test('recoverDraft save preserves a draft refreshed after the snapshot read', async () => {
    const draft = writeDraft('DRAFT-S-jjjj0014', 'T-scoped', minutesAgo(10));
    const originalContent = fs.readFileSync(draft, 'utf8');
    const refreshedContent = originalContent.replace('Draft body', 'Refreshed draft body');

    const renameSync = fs.renameSync;
    let refreshed = false;
    fs.renameSync = (src, dest) => {
      renameSync(src, dest);
      if (!refreshed && path.basename(String(dest)).startsWith('S-') && String(dest).endsWith('.md')) {
        refreshed = true;
        const lock = new Lock(vaultDir, draft);
        lock.acquireSync();
        try {
          fs.writeFileSync(draft, refreshedContent);
        } finally {
          lock.release();
        }
      }
    };

    try {
      let skipReason: string | undefined;
      assert.strictEqual(
        await recoverDraft(vaultDir, draft, 'save', (reason) => {
          skipReason = reason;
        }),
        false
      );
      assert.strictEqual(skipReason, 'fingerprint_mismatch');
    } finally {
      fs.renameSync = renameSync;
    }
    assert.strictEqual(refreshed, true);
    assert.strictEqual(fs.existsSync(draft), true, 'a refreshed draft must survive save retirement');
    assert.strictEqual(fs.readFileSync(draft, 'utf8'), refreshedContent);
    const [sessionPath] = completedSessionPaths();
    assert.ok(sessionPath !== undefined);
    assert.ok(fs.readFileSync(sessionPath, 'utf8').includes('Draft body'));
  });

  test('recoverDraft reports locked when a held target lock skips retirement', async () => {
    const draft = writeDraft('DRAFT-S-oooo0018', 'T-scoped', minutesAgo(10));
    const lock = new Lock(vaultDir, draft);
    let skipReason: string | undefined;
    try {
      await lock.acquire();
      assert.strictEqual(
        await recoverDraft(vaultDir, draft, 'save', (reason) => {
          skipReason = reason;
        }),
        false
      );
    } finally {
      lock.release();
    }
    assert.strictEqual(skipReason, 'locked');
  });

  test('session start --interactive reports fingerprint mismatch separately from lock contention', async () => {
    const draft = writeDraft('DRAFT-S-rrrr0021', 'T-scoped', minutesAgo(10));
    const originalContent = fs.readFileSync(draft, 'utf8');
    const refreshedContent = originalContent.replace('Draft body', 'Refreshed during interactive save');

    const realCreateInterface = readline.createInterface;
    const realRenameSync = fs.renameSync;
    const realConsoleError = console.error;
    const errors: string[] = [];

    const inputStream = new PassThrough();
    inputStream.write('s\n');

    readline.createInterface = (() => realCreateInterface({ input: inputStream, output: new PassThrough() })) as typeof readline.createInterface;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    };
    let refreshed = false;
    fs.renameSync = (src, dest) => {
      realRenameSync(src, dest);
      if (!refreshed && path.basename(String(dest)).startsWith('S-') && String(dest).endsWith('.md')) {
        refreshed = true;
        fs.writeFileSync(draft, refreshedContent, 'utf8');
      }
    };

    try {
      await sessionCommand('start', { interactive: true, json: true, topic: 'T-scoped' });
    } finally {
      readline.createInterface = realCreateInterface;
      fs.renameSync = realRenameSync;
      console.error = realConsoleError;
      inputStream.end();
    }

    assert.strictEqual(process.exitCode, 2);
    const errText = errors.join('\n');
    assert.match(errText, /a draft changed during save and was kept on disk/);
    assert.doesNotMatch(errText, /a locked draft was left for its holder/);
    assert.doesNotMatch(errText, /stdin closed/);
    assert.strictEqual(fs.readFileSync(draft, 'utf8'), refreshedContent);
  });

  test('session start --interactive does not report stdin closed on fingerprint mismatch when piped EOF follows the answer', async () => {
    const draft = writeDraft('DRAFT-S-tttt0023', 'T-scoped', minutesAgo(10));
    const originalContent = fs.readFileSync(draft, 'utf8');
    const refreshedContent = originalContent.replace('Draft body', 'Refreshed before EOF completes save');

    const realCreateInterface = readline.createInterface;
    const realRenameSync = fs.renameSync;
    const realConsoleError = console.error;
    const errors: string[] = [];

    const inputStream = new PassThrough();
    inputStream.write('s\n');
    inputStream.end();

    readline.createInterface = (() => realCreateInterface({ input: inputStream, output: new PassThrough() })) as typeof readline.createInterface;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    };
    let refreshed = false;
    fs.renameSync = (src, dest) => {
      realRenameSync(src, dest);
      if (!refreshed && path.basename(String(dest)).startsWith('S-') && String(dest).endsWith('.md')) {
        refreshed = true;
        fs.writeFileSync(draft, refreshedContent, 'utf8');
      }
    };

    try {
      await sessionCommand('start', { interactive: true, topic: 'T-scoped' });
    } finally {
      readline.createInterface = realCreateInterface;
      fs.renameSync = realRenameSync;
      console.error = realConsoleError;
    }

    assert.strictEqual(process.exitCode, 2);
    const errText = errors.join('\n');
    assert.match(errText, /a draft changed during save and was kept on disk/);
    assert.doesNotMatch(errText, /a locked draft was left for its holder/);
    assert.doesNotMatch(errText, /stdin closed/);
    assert.strictEqual(fs.existsSync(path.join(vaultDir, '.palee', 'active-session.md')), false);
    assert.strictEqual(fs.readFileSync(draft, 'utf8'), refreshedContent);
  });

  test('recoverDraft save checks fingerprint under the writer target lock before retiring', async () => {
    const draft = writeDraft('DRAFT-S-uuuu0024', 'T-scoped', minutesAgo(10));
    const originalContent = fs.readFileSync(draft, 'utf8');
    const refreshedContent = originalContent.replace('Draft body', 'Refreshed right before target lock');

    const realAcquireSync = Lock.prototype.acquireSync;
    const realReadFileSync = fs.readFileSync;
    let lockedTargetPath: string | undefined;
    let refreshedBeforeLock = false;
    let verifiedLockHeldDuringFingerprintRead = false;
    Lock.prototype.acquireSync = function (this: Lock) {
      const target = (this as unknown as { targetPath?: string }).targetPath;
      if (!refreshedBeforeLock && String(target ?? '').includes('DRAFT-S-uuuu0024')) {
        refreshedBeforeLock = true;
        lockedTargetPath = target;
        fs.writeFileSync(draft, refreshedContent, 'utf8');
      }
      return realAcquireSync.call(this);
    };
    (fs as unknown as { readFileSync: typeof fs.readFileSync }).readFileSync = ((
      target: fs.PathOrFileDescriptor,
      ...rest: unknown[]
    ) => {
      if (
        refreshedBeforeLock &&
        !verifiedLockHeldDuringFingerprintRead &&
        path.resolve(String(target)) === fs.realpathSync(draft)
      ) {
        verifiedLockHeldDuringFingerprintRead = true;
        const probeLock = new Lock(vaultDir, draft);
        assert.throws(
          () => realAcquireSync.call(probeLock),
          /Lock conflict/,
          'writer target lock must be held while checking the draft fingerprint'
        );
      }
      return (realReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof fs.readFileSync;

    let skipReason: string | undefined;
    try {
      const resolved = await recoverDraft(vaultDir, draft, 'save', (reason) => {
        skipReason = reason;
      });
      assert.strictEqual(resolved, false);
    } finally {
      Lock.prototype.acquireSync = realAcquireSync;
      fs.readFileSync = realReadFileSync;
    }

    assert.strictEqual(refreshedBeforeLock, true);
    assert.strictEqual(verifiedLockHeldDuringFingerprintRead, true);
    assert.strictEqual(lockedTargetPath, fs.realpathSync(draft));
    assert.strictEqual(skipReason, 'fingerprint_mismatch');
    assert.strictEqual(fs.readFileSync(draft, 'utf8'), refreshedContent);
    // Lock must be released when skipped so a subsequent writer lock succeeds immediately.
    const writerLock = new Lock(vaultDir, draft);
    writerLock.acquireSync();
    writerLock.release();
  });

  test('recoverDraft save retry writes updated notes when the draft changed after a lock-blocked save', async () => {
    const draft = writeDraft('DRAFT-S-kkkk0015', 'T-scoped', minutesAgo(10));
    const lock = new Lock(vaultDir, draft);
    try {
      await lock.acquire();
      assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), false);
    } finally {
      lock.release();
    }
    assert.strictEqual(completedSessionPaths().length, 1);

    const updatedContent = fs.readFileSync(draft, 'utf8').replace('Draft body', 'Updated draft body after lock');
    fs.writeFileSync(draft, updatedContent, 'utf8');

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the updated draft must be retired after saving');
    const sessions = completedSessionPaths();
    assert.strictEqual(sessions.length, 2, 'updated notes must be saved as a new session instead of matching the old snapshot');
    assert.ok(sessions.some((p) => fs.readFileSync(p, 'utf8').includes('Updated draft body after lock')));
  });

  test('recoverDraft save retry writes updated notes on a heading-only refresh', async () => {
    const draft = writeDraft('DRAFT-S-pppp0019', 'T-scoped', minutesAgo(10));
    const lock = new Lock(vaultDir, draft);
    try {
      await lock.acquire();
      assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), false);
    } finally {
      lock.release();
    }
    assert.strictEqual(completedSessionPaths().length, 1);

    const refreshedWithHeading = fs
      .readFileSync(draft, 'utf8')
      .replace('# Draft Session: DRAFT-S-pppp0019', '# Session: Added user heading\n# Draft Session: DRAFT-S-pppp0019');
    fs.writeFileSync(draft, refreshedWithHeading, 'utf8');

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the refreshed draft must be retired after saving');
    const sessions = completedSessionPaths();
    assert.strictEqual(sessions.length, 2, 'a heading-only refresh must not match the earlier snapshot');
    assert.ok(sessions.some((p) => fs.readFileSync(p, 'utf8').includes('# Session: Added user heading')));
  });

  test('recoverDraft save retry reuses the existing session when unchanged, even with a user-authored # Session: heading', async () => {
    const draft = writeDraft('DRAFT-S-qqqq0020', 'T-scoped', minutesAgo(10));
    const withUserHeading = fs
      .readFileSync(draft, 'utf8')
      .replace('# Draft Session: DRAFT-S-qqqq0020', '# Session: User heading\n# Draft Session: DRAFT-S-qqqq0020');
    fs.writeFileSync(draft, withUserHeading, 'utf8');

    const lock = new Lock(vaultDir, draft);
    try {
      await lock.acquire();
      assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), false);
    } finally {
      lock.release();
    }
    const firstSessions = completedSessionPaths();
    assert.strictEqual(firstSessions.length, 1);

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false);
    assert.deepStrictEqual(completedSessionPaths(), firstSessions, 'unchanged retry must remain idempotent');
  });

  test('recoverDraft save retry writes a new session on a metadata-only started_at refresh', async () => {
    const oldStartedAt = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const newStartedAt = new Date(Date.now() - (10 * 60 - 20) * 1000).toISOString();
    const draft = await writeDraftCheckpoint(
      vaultDir,
      'DRAFT-S-ssss0022',
      { topic_id: 'T-scoped', started_at: oldStartedAt },
      'Metadata refresh body'
    );

    const lock = new Lock(vaultDir, draft);
    try {
      await lock.acquire();
      assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), false);
    } finally {
      lock.release();
    }
    const firstSessions = completedSessionPaths();
    assert.strictEqual(firstSessions.length, 1);

    // Refresh only `started_at` within the ±60s tolerance window, keeping the body identical.
    await writeDraftCheckpoint(
      vaultDir,
      'DRAFT-S-ssss0022',
      { topic_id: 'T-scoped', started_at: newStartedAt },
      'Metadata refresh body'
    );

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the refreshed draft must be retired after saving');
    const sessions = completedSessionPaths();
    assert.strictEqual(sessions.length, 2, 'a metadata-only started_at refresh must not reuse the earlier session');
    const newSessionPath = sessions.find((p) => !firstSessions.includes(p));
    assert.ok(newSessionPath !== undefined);
    const { frontmatter } = parseFrontmatter(fs.readFileSync(newSessionPath, 'utf8'));
    assert.strictEqual(frontmatter?.started_at, newStartedAt);
  });

  test('getConsumedDraftPaths matches versioned fingerprints and stays conservative on legacy markers', async () => {
    const draft = writeDraft('DRAFT-S-mmmm0016', 'T-scoped', minutesAgo(10));
    const lock = new Lock(vaultDir, draft);
    try {
      await lock.acquire();
      await sessionCommand('end', { topic: 'T-scoped' });
    } finally {
      lock.release();
    }

    const beforeRefresh = getTopicDrafts(vaultDir, 'T-scoped');
    assert.strictEqual(getConsumedDraftPaths(vaultDir, beforeRefresh).has(draft), true);

    const refreshedContent = fs.readFileSync(draft, 'utf8').replace('Draft body', 'Refreshed at same path');
    fs.writeFileSync(draft, refreshedContent, 'utf8');
    const afterRefresh = getTopicDrafts(vaultDir, 'T-scoped');
    assert.strictEqual(
      getConsumedDraftPaths(vaultDir, afterRefresh).has(draft),
      false,
      'a checkpoint refreshed at the same path must not be treated as already consumed'
    );

    const legacyDraft = writeDraft('DRAFT-S-nnnn0017', 'T-scoped', minutesAgo(8));
    const legacySession = path.join(vaultDir, '.palee', 'sessions', 'S-20260101T000000-00000001.md');
    fs.writeFileSync(
      legacySession,
      `---\npalee_schema: 1\nsession_id: S-20260101T000000-00000001\ntopic_id: T-scoped\nstarted_at: "${minutesAgo(8)}"\nended_at: "${minutesAgo(7)}"\nduration_minutes: 1\nstatus: completed\n---\n# Session: S-20260101T000000-00000001\n\nDraft checkpoint: ${path.basename(legacyDraft)}\n`,
      'utf8'
    );
    const legacyRecords = getTopicDrafts(vaultDir, 'T-scoped').filter((d) => d.path === legacyDraft);
    assert.strictEqual(
      getConsumedDraftPaths(vaultDir, legacyRecords).has(legacyDraft),
      true,
      'legacy path-only markers without a fingerprint remain conservatively consumed'
    );
  });

  test('save records the versioned checkpoint marker its retry matches on', async () => {
    const draft = writeDraft('DRAFT-S-uuuu0052', 'T-scoped', minutesAgo(10));
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);

    const [sessionPath] = completedSessionPaths();
    assert.ok(sessionPath !== undefined);
    const { body } = parseFrontmatter(fs.readFileSync(sessionPath, 'utf8'));
    // The deciding assertion: the writer must emit the marker the retry looks for.
    // Without it a save still "succeeds" for every unit test (the legacy body match
    // covers it), and only an e2e retry notices the missing revision.
    assert.ok(
      body.includes(`Draft checkpoint: ${path.basename(draft)} [fingerprint: ${fingerprint}]`),
      'the saved note must record the exact revision it consumed'
    );
  });

  test('deleteTopicDrafts retains a listed completed note instead of unlinking it', () => {
    const sessionPath = writeCompletedNote(
      'S-20260101T000000-00000060.md',
      'S-20260101T000000-00000060',
      'Completed learning session for T-scoped.',
      minutesAgo(10)
    );
    const content = fs.readFileSync(sessionPath, 'utf8');

    const result = deleteTopicDrafts(vaultDir, 'T-scoped', [sessionPath]);

    // The deciding assertion: a caller-supplied path is not trusted to be a draft.
    // The historical re-scan got this guard from its DRAFT-S-*.md filter; an
    // allow-list bypasses that filter, so the note would otherwise be unlinked.
    assert.deepStrictEqual(result.deleted, []);
    assert.deepStrictEqual(result.retained, [{ path: sessionPath, reason: 'not_a_draft' }]);
    assert.strictEqual(fs.readFileSync(sessionPath, 'utf8'), content, 'a completed note is never unlinked');
  });

  test('Save retry writes a new session when a legacy note body differs', async () => {
    const draft = writeDraft('DRAFT-S-eeee0080', 'T-scoped', minutesAgo(10));
    const draftParsed = parseFrontmatter(fs.readFileSync(draft, 'utf8'));
    const draftBody = draftParsed.body.trim();
    // Markerless note for the same draft, with every identity signal except the body
    // matching: same heading, same recorded start. Body equality is the only revision
    // proof a legacy note carries.
    writeCompletedNote(
      'S-20260101T000000-00000081.md',
      'S-20260101T000000-00000081',
      `${draftBody}\n\nolder notes`,
      String(draftParsed.frontmatter?.started_at ?? minutesAgo(10))
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is stored in the new session');
    // The deciding assertion: a different body cannot be shown to be the revision the
    // note saved, so the retry stores the current one instead of retiring it.
    assert.strictEqual(
      completedSessionPaths().length,
      before.length + 1,
      'a legacy note with a different body must not absorb the draft'
    );
  });

  test('Save retry reuses a legacy note when the draft start is unreadable', async () => {
    // The draft is created unreadable-start first, and the note is written after it —
    // the order a crashed save leaves behind, which is the only proof a legacy note
    // can offer here.
    const draft = writeDraft('DRAFT-S-mmmm0061', 'T-scoped', 'not-a-date');
    const draftBody = parseFrontmatter(fs.readFileSync(draft, 'utf8')).body.trim();
    const notePath = writeCompletedNote(
      'S-20260101T000000-00000062.md',
      'S-20260101T000000-00000062',
      draftBody,
      // The instant an earlier pass derived for this draft: the note it wrote is what
      // a retry has to recognise.
      new Date(Date.now() - 5000).toISOString()
    );
    // Make the write order unambiguous rather than trusting filesystem timestamp
    // granularity for two writes in the same millisecond.
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(notePath, later, later);

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is retired');
    // The deciding assertion: a start derived from "now" is not stable across runs,
    // so the legacy match falls back to write order instead of demanding an exact
    // instant no earlier pass could have written.
    assert.deepStrictEqual(completedSessionPaths(), before, 'the legacy note is reused');
  });

  test('Save retry does not retire a refreshed draft against a legacy note', async () => {
    const draft = writeDraft('DRAFT-S-mmmm0063', 'T-scoped', 'not-a-date');
    const draftBody = parseFrontmatter(fs.readFileSync(draft, 'utf8')).body.trim();
    writeCompletedNote(
      'S-20260101T000000-00000064.md',
      'S-20260101T000000-00000064',
      draftBody,
      new Date(Date.now() - 5000).toISOString()
    );
    // A metadata-only refresh after the note: the body and the unreadable start both
    // stay as they were, so only the write order can distinguish this from an
    // unchanged retry.
    fs.writeFileSync(draft, fs.readFileSync(draft, 'utf8').replace('ended_at: null', 'ended_at: null\nreview_note: touched'), 'utf8');
    const newer = new Date(Date.now() + 5000);
    fs.utimesSync(draft, newer, newer);

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the refreshed draft is stored in the new session');
    // The deciding assertion: without write-order proof the note cannot have saved
    // this revision, so the retry writes a session instead of retiring the refresh.
    assert.strictEqual(
      completedSessionPaths().length,
      before.length + 1,
      'a refreshed draft must not be retired against a note that predates it'
    );
  });

  test('recoverDraft save keeps the notes a lock-blocked session end never copied', async () => {
    const first = writeDraft('DRAFT-S-vvvv0025', 'T-scoped', minutesAgo(10));
    const second = writeDraft('DRAFT-S-wwww0026', 'T-scoped', minutesAgo(5));
    const lock = new Lock(vaultDir, first);
    try {
      await lock.acquire();
      await sessionCommand('end', { topic: 'T-scoped' });
    } finally {
      lock.release();
    }

    const afterEnd = completedSessionPaths();
    assert.strictEqual(afterEnd.length, 1);
    assert.strictEqual(fs.existsSync(first), true, 'locked draft survives session end');
    assert.strictEqual(fs.existsSync(second), false, 'unlocked draft is consumed and retired');

    // The end note records `first` as consumed but never copies its notes, so
    // answering "Save as session" must store them. Reusing that note would delete
    // the learner's writing while reporting success (#565 review).
    assert.strictEqual(await recoverDraft(vaultDir, first, 'save'), true);
    assert.strictEqual(fs.existsSync(first), false, 'Save retires the leftover draft');
    const afterSave = completedSessionPaths();
    assert.strictEqual(afterSave.length, 2, 'an end marker is not proof the notes were stored');
    const savedNote = afterSave.find((p) => !afterEnd.includes(p));
    assert.ok(savedNote !== undefined);
    assert.match(fs.readFileSync(savedNote, 'utf8'), /Draft body/, 'the notes survive in the new note');
  });

  test('recoverDraft save writes a new session when a lock-blocked session end draft is refreshed', async () => {
    const draft = writeDraft('DRAFT-S-xxxx0027', 'T-scoped', minutesAgo(10));
    const lock = new Lock(vaultDir, draft);
    try {
      await lock.acquire();
      await sessionCommand('end', { topic: 'T-scoped' });
    } finally {
      lock.release();
    }
    const afterEnd = completedSessionPaths();
    assert.strictEqual(afterEnd.length, 1);

    const refreshed = fs.readFileSync(draft, 'utf8').replace('Draft body', 'New notes after locked session end');
    fs.writeFileSync(draft, refreshed, 'utf8');

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false);
    const sessions = completedSessionPaths();
    assert.strictEqual(sessions.length, 2, 'refreshed checkpoint must still be saved as a new session');
    assert.ok(sessions.some((p) => fs.readFileSync(p, 'utf8').includes('New notes after locked session end')));
  });

  test('recoverDraft save ignores unsupported-schema notes when checking alreadySavedSessionId, while reusing confirmed sessions', async () => {
    const startedAt = minutesAgo(10);
    const draft = writeDraft('DRAFT-S-yyyy0028', 'T-scoped', startedAt);
    const draftFingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    const snapshotMarker = `Draft checkpoint: ${path.basename(draft)} [fingerprint: ${draftFingerprint}]`;

    // An unsupported-schema note carrying the exact versioned snapshot marker (plus a
    // marker for another draft) must not count as already saved.
    const unsupportedSessionPath = path.join(vaultDir, '.palee', 'sessions', 'S-20260101T000000-00000002.md');
    fs.writeFileSync(
      unsupportedSessionPath,
      [
        '---',
        'palee_schema: 2',
        'session_id: S-20260101T000000-00000002',
        'topic_id: T-scoped',
        `started_at: "${startedAt}"`,
        `ended_at: "${minutesAgo(5)}"`,
        'duration_minutes: 5',
        'status: completed',
        '---',
        '# Session: S-20260101T000000-00000002',
        '',
        `# Draft Session: ${path.basename(draft, '.md')}`,
        '',
        'Draft body',
        '',
        snapshotMarker,
        'Draft checkpoint: DRAFT-S-other [fingerprint: 0123456789abcdef]',
        '',
      ].join('\n'),
      'utf8'
    );

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'draft must be retired after saving a confirmed session');
    const afterUnsupported = completedSessionPaths();
    assert.strictEqual(afterUnsupported.length, 2, 'unsupported-schema note must not prevent writing a confirmed session');
    const confirmedSavedPath = afterUnsupported.find((p) => p !== unsupportedSessionPath);
    assert.ok(confirmedSavedPath !== undefined);
    const savedParsed = parseFrontmatter(fs.readFileSync(confirmedSavedPath, 'utf8'));
    assert.strictEqual(savedParsed.frontmatter?.palee_schema, 1);

    // Conversely, a confirmed (palee_schema: 1) note carrying the exact versioned snapshot marker
    // must still be recognized as already saved without writing a duplicate session.
    const confirmedDraft = writeDraft('DRAFT-S-zzzz0029', 'T-scoped', startedAt);
    const confirmedFingerprint = computeFingerprint(fs.readFileSync(confirmedDraft, 'utf8'));
    const confirmedMarker = `Draft checkpoint: ${path.basename(confirmedDraft)} [fingerprint: ${confirmedFingerprint}]`;
    const confirmedSessionPath = path.join(vaultDir, '.palee', 'sessions', 'S-20260101T000000-00000003.md');
    fs.writeFileSync(
      confirmedSessionPath,
      [
        '---',
        'palee_schema: 1',
        'session_id: S-20260101T000000-00000003',
        'topic_id: T-scoped',
        `started_at: "${startedAt}"`,
        `ended_at: "${minutesAgo(5)}"`,
        'duration_minutes: 5',
        'status: completed',
        '---',
        '# Session: S-20260101T000000-00000003',
        '',
        `# Draft Session: ${path.basename(confirmedDraft, '.md')}`,
        '',
        'Draft body',
        '',
        confirmedMarker,
        'Draft checkpoint: DRAFT-S-other [fingerprint: 0123456789abcdef]',
        '',
      ].join('\n'),
      'utf8'
    );

    const beforeConfirmedSave = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, confirmedDraft, 'save'), true);
    assert.strictEqual(fs.existsSync(confirmedDraft), false);
    assert.deepStrictEqual(
      completedSessionPaths(),
      beforeConfirmedSave,
      'confirmed session carrying the exact versioned marker must be reused without duplicating'
    );
  });

  /** Writes a completed session note in the pre-versioned layout (path-only or heading match). */
  function writeCompletedNote(fileName: string, sessionId: string, body: string, startedAt: string): string {
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const target = path.join(sessionsDir, fileName);
    fs.writeFileSync(
      target,
      `---\npalee_schema: 1\nsession_id: ${sessionId}\ntopic_id: T-scoped\nstarted_at: "${startedAt}"\nended_at: "${startedAt}"\nduration_minutes: 1\nstatus: completed\n---\n# Session: ${sessionId}\n\n${body}\n`,
      'utf8'
    );
    return target;
  }

  test('getConsumedDraftPaths keeps the path-only contract the exported helper shipped with', () => {
    const draft = writeDraft('DRAFT-S-pppp0040', 'T-scoped', minutesAgo(10));
    writeCompletedNote(
      'S-20260101T000000-00000041.md',
      'S-20260101T000000-00000041',
      `Draft checkpoint: ${path.basename(draft)}`,
      minutesAgo(10)
    );

    // The deciding assertion: a caller holding only paths — the form this helper has
    // always accepted, and still part of the published storage surface — gets the
    // conservative answer. Narrowing the signature to records alone fails to compile
    // here, and at runtime would reach `path.basename(undefined)`.
    assert.strictEqual(getConsumedDraftPaths(vaultDir, [draft]).has(draft), true);

    // A path-only caller has no revision to compare, so a refresh at the same path
    // keeps the conservative answer rather than silently switching semantics.
    fs.writeFileSync(draft, fs.readFileSync(draft, 'utf8').replace('Draft body', 'Refreshed body'), 'utf8');
    assert.strictEqual(getConsumedDraftPaths(vaultDir, [draft]).has(draft), true);
  });

  test('getConsumedDraftPaths ignores a completed note this build does not claim', () => {
    const draft = writeDraft('DRAFT-S-qqqq0042', 'T-scoped', minutesAgo(10));
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    const sessionId = 'S-20260101T000000-00000043';
    const sessionsDir = path.join(vaultDir, '.palee', 'sessions');
    fs.writeFileSync(
      path.join(sessionsDir, `${sessionId}.md`),
      // palee_schema 2 is not a schema this build claims as canonical history.
      `---\npalee_schema: 2\nsession_id: ${sessionId}\ntopic_id: T-scoped\nstarted_at: "${minutesAgo(10)}"\nended_at: "${minutesAgo(9)}"\nstatus: completed\n---\n# Session: ${sessionId}\n\nDraft checkpoint: ${path.basename(draft)} [fingerprint: ${fingerprint}]\n`,
      'utf8'
    );

    const records = getTopicDrafts(vaultDir, 'T-scoped');
    // The deciding assertion: recovery and the derived views require a confirmed
    // session, so a note they would not claim cannot prove a draft was consumed.
    assert.strictEqual(
      getConsumedDraftPaths(vaultDir, records).has(draft),
      false,
      'an unsupported-schema note must not count as evidence of consumption'
    );
  });

  test('Save retry reuses its own note when a blank line sits before the trailing marker', async () => {
    const draft = writeDraft('DRAFT-S-rrrr0044', 'T-scoped', minutesAgo(10));
    const draftFile = parseFrontmatter(fs.readFileSync(draft, 'utf8'));
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote(
      'S-20260101T000000-00000045.md',
      'S-20260101T000000-00000045',
      // The layout `save` writes — notes, then the trailing marker — with a blank
      // line inserted before the marker while editing.
      `${draftFile.body.trim()}\n\n\nDraft checkpoint: ${path.basename(draft)} [fingerprint: ${fingerprint}]`,
      minutesAgo(10)
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the consumed checkpoint is retired');
    // The deciding assertion: position does not matter for a note that carries the
    // notes, so the edited layout is recognised instead of duplicating the session.
    assert.deepStrictEqual(completedSessionPaths(), before, 'the edited layout must not duplicate the session');
  });

  test('Save retry stores the notes behind a session-end marker instead of reusing the summary', async () => {
    const draft = writeDraft('DRAFT-S-rrrr0050', 'T-scoped', minutesAgo(10));
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote(
      'S-20260101T000000-00000051.md',
      'S-20260101T000000-00000051',
      // `session end` records the checkpoint but never copies the draft's notes.
      `Completed learning session for T-scoped.\nDuration: 10 min.\n\nDraft checkpoint: ${path.basename(draft)} [fingerprint: ${fingerprint}]`,
      minutesAgo(10)
    );

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is retired');
    const sessions = completedSessionPaths();
    // The deciding assertion: a marker names a revision, it does not prove the notes
    // are stored. Reusing the summary note would delete the only copy of them.
    assert.strictEqual(sessions.length, 2, 'a summary note cannot stand in for notes it never held');
    assert.ok(
      sessions.some((sessionPath) => fs.readFileSync(sessionPath, 'utf8').includes('Draft body')),
      'the notes are stored in a session note'
    );
  });

  test('Save retry reuses a note carrying a CRLF draft body', async () => {
    const draftId = 'DRAFT-S-cccc0070';
    const startedAt = minutesAgo(10);
    const crlfDraft = draftPath(draftId);
    fs.mkdirSync(path.dirname(crlfDraft), { recursive: true });
    const crlfBody = `# Draft Session: ${draftId}\r\n\r\nLine one\r\nLine two`;
    fs.writeFileSync(
      crlfDraft,
      `---\r\npalee_schema: 1\r\nsession_id: ${draftId}\r\ntopic_id: T-scoped\r\nstarted_at: "${startedAt}"\r\nended_at: null\r\nstatus: draft\r\n---\r\n${crlfBody}\r\n`,
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(crlfDraft, 'utf8'));
    const sessionId = 'S-20260101T000000-00000071';
    const marker = `Draft checkpoint: ${path.basename(crlfDraft)} [fingerprint: ${fingerprint}]`;
    fs.writeFileSync(
      path.join(vaultDir, '.palee', 'sessions', `${sessionId}.md`),
      `---\r\npalee_schema: 1\r\nsession_id: ${sessionId}\r\ntopic_id: T-scoped\r\nstarted_at: "${startedAt}"\r\nended_at: "${startedAt}"\r\nduration_minutes: 1\r\nstatus: completed\r\n---\r\n# Session: ${sessionId}\r\n\r\n${crlfBody}\r\n\r\n${marker}\r\n`,
      'utf8'
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, crlfDraft, 'save'), true);
    assert.strictEqual(fs.existsSync(crlfDraft), false, 'the draft is retired');
    // The deciding assertion: an unchanged CRLF revision must not look changed just
    // because the extracted body is rebuilt with LF.
    assert.deepStrictEqual(completedSessionPaths(), before, 'a CRLF body must not duplicate the session');
  });

  test('deleteTopicDrafts reports a draft that became unparseable as a cleanup error', () => {
    const draft = writeDraft('DRAFT-S-dddd0072', 'T-scoped', minutesAgo(10));
    const broken = fs.readFileSync(draft, 'utf8').replace('topic_id: T-scoped', 'topic_id: [unclosed');
    fs.writeFileSync(draft, broken, 'utf8');
    const fingerprint = computeFingerprint(broken);

    const result = deleteTopicDrafts(vaultDir, 'T-scoped', [draft], new Map([[draft, fingerprint]]));

    // The deciding assertion: a damaged checkpoint is a cleanup failure, not a
    // "no longer a checkpoint" retention — the documented outcome is the partial-
    // failure channel, so a learner learns to repair it.
    assert.strictEqual(result.errors.length, 1, 'a parse failure is a cleanup error');
    assert.deepStrictEqual(result.retained, [], 'a damaged file is not merely retained');
    assert.strictEqual(fs.existsSync(draft), true, 'nothing is deleted');
  });

  test('Save retry does not reuse a legacy note after a metadata-only refresh', async () => {
    const draftId = 'DRAFT-S-ssss0046';
    const originalStart = minutesAgo(10);
    const draft = writeDraft(draftId, 'T-scoped', originalStart);
    const draftBody = parseFrontmatter(fs.readFileSync(draft, 'utf8')).body.trim();
    writeCompletedNote(
      'S-20260101T000000-00000047.md',
      'S-20260101T000000-00000047',
      // No marker at all: a note written before checkpoints were versioned, matched
      // only by the draft heading and an identical body.
      draftBody,
      originalStart
    );

    // Refresh only the draft's `started_at`: the body stays byte-identical, so a
    // body-only match cannot tell this apart from an unchanged retry.
    const refreshedStart = new Date(Date.now() - 9.5 * 60 * 1000).toISOString();
    fs.writeFileSync(draft, fs.readFileSync(draft, 'utf8').replace(originalStart, refreshedStart), 'utf8');

    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    const sessions = completedSessionPaths();
    // The deciding assertion: reusing the legacy note would retire the refresh and
    // keep the old start time. A metadata change the note cannot disprove must
    // produce a new session instead.
    assert.strictEqual(sessions.length, 2, 'a legacy note cannot absorb a refreshed started_at');
    const refreshedNote = sessions.find((p) => !p.endsWith('S-20260101T000000-00000047.md'));
    assert.ok(refreshedNote !== undefined);
    const { frontmatter } = parseFrontmatter(fs.readFileSync(refreshedNote, 'utf8'));
    assert.strictEqual(frontmatter?.started_at, refreshedStart, 'the refreshed start time is preserved');
  });

  test('Save retry still reuses an unchanged legacy note', async () => {
    const draftId = 'DRAFT-S-tttt0048';
    const start = minutesAgo(10);
    const draft = writeDraft(draftId, 'T-scoped', start);
    const draftBody = parseFrontmatter(fs.readFileSync(draft, 'utf8')).body.trim();
    writeCompletedNote(
      'S-20260101T000000-00000049.md',
      'S-20260101T000000-00000049',
      draftBody,
      start
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is retired');
    // The companion assertion to the test above: the stricter identity rule must not
    // turn every legacy retry into a duplicate.
    assert.deepStrictEqual(completedSessionPaths(), before, 'an unchanged legacy retry reuses the note');
  });

  test('Save retry reuses a saved note that gained a preamble above the draft body', async () => {
    const draft = writeDraft('DRAFT-S-hhhh0094', 'T-scoped', minutesAgo(10));
    const draftBody = parseFrontmatter(fs.readFileSync(draft, 'utf8')).body.trim();
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote(
      'S-20260101T000000-00000095.md',
      'S-20260101T000000-00000095',
      `Reviewed the notes below before saving.\n\n${draftBody}\n\nDraft checkpoint: ${path.basename(draft)} [fingerprint: ${fingerprint}]`,
      minutesAgo(10)
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is retired');
    // The deciding assertion: the notes are present as the tail of the body above the
    // exact marker, so an edit that only added a preamble must not duplicate the
    // session. A summary that does not end with the notes still fails to qualify.
    assert.deepStrictEqual(completedSessionPaths(), before, 'a preamble must not duplicate the session');
  });

  test('Save retry keeps a copied session heading inside the notes', async () => {
    const draftId = 'DRAFT-S-kkkk0101';
    const sessionId = 'S-20260101T000000-00000100';
    // A draft whose notes open with a line identical to the generated envelope — a
    // heading the learner copied out of a session note.
    const draftBody = `# Session: ${sessionId}\n\nNotes after a copied heading`;
    const draft = draftPath(draftId);
    fs.mkdirSync(path.dirname(draft), { recursive: true });
    fs.writeFileSync(
      draft,
      `---\npalee_schema: 1\nsession_id: ${draftId}\ntopic_id: T-scoped\nstarted_at: "${minutesAgo(10)}"\nended_at: null\nstatus: draft\n---\n${draftBody}\n`,
      'utf8'
    );
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote(
      `S-20260101T000000-00000100.md`,
      sessionId,
      `${draftBody}\n\nDraft checkpoint: ${path.basename(draft)} [fingerprint: ${fingerprint}]`,
      minutesAgo(10)
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is retired');
    // The deciding assertion: only the writer's own envelope line is stripped, so an
    // identical heading inside the notes survives the comparison. Stripping every
    // matching line makes the note look like it lacks the notes and duplicates it.
    assert.deepStrictEqual(completedSessionPaths(), before, 'a copied heading must not duplicate the session');
  });

  test('Save retry treats an equal-mtime legacy match as unproven', async () => {
    const draft = writeDraft('DRAFT-S-llll0102', 'T-scoped', 'not-a-date');
    const draftBody = parseFrontmatter(fs.readFileSync(draft, 'utf8')).body.trim();
    const notePath = writeCompletedNote(
      'S-20260101T000000-00000103.md',
      'S-20260101T000000-00000103',
      draftBody,
      new Date(Date.now() - 5000).toISOString()
    );
    // Metadata-only refresh, then give both files the same timestamp: ordering cannot
    // separate "the note already saved this" from "the draft changed after the note",
    // so the revision is unproven.
    fs.writeFileSync(draft, fs.readFileSync(draft, 'utf8').replace('ended_at: null', 'ended_at: null\nreview_note: touched'), 'utf8');
    const same = new Date(Date.now() + 5000);
    fs.utimesSync(draft, same, same);
    fs.utimesSync(notePath, same, same);

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the refreshed draft is stored in a new session');
    // The deciding assertion: equal mtimes prove nothing, and the safe outcome is a
    // duplicate rather than retiring a revision the note may never have recorded.
    assert.strictEqual(
      completedSessionPaths().length,
      before.length + 1,
      'an unprovable revision must not be retired'
    );
  });

  test('Save retry refuses a legacy match when another note records a different revision', async () => {
    const draft = writeDraft('DRAFT-S-mmmm0110', 'T-scoped', minutesAgo(10));
    const parsedDraft = parseFrontmatter(fs.readFileSync(draft, 'utf8'));
    const draftBody = parsedDraft.body.trim();
    const start = String(parsedDraft.frontmatter?.started_at ?? minutesAgo(10));
    // Legacy note that would match on its own: same heading, same body, same recorded
    // start, and written after the draft.
    const legacyNote = writeCompletedNote(
      'S-20260101T000000-00000111.md',
      'S-20260101T000000-00000111',
      draftBody,
      start
    );
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(legacyNote, later, later);
    // A confirmed note that records a *different* revision of the same file.
    writeCompletedNote(
      'S-20260102T000000-00000112.md',
      'S-20260102T000000-00000112',
      `Draft checkpoint: ${path.basename(draft)} [fingerprint: ${'0'.repeat(64)}]`,
      start
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is stored in the new session');
    // The deciding assertion: versioned evidence for another revision outranks a legacy
    // body match, so filename order cannot let the markerless note absorb the draft.
    assert.strictEqual(
      completedSessionPaths().length,
      before.length + 1,
      'a legacy match must be vetoed by versioned evidence for another revision'
    );
  });

  test('Save retry finds the notes below the marker too', async () => {
    const draft = writeDraft('DRAFT-S-nnnn0113', 'T-scoped', minutesAgo(10));
    const draftBody = parseFrontmatter(fs.readFileSync(draft, 'utf8')).body.trim();
    const fingerprint = computeFingerprint(fs.readFileSync(draft, 'utf8'));
    writeCompletedNote(
      'S-20260101T000000-00000114.md',
      'S-20260101T000000-00000114',
      // The learner moved the marker above the notes while editing the saved note.
      `Draft checkpoint: ${path.basename(draft)} [fingerprint: ${fingerprint}]\n\n${draftBody}`,
      minutesAgo(10)
    );

    const before = completedSessionPaths();
    assert.strictEqual(await recoverDraft(vaultDir, draft, 'save'), true);
    assert.strictEqual(fs.existsSync(draft), false, 'the draft is retired');
    // The deciding assertion: the notes are present outside the marker line, so the
    // note qualifies even though they sit below it.
    assert.deepStrictEqual(completedSessionPaths(), before, 'notes below the marker must still count');
  });

  test('getConsumedDraftPaths does not treat a short digest as versioned evidence', () => {
    const draft = writeDraft('DRAFT-S-oooo0115', 'T-scoped', minutesAgo(10));
    writeCompletedNote(
      'S-20260101T000000-00000116.md',
      'S-20260101T000000-00000116',
      // A path-only marker plus a malformed versioned line: only a full 64-character
      // digest is revision evidence, so the legacy line still decides.
      `Draft checkpoint: ${path.basename(draft)}\nDraft checkpoint: ${path.basename(draft)} [fingerprint: 0123456789abcdef]`,
      minutesAgo(10)
    );

    const records = getTopicDrafts(vaultDir, 'T-scoped');
    assert.strictEqual(
      getConsumedDraftPaths(vaultDir, records).has(draft),
      true,
      'a short digest must not override a legacy marker'
    );
  });

  test('getConsumedDraftPaths lets versioned evidence outrank an older path-only marker', () => {
    const draft = writeDraft('DRAFT-S-iiii0096', 'T-scoped', minutesAgo(10));
    // Older note: a legacy path-only marker for this file.
    writeCompletedNote(
      'S-20260101T000000-00000097.md',
      'S-20260101T000000-00000097',
      `Draft checkpoint: ${path.basename(draft)}`,
      minutesAgo(10)
    );
    // Newer note: a versioned marker for a *different* revision of the same file.
    writeCompletedNote(
      'S-20260102T000000-00000098.md',
      'S-20260102T000000-00000098',
      `Draft checkpoint: ${path.basename(draft)} [fingerprint: ${'0'.repeat(64)}]`,
      minutesAgo(5)
    );

    const records = getTopicDrafts(vaultDir, 'T-scoped');
    // The deciding assertion: a note-by-note decision would let the older path-only
    // marker win by being read first and report a refreshed checkpoint as consumed.
    assert.strictEqual(
      getConsumedDraftPaths(vaultDir, records).has(draft),
      false,
      'versioned evidence for another revision must outrank a legacy path-only marker'
    );
  });

  test('deleteSessionNote reports a damaged lock directory instead of yielding to it', () => {
    const draft = writeDraft('DRAFT-S-jjjj0099', 'T-scoped', minutesAgo(10));
    // Discover the hashed lock path, then plant a plain file there: an invalid lock
    // directory that no holder owns.
    const probe = new Lock(vaultDir, draft);
    probe.acquireSync();
    const locksDir = path.join(vaultDir, '.palee', 'locks');
    const [lockEntry] = fs.readdirSync(locksDir);
    probe.release();
    assert.ok(lockEntry !== undefined);
    const lockPath = path.join(locksDir, lockEntry);
    fs.rmSync(lockPath, { recursive: true, force: true });
    fs.writeFileSync(lockPath, 'not a directory', 'utf8');

    let skippedReason: string | null = null;
    // The deciding assertion: a damaged lock tree has no holder to yield to, so it is
    // reported as needing repair instead of as ordinary contention.
    assert.throws(
      () => deleteSessionNote(vaultDir, draft, undefined, (reason) => { skippedReason = reason; }),
      /Lock repair needed/,
      'a damaged lock directory must surface its diagnostic'
    );
    assert.strictEqual(skippedReason, null, 'a damaged lock tree is not a live holder');
    assert.strictEqual(fs.existsSync(draft), true, 'nothing is deleted');
  });
});
