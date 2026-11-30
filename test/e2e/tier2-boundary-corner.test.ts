import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { createTestVault, TestVaultEnv } from './test-env';
import { Lock, computeFingerprint, writeDraftCheckpoint } from '../../src/storage';

describe('Tier 2: Boundary & Corner Cases', () => {
  let env: TestVaultEnv;

  beforeEach(() => {
    env = createTestVault('tier2-boundary-');
  });

  afterEach(() => {
    env.cleanup();
  });

  // =========================================================================
  // 1. Empty Vault Boundaries across All Commands
  // =========================================================================
  describe('Empty Vault Invariants', () => {
    test('B1.1: dashboard on empty vault displays clean 0 stats in JSON mode', () => {
      const res = env.run(['dashboard', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.total_topics, 0);
      assert.strictEqual(parsed.mastered, 0);
      assert.strictEqual(parsed.learning, 0);
      assert.strictEqual(parsed.new, 0);
      assert.strictEqual(parsed.reviews_due, 0);
    });

    test('B1.2: plan on empty vault outputs empty lists in JSON mode', () => {
      const res = env.run(['plan', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.total_topics, 0);
      assert.deepStrictEqual(parsed.reviews_due, []);
      assert.deepStrictEqual(parsed.ready_to_learn, []);
    });

    test('B1.3: next on empty vault reports null next topic in JSON mode', () => {
      const res = env.run(['next', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.next, null);
      assert.strictEqual(parsed.total_topics, 0);
    });

    test('B1.4: next --all on empty vault reports empty due_topics array', () => {
      const res = env.run(['next', '--all', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.deepStrictEqual(parsed.due_topics, []);
      assert.strictEqual(parsed.total_topics, 0);
    });

    test('B1.5: progress on empty vault outputs no_data status in JSON mode', () => {
      const res = env.run(['progress', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.total_topics, 0);
      assert.strictEqual(parsed.mastery_status, 'no_data');
      assert.strictEqual(parsed.global_mastery, null);
    });

    test('B1.6: session list on empty vault returns zero sessions and drafts', () => {
      const res = env.run(['session', 'list', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.total_confirmed, 0);
      assert.strictEqual(parsed.total_drafts, 0);
    });

    test('B1.7: validate on empty vault succeeds with 0 issues', () => {
      const res = env.run(['validate', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.valid, true);
    });
  });

  // =========================================================================
  // 2. Non-Existent Topics & Ambiguous Queries
  // =========================================================================
  describe('Non-Existent Topics & Ambiguous Queries', () => {
    test('B2.1: review on non-existent topic returns exit code 2', () => {
      const res = env.run(['review', 'T-missing-topic', '4']);
      assert.strictEqual(res.status, 2);
      assert.match(res.stderr, /No topic found matching/);
    });

    test('B2.2: review on ambiguous title match returns exit code 2 and lists candidates', () => {
      env.createTopic('topic-alpha.md', { palee_id: 'T-alpha-1', title: 'React Fundamentals' });
      env.createTopic('topic-beta.md', { palee_id: 'T-beta-2', title: 'React Advanced Hooks' });

      const res = env.run(['review', 'React', '5']);
      assert.strictEqual(res.status, 2);
      assert.match(res.stderr, /Multiple topics match/);
      assert.match(res.stderr, /T-alpha-1/);
      assert.match(res.stderr, /T-beta-2/);
    });

    test('B2.3: progress for non-existent topic returns exit code 2 in text mode', () => {
      const res = env.run(['progress', '--topic', 'T-missing']);
      assert.strictEqual(res.status, 2);
      assert.match(res.stderr, /Topic not found/);
    });

    test('B2.4: progress for non-existent topic returns exit code 2 in JSON mode', () => {
      const res = env.run(['progress', '--topic', 'T-missing', '--json']);
      assert.strictEqual(res.status, 2);
      assert.match(res.stderr, /Topic not found/);
    });

    test('B2.5: session end with explicit (none) topic returns exit code 2', () => {
      const res = env.run(['session', 'end', '--topic', '(none)']);
      assert.strictEqual(res.status, 2);
      assert.match(res.stderr, /no active session/);
    });
  });

  // =========================================================================
  // 3. Zero-Duration & Instantaneous Sessions
  // =========================================================================
  describe('Session Duration & Timestamp Edge Cases', () => {
    test('B3.1: instantaneous session start and end generates valid session record', () => {
      env.createTopics(['T-instant']);
      env.run(['session', 'start', '--topic', 'T-instant']);
      const res = env.run(['session', 'end', '--topic', 'T-instant']);
      assert.strictEqual(res.status, 0);

      const sessions = env.listSessions();
      assert.strictEqual(sessions.confirmed.length, 1);
      const [confirmedName] = sessions.confirmed;
      assert.ok(confirmedName !== undefined);
      const note = env.readTopic(path.join('.palee', 'sessions', confirmedName));
      assert.strictEqual(note.frontmatter?.status, 'completed');
      assert.ok(note.frontmatter?.started_at);
      assert.ok(note.frontmatter?.ended_at);
    });

    test('B3.2: session draft then immediate end preserves draft timestamp', () => {
      env.createTopics(['T-quick']);
      env.run(['session', 'draft', '--topic', 'T-quick']);
      const [draftName] = env.listSessions().drafts;
      assert.ok(draftName !== undefined);
      const draftContent = env.readTopic(path.join('.palee', 'sessions', draftName));
      const draftStartedAt = draftContent.frontmatter?.started_at;

      const endRes = env.run(['session', 'end', '--topic', 'T-quick']);
      assert.strictEqual(endRes.status, 0);

      const sessions = env.listSessions();
      assert.strictEqual(sessions.drafts.length, 0, 'Draft should be cleaned up');
      assert.strictEqual(sessions.confirmed.length, 1);
      assert.ok(draftStartedAt);
      const [confirmedName] = sessions.confirmed;
      assert.ok(confirmedName !== undefined);
      const confirmedContent = env.readTopic(path.join('.palee', 'sessions', confirmedName));
      assert.strictEqual(confirmedContent.frontmatter?.started_at, draftStartedAt);
    });

    test('B3.3: future timestamp in note last_reviewed_at is safely loaded without crashing', () => {
      env.createTopic('future-topic.md', {
        palee_id: 'T-future',
        title: 'Future Topic',
        last_reviewed_at: '2099-12-31',
        due_at: '2100-01-15',
      });

      const res = env.run(['dashboard', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.total_topics, 1);
      assert.strictEqual(parsed.reviews_due, 0, 'Future due topic should not be counted as due now');
    });

    test('B3.4: past epoch timestamp (1970-01-01) is treated as due immediately', () => {
      env.createTopic('epoch-topic.md', {
        palee_id: 'T-epoch',
        title: 'Epoch Topic',
        last_reviewed_at: '1970-01-01',
        due_at: '1970-01-02',
      });

      const res = env.run(['next', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.due_count, 1);
      assert.strictEqual(parsed.next?.id, 'T-epoch');
    });

    test('B3.5: leap year due date (2028-02-29) is handled properly by loader', () => {
      env.createTopic('leap-topic.md', {
        palee_id: 'T-leap',
        title: 'Leap Year Topic',
        due_at: '2028-02-29',
      });

      const res = env.run(['progress', '--topic', 'T-leap']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /Leap Year Topic/);
    });
  });

  // =========================================================================
  // 4. Multiple Drafts & Crash Recovery Edge Cases
  // =========================================================================
  describe('Multiple Drafts & Checkpoint Resilience', () => {
    test('B4.1: session start in non-interactive mode warns when drafts exist and exits with code 2', () => {
      env.createTopics(['T-pending-1', 'T-pending-2']);
      env.run(['session', 'draft', '--topic', 'T-pending-1']);
      env.run(['session', 'draft', '--topic', 'T-pending-2']);

      const res = env.run(['session', 'start']);
      assert.strictEqual(res.status, 2);
      assert.match(res.stdout, /Found 2 unconfirmed draft session/);
      assert.match(res.stdout, /Run "palee session start --interactive" to resolve/);
    });

    test('B4.2: session start --json reports draft_count and draft names when drafts exist', () => {
      env.createTopics(['T-json-draft']);
      env.run(['session', 'draft', '--topic', 'T-json-draft']);

      const res = env.run(['session', 'start', '--json']);
      assert.strictEqual(res.status, 2);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.status, 'drafts_pending');
      assert.strictEqual(parsed.draft_count, 1);
      assert.ok(Array.isArray(parsed.drafts));
    });

    test('B4.2b: session start --interactive --json keeps the menu on stderr and one document on stdout', () => {
      env.createTopics(['T-json-interactive']);
      env.run(['session', 'draft', '--topic', 'T-json-interactive']);
      assert.strictEqual(env.listSessions().drafts.length, 1);

      // 'i' (ignore) answers the recovery menu; the JSON arm used to return
      // drafts_pending before --interactive was ever read, so this input had
      // no menu to answer. #546: the start names its topic, since a topicless
      // start with no active topic would refuse once the menu resolved.
      const res = env.run(['session', 'start', '--interactive', '--json', '--topic', 'T-json-interactive'], { input: 'i\n' });
      assert.strictEqual(res.status, 0, `${res.stdout}${res.stderr}`);

      // The menu is conversation: it must not sit above the document.
      assert.doesNotMatch(res.stdout, /\[R\]esume/);
      assert.match(res.stderr, /\[R\]esume\s+\[S\]ave as session\s+\[D\]iscard\s+\[I\]gnore/);

      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.status, 'started');

      // 'i' leaves the checkpoint on disk, exactly as in the human path (B4.4).
      const sessions = env.listSessions();
      assert.strictEqual(sessions.drafts.length, 1);
      assert.strictEqual(sessions.confirmed.length, 0);
    });

    test('B4.3: session end without active topic and without --topic exits with code 2 and leaves no files', () => {
      const res = env.run(['session', 'end']);
      assert.strictEqual(res.status, 2);
      assert.match(res.stderr, /no active session/);

      const sessions = env.listSessions();
      assert.strictEqual(sessions.confirmed.length, 0);
      assert.strictEqual(sessions.drafts.length, 0);
    });

    test('B4.4: draft recovery ignore preserves draft without converting to session', () => {
      env.createTopics(['T-ignore-test']);
      env.run(['session', 'draft', '--topic', 'T-ignore-test']);
      const draftsBefore = env.listSessions().drafts;
      assert.strictEqual(draftsBefore.length, 1);

      // Invoke session start --interactive with 'i\n' to directly test ignore action
      // (#546: the start names its topic so the post-menu start still succeeds)
      const startRes = env.run(['session', 'start', '--interactive', '--topic', 'T-ignore-test'], { input: 'i\n' });
      assert.strictEqual(startRes.status, 0);
      assert.match(startRes.stdout, /PALEE Session Started/);

      // Draft remains intact without being converted to a session
      const sessions = env.listSessions();
      assert.strictEqual(sessions.drafts.length, 1);
      assert.strictEqual(sessions.confirmed.length, 0);

      const res = env.run(['session', 'list', '--json']);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.total_drafts, 1);
      assert.strictEqual(parsed.total_confirmed, 0);
    });

    test('B4.5: draft recovery resume via interactive menu keeps the draft and converts nothing', () => {
      // Materialize hot.md before the draft exists so the resume arm has a baseline to leave alone.
      // #546: the topicless baseline start now refuses at exit 2 (no active topic on a
      // fresh vault) — the working-memory rebuild it runs first still materializes hot.md.
      const baselineRes = env.run(['session', 'start']);
      assert.strictEqual(baselineRes.status, 2);
      assert.ok(env.readHotMemory(), 'hot.md should exist after the refused baseline start');

      env.createTopics(['T-resume-test']);
      env.run(['session', 'draft', '--topic', 'T-resume-test']);
      const draftsBefore = env.listSessions().drafts;
      assert.strictEqual(draftsBefore.length, 1);
      const [draftBeforeName] = draftsBefore;
      assert.ok(draftBeforeName !== undefined);
      const draftSnapshot = env.readTopic(path.join('.palee', 'sessions', draftBeforeName)).raw;
      assert.strictEqual(env.listSessions().confirmed.length, 0);

      // Invoke session start --interactive with 'r\n' to directly test the resume action.
      // #546: the start names its topic, since a topicless start with no active
      // topic would refuse once the menu resolved.
      const startRes = env.run(['session', 'start', '--interactive', '--topic', 'T-resume-test'], { input: 'r\n' });
      assert.strictEqual(startRes.status, 0);
      assert.match(startRes.stdout, /\[R\]esume\s+\[S\]ave as session\s+\[D\]iscard\s+\[I\]gnore/);
      // The banner is only reached once every draft has been answered, so it proves 'r' resolved the menu
      assert.match(startRes.stdout, /PALEE Session Started/);

      // Resume keeps the checkpoint in place and writes no durable history
      const sessions = env.listSessions();
      assert.deepStrictEqual(sessions.drafts, draftsBefore, 'Draft must survive a resume');
      assert.strictEqual(sessions.confirmed.length, 0, 'Resume must not create a session note');
      assert.ok(fs.existsSync(path.join(env.vaultDir, '.palee', 'sessions', draftBeforeName)));
      assert.strictEqual(
        env.readTopic(path.join('.palee', 'sessions', draftBeforeName)).raw,
        draftSnapshot,
        'Resume must leave the draft file byte-identical'
      );

      // resume is a no-op in recoverDraft — the byte-identical draft above is the
      // proof. The start itself re-adopts the topic it was given, so hot.md now
      // carries it: the old whole-file hot.md byte-compare here rode on the #546
      // no-op start (which wrote nothing) and no longer holds.
      const hotAfter = env.readHotMemory();
      assert.strictEqual(hotAfter?.frontmatter?.last_session, null);
      assert.strictEqual(hotAfter?.frontmatter?.active_topic, 'T-resume-test');
    });

    test('B4.6: draft recovery save via interactive menu converts draft to session inheriting started_at', () => {
      env.createTopics(['T-save-test']);
      env.run(['session', 'draft', '--topic', 'T-save-test']);
      const [draftName] = env.listSessions().drafts;
      assert.ok(draftName !== undefined);
      assert.strictEqual(env.listSessions().drafts.length, 1);
      const draftPath = path.join('.palee', 'sessions', draftName);

      // Backdate the checkpoint ~45 min so a saved note can only match it if the arm inherits
      // the draft timestamp instead of re-stamping it with "now" (or clamping it away).
      const backdatedAt = new Date(Date.now() - 45 * 60 * 1000).toISOString();
      env.updateTopic(draftPath, { started_at: backdatedAt });
      assert.strictEqual(env.readTopic(draftPath).frontmatter?.started_at, backdatedAt);

      // Invoke session start --interactive with 's\n' to directly test the save action.
      // #546: the start names its topic, since a topicless start with no active
      // topic would refuse once the menu resolved.
      const startRes = env.run(['session', 'start', '--interactive', '--topic', 'T-save-test'], { input: 's\n' });
      assert.strictEqual(startRes.status, 0);
      assert.match(startRes.stdout, /\[R\]esume\s+\[S\]ave as session\s+\[D\]iscard\s+\[I\]gnore/);
      assert.match(startRes.stdout, /PALEE Session Started/);

      const sessions = env.listSessions();
      assert.strictEqual(sessions.confirmed.length, 1, 'Save must produce exactly one session note');
      assert.deepStrictEqual(sessions.drafts, [], 'Save must unlink the source draft');
      assert.ok(!fs.existsSync(path.join(env.vaultDir, '.palee', 'sessions', draftName)));

      const [sessionName] = sessions.confirmed;
      assert.ok(sessionName !== undefined);
      const sessionId = sessionName.replace(/\.md$/, '');
      const saved = env.readTopic(path.join('.palee', 'sessions', sessionName));
      assert.strictEqual(saved.frontmatter?.session_id, sessionId);
      assert.strictEqual(saved.frontmatter?.topic_id, 'T-save-test');
      assert.strictEqual(saved.frontmatter?.status, 'completed');
      assert.strictEqual(saved.frontmatter?.started_at, backdatedAt, 'started_at must be inherited from the draft');

      const startedMs = new Date(String(saved.frontmatter?.started_at)).getTime();
      const endedMs = new Date(String(saved.frontmatter?.ended_at)).getTime();
      assert.ok(endedMs >= startedMs, 'ended_at must not precede the inherited started_at');
      const durationMinutes = Number(saved.frontmatter?.duration_minutes);
      assert.ok(
        durationMinutes >= 44 && durationMinutes <= 46,
        `duration_minutes should span the backdated start, got ${durationMinutes}`
      );

      // save is the only recovery arm that regenerates the derived views
      const index = env.readSessionIndex();
      assert.ok(index, 'index.md should be regenerated by the save arm');
      assert.match(index.raw, /Total Sessions: 1/);
      assert.match(index.raw, new RegExp(`- \\[\\[${sessionId}\\]\\] - Topic: T-save-test`));
      assert.strictEqual(env.readHotMemory()?.frontmatter?.last_session, sessionId);

      const listRes = env.run(['session', 'list', '--json']);
      const parsed = JSON.parse(listRes.stdout);
      assert.strictEqual(parsed.total_confirmed, 1);
      assert.strictEqual(parsed.total_drafts, 0);
    });

    test('B4.16: a new session ignores the start time of an already-consumed lock-yielded draft', async () => {
      env.createTopics(['T-lockyield']);
      env.run(['session', 'draft', '--topic', 'T-lockyield']);
      const [draftName] = env.listSessions().drafts;
      assert.ok(draftName !== undefined);
      const draftAbs = path.join(env.vaultDir, '.palee', 'sessions', draftName);
      env.updateTopic(path.join('.palee', 'sessions', draftName), {
        started_at: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
      });

      // End while a live writer holds the draft's target lock: the session note
      // records the draft as consumed, but the lock-aware cleanup yields and
      // the draft stays on disk (#565 P3-02).
      const lock = new Lock(env.vaultDir, draftAbs);
      let endWarnings: string[] | undefined;
      let endConsumed: string[] | undefined;
      try {
        await lock.acquire();
        const endRes = env.run(['session', 'end', '--json', '--topic', 'T-lockyield']);
        assert.strictEqual(endRes.status, 0);
        const parsedEnd = JSON.parse(endRes.stdout) as { warnings?: string[]; consumed_drafts?: string[] };
        endWarnings = parsedEnd.warnings;
        endConsumed = parsedEnd.consumed_drafts;
      } finally {
        lock.release();
      }
      assert.strictEqual(env.listSessions().drafts.length, 1, 'the locked draft must survive the first end');
      assert.strictEqual(env.listSessions().confirmed.length, 1);
      // The retained draft is both reported and excluded from what the note claims
      // to have consumed: silence would read as "cleanup succeeded", and counting it
      // would claim a deletion that never happened.
      assert.deepStrictEqual(
        endWarnings,
        [`⚠ Draft ${draftName} is locked by another process and was left in place.`],
        'the retained draft is named, with its real reason'
      );
      assert.deepStrictEqual(endConsumed, [], 'a retained draft was not consumed');

      // Resolve the leftover into a new session (ignore keeps the draft), then
      // end the new session. The old note's consumed marker must not veto an
      // active session: refusing here with "no active session" is exactly the
      // regression this test pins.
      const startRes = env.run(['session', 'start', '--interactive', '--json', '--topic', 'T-lockyield'], { input: 'i\n' });
      assert.strictEqual(startRes.status, 0, `${startRes.stdout}${startRes.stderr}`);
      const activeStart = env.readTopic(path.join('.palee', 'active-session.md')).frontmatter?.started_at;
      assert.ok(typeof activeStart === 'string');
      const endRes = env.run(['session', 'end', '--json', '--topic', 'T-lockyield']);
      assert.strictEqual(endRes.status, 0, `the new session must end: ${endRes.stderr}`);
      const parsed = JSON.parse(endRes.stdout);
      assert.strictEqual(parsed.status, 'recorded');
      const expectedDuration = Math.round((Date.parse(parsed.ended_at) - Date.parse(activeStart)) / 60000);
      assert.strictEqual(parsed.duration_minutes, expectedDuration, 'the old consumed draft must not add time to the new session');
      assert.strictEqual(parsed.started_at, activeStart, 'the new active-session start must be used');
      assert.deepStrictEqual(parsed.consumed_drafts, [draftName], 'the new end consumes the surviving draft');
      assert.strictEqual(env.listSessions().drafts.length, 0, 'the draft is retired by the session that consumed it');
      assert.strictEqual(env.listSessions().confirmed.length, 2);
    });

    test('B4.17: a discard skipped by the target lock keeps the draft unresolved and refuses the start', async () => {
      env.createTopics(['T-lockdiscard']);
      env.run(['session', 'draft', '--topic', 'T-lockdiscard']);
      const [draftName] = env.listSessions().drafts;
      assert.ok(draftName !== undefined);
      const draftAbs = path.join(env.vaultDir, '.palee', 'sessions', draftName);

      const lock = new Lock(env.vaultDir, draftAbs);
      try {
        await lock.acquire();
        const startRes = env.run(
          ['session', 'start', '--interactive', '--json', '--topic', 'T-lockdiscard'],
          { input: 'd\n' }
        );
        // The deciding assertions: the discard could not take the draft's lock,
        // so the choice is reported as not applied and the start refuses rather
        // than opening a session on top of a draft the user asked to discard.
        // The pre-fix flow ignored recoverDraft's result, started the session,
        // and the draft reappeared on the next start.
        assert.strictEqual(startRes.status, 2, `expected the refusal exit code: ${startRes.stdout}${startRes.stderr}`);
        assert.match(startRes.stderr, /Draft recovery was not completed/);
        assert.doesNotMatch(startRes.stdout, /"status":"started"/);
      } finally {
        lock.release();
      }
      assert.strictEqual(env.listSessions().drafts.length, 1, 'the locked draft must survive the skipped discard');
      assert.strictEqual(env.listSessions().confirmed.length, 0, 'no session may start past an unresolved draft');
    });

    test('B4.18: a save skipped by the target lock reports the leftover and refuses the start', async () => {
      env.createTopics(['T-locksave']);
      env.run(['session', 'draft', '--topic', 'T-locksave']);
      const [draftName] = env.listSessions().drafts;
      assert.ok(draftName !== undefined);
      const draftAbs = path.join(env.vaultDir, '.palee', 'sessions', draftName);

      const lock = new Lock(env.vaultDir, draftAbs);
      try {
        await lock.acquire();
        const startRes = env.run(
          ['session', 'start', '--interactive', '--json', '--topic', 'T-locksave'],
          { input: 's\n' }
        );
        // The save itself lands (the session note is written before the draft
        // is retired), but the retiring unlink is skipped while the lock is
        // held — so the draft is not resolved and the start refuses instead of
        // silently carrying a pending draft into a new session.
        assert.strictEqual(startRes.status, 2, `expected the refusal exit code: ${startRes.stdout}${startRes.stderr}`);
        assert.match(startRes.stderr, /Draft recovery was not completed/);
      } finally {
        lock.release();
      }
      assert.strictEqual(env.listSessions().confirmed.length, 1, 'the save itself must have landed');
      assert.strictEqual(env.listSessions().drafts.length, 1, 'the locked draft must survive the skipped retirement');
    });

    for (const [action, answer, savedCount] of [['discard', 'd\n', 0], ['save', 's\n', 1]] as const) {
      test(`locked ${action} recovery does not report EOF while stdin remains open`, async () => {
        const topicId = `T-open-${action}`;
        env.createTopics([topicId]);
        env.run(['session', 'draft', '--topic', topicId]);
        const [draftName] = env.listSessions().drafts;
        assert.ok(draftName !== undefined);
        const lock = new Lock(env.vaultDir, path.join(env.vaultDir, '.palee', 'sessions', draftName));
        try {
          await lock.acquire();
          const result = await env.runInteractive(
            ['session', 'start', '--interactive', '--topic', topicId],
            [{ waitFor: /\[R\]esume\s+\[S\]ave as session/, write: answer }],
            { keepStdinOpen: true }
          );
          assert.strictEqual(result.status, 2, `${result.stdout}${result.stderr}`);
          assert.match(result.stderr, /a locked draft was left for its holder/);
          assert.doesNotMatch(result.stderr, /stdin closed/);
        } finally {
          lock.release();
        }
        assert.deepStrictEqual(env.listSessions().drafts, [draftName]);
        assert.strictEqual(env.listSessions().confirmed.length, savedCount);
      });
    }

    test('B4.19: a retained consumed draft does not block a new draft-only session', async () => {
      env.createTopics(['T-draftonly']);
      env.run(['session', 'draft', '--topic', 'T-draftonly']);
      const [firstDraft] = env.listSessions().drafts;
      assert.ok(firstDraft !== undefined);
      const firstDraftAbs = path.join(env.vaultDir, '.palee', 'sessions', firstDraft);

      const lock = new Lock(env.vaultDir, firstDraftAbs);
      try {
        await lock.acquire();
        const firstEnd = env.run(['session', 'end', '--json', '--topic', 'T-draftonly']);
        assert.strictEqual(firstEnd.status, 0);
      } finally {
        lock.release();
      }
      assert.deepStrictEqual(env.listSessions().drafts, [firstDraft]);
      assert.strictEqual(env.listSessions().confirmed.length, 1);

      env.run(['session', 'draft', '--topic', 'T-draftonly']);
      const draftsAfter = env.listSessions().drafts;
      assert.strictEqual(draftsAfter.length, 2, 'a new unconsumed draft should exist alongside the retained one');

      const secondEnd = env.run(['session', 'end', '--json', '--topic', 'T-draftonly']);
      assert.strictEqual(secondEnd.status, 0, `expected draft-only session to end: ${secondEnd.stderr}`);
      const parsed = JSON.parse(secondEnd.stdout);
      assert.strictEqual(parsed.status, 'recorded');
      assert.strictEqual(env.listSessions().confirmed.length, 2);
      assert.strictEqual(env.listSessions().drafts.length, 0);
    });

    test('B4.20: a retained consumed checkpoint refreshed at the same path is consumed by the next session end', async () => {
      env.createTopics(['T-refresh-e2e']);
      env.run(['session', 'draft', '--topic', 'T-refresh-e2e']);
      const [draftName] = env.listSessions().drafts;
      assert.ok(draftName !== undefined);
      const draftAbs = path.join(env.vaultDir, '.palee', 'sessions', draftName);

      const lock = new Lock(env.vaultDir, draftAbs);
      try {
        await lock.acquire();
        const firstEnd = env.run(['session', 'end', '--json', '--topic', 'T-refresh-e2e']);
        assert.strictEqual(firstEnd.status, 0);
      } finally {
        lock.release();
      }
      assert.deepStrictEqual(env.listSessions().drafts, [draftName]);
      assert.strictEqual(env.listSessions().confirmed.length, 1);

      const draftId = draftName.replace(/\.md$/, '');
      await writeDraftCheckpoint(
        env.vaultDir,
        draftId,
        { topic_id: 'T-refresh-e2e', started_at: new Date().toISOString() },
        'Refreshed checkpoint notes at same path'
      );

      const secondEnd = env.run(['session', 'end', '--json', '--topic', 'T-refresh-e2e']);
      assert.strictEqual(secondEnd.status, 0, `expected refreshed checkpoint to end a new session: ${secondEnd.stderr}`);
      const parsed = JSON.parse(secondEnd.stdout);
      assert.strictEqual(parsed.status, 'recorded');
      assert.deepStrictEqual(parsed.consumed_drafts, [draftName]);
      assert.strictEqual(env.listSessions().confirmed.length, 2);
      assert.strictEqual(env.listSessions().drafts.length, 0);
    });

    test('B4.21: lock-blocked recovery save followed by lock release and session end creates no duplicate note', async () => {
      const topicId = 'T-save-then-end';
      env.createTopics([topicId]);

      // 1. Create a draft without starting an active session.
      const draftCmd = env.run(['session', 'draft', '--json', '--topic', topicId]);
      assert.strictEqual(draftCmd.status, 0, `${draftCmd.stdout}${draftCmd.stderr}`);
      const [draftName] = env.listSessions().drafts;
      assert.ok(draftName !== undefined);
      const draftAbs = path.join(env.vaultDir, '.palee', 'sessions', draftName);
      const draftSnapshot = fs.readFileSync(draftAbs, 'utf8');
      const activeMarkerPath = path.join(env.vaultDir, '.palee', 'active-session.md');
      assert.strictEqual(fs.existsSync(activeMarkerPath), false, 'no active-session marker before start');

      // 2. Hold the draft's target lock and 3. run interactive session start choosing Save.
      const lock = new Lock(env.vaultDir, draftAbs);
      try {
        await lock.acquire();
        const startRes = await env.runInteractive(
          ['session', 'start', '--interactive', '--topic', topicId],
          [{ waitFor: /\[R\]esume\s+\[S\]ave as session/, write: 's\n' }]
        );

        // 4. Verify completed note written, draft remains, incomplete recovery exit 2, no active-session marker.
        assert.strictEqual(startRes.status, 2, `${startRes.stdout}${startRes.stderr}`);
        assert.match(startRes.stderr, /Draft recovery was not completed/);
        assert.match(startRes.stderr, /a locked draft was left for its holder/);
        assert.doesNotMatch(startRes.stderr, /stdin closed/);
        assert.doesNotMatch(startRes.stderr, /a draft changed during save/);
        assert.doesNotMatch(startRes.stdout, /PALEE Session Started/);
      } finally {
        lock.release();
      }

      const afterStartSessions = env.listSessions();
      assert.strictEqual(afterStartSessions.confirmed.length, 1, 'locked save must still persist the completed note');
      assert.deepStrictEqual(afterStartSessions.drafts, [draftName], 'locked draft must stay on disk');
      assert.strictEqual(fs.readFileSync(draftAbs, 'utf8'), draftSnapshot, 'leftover draft must remain unchanged');
      assert.strictEqual(fs.existsSync(activeMarkerPath), false, 'incomplete recovery must not create an active-session marker');

      const [savedNoteName] = afterStartSessions.confirmed;
      assert.ok(savedNoteName !== undefined);
      const savedNote = env.readTopic(path.join('.palee', 'sessions', savedNoteName));
      assert.strictEqual(savedNote.frontmatter?.topic_id, topicId);
      assert.strictEqual(savedNote.frontmatter?.status, 'completed');
      const expectedMarker = `Draft checkpoint: ${draftName} [fingerprint: ${computeFingerprint(draftSnapshot)}]`;
      assert.ok(savedNote.body.includes(expectedMarker), `expected versioned checkpoint marker '${expectedMarker}' in saved note`);
      assert.strictEqual(env.readHotMemory()?.frontmatter?.active_topic ?? null, null);
      assert.strictEqual(env.readHotMemory()?.frontmatter?.last_session, savedNoteName.replace(/\.md$/, ''));

      // 5. Release lock and run session end for T.
      const endRes = env.run(['session', 'end', '--json', '--topic', topicId]);

      // 6. Verify no second completed note is created for the unchanged checkpoint.
      assert.strictEqual(endRes.status, 2, `${endRes.stdout}${endRes.stderr}`);
      assert.strictEqual(endRes.stdout, '', 'refused end must emit no recorded session payload');
      assert.match(endRes.stderr, /no active session/);

      const afterEndSessions = env.listSessions();
      assert.deepStrictEqual(afterEndSessions.confirmed, afterStartSessions.confirmed, 'session end must not create a second completed note');
      assert.deepStrictEqual(afterEndSessions.drafts, [draftName]);
      assert.strictEqual(fs.existsSync(activeMarkerPath), false);
      const index = env.readSessionIndex();
      assert.ok(index !== null);
      assert.match(index.raw, /Total Sessions: 1/);
    });

    test('B4.22: lock-blocked recovery save retires cleanly on a subsequent interactive Save retry without duplicating the note', async () => {
      const topicId = 'T-save-then-retry';
      env.createTopics([topicId]);
      env.run(['session', 'draft', '--topic', topicId]);
      const [draftName] = env.listSessions().drafts;
      assert.ok(draftName !== undefined);
      const draftAbs = path.join(env.vaultDir, '.palee', 'sessions', draftName);

      const lock = new Lock(env.vaultDir, draftAbs);
      try {
        await lock.acquire();
        const blockedRes = await env.runInteractive(
          ['session', 'start', '--interactive', '--topic', topicId],
          [{ waitFor: /\[R\]esume\s+\[S\]ave as session/, write: 's\n' }]
        );
        assert.strictEqual(blockedRes.status, 2, `${blockedRes.stdout}${blockedRes.stderr}`);
      } finally {
        lock.release();
      }
      const firstConfirmed = env.listSessions().confirmed;
      assert.strictEqual(firstConfirmed.length, 1);

      const retryRes = await env.runInteractive(
        ['session', 'start', '--interactive', '--topic', topicId],
        [{ waitFor: /\[R\]esume\s+\[S\]ave as session/, write: 's\n' }]
      );
      assert.strictEqual(retryRes.status, 0, `${retryRes.stdout}${retryRes.stderr}`);
      assert.match(retryRes.stdout, /PALEE Session Started/);
      assert.deepStrictEqual(env.listSessions().confirmed, firstConfirmed, 'unchanged Save retry must reuse the completed note');
      assert.deepStrictEqual(env.listSessions().drafts, [], 'unlocked Save retry must retire the draft');
      const activeSession = env.readTopic(path.join('.palee', 'active-session.md'));
      assert.strictEqual(activeSession.frontmatter?.topic_id, topicId);
    });

    test('B4.23: interactive Save stores the notes of a lock-retained session-end checkpoint', async () => {
      const topicId = 'T-end-then-save';
      env.createTopics([topicId]);
      env.run(['session', 'draft', '--topic', topicId]);
      const [draftName] = env.listSessions().drafts;
      assert.ok(draftName !== undefined);
      const draftAbs = path.join(env.vaultDir, '.palee', 'sessions', draftName);

      const lock = new Lock(env.vaultDir, draftAbs);
      try {
        await lock.acquire();
        const endRes = env.run(['session', 'end', '--json', '--topic', topicId]);
        assert.strictEqual(endRes.status, 0, `${endRes.stdout}${endRes.stderr}`);
      } finally {
        lock.release();
      }
      const firstConfirmed = env.listSessions().confirmed;
      assert.strictEqual(firstConfirmed.length, 1);
      assert.deepStrictEqual(env.listSessions().drafts, [draftName]);

      const saveRes = await env.runInteractive(
        ['session', 'start', '--interactive', '--topic', topicId],
        [{ waitFor: /\[R\]esume\s+\[S\]ave as session/, write: 's\n' }]
      );
      assert.strictEqual(saveRes.status, 0, `${saveRes.stdout}${saveRes.stderr}`);
      assert.match(saveRes.stdout, /PALEE Session Started/);
      // The session-end note records the checkpoint as consumed but never copies the
      // draft's notes, so an explicit "Save as session" must store them. Reusing that
      // summary note would retire the draft and lose the writing (#565 review).
      const afterSave = env.listSessions().confirmed;
      assert.strictEqual(afterSave.length, firstConfirmed.length + 1, 'interactive Save must store the notes');
      const savedNote = afterSave.find((name) => !firstConfirmed.includes(name));
      assert.ok(savedNote !== undefined);
      assert.match(
        env.readTopic(path.join('.palee', 'sessions', savedNote)).raw,
        /Draft learning notes for/,
        'the notes survive in the new session note'
      );
      assert.deepStrictEqual(env.listSessions().drafts, [], 'interactive Save must retire the leftover draft');
      const index = env.readSessionIndex();
      assert.ok(index !== null);
      assert.match(index.raw, /Total Sessions: 2/);
    });

    test('B4.24: a consumed draft left by a lock-skipped end does not block a non-interactive start', async () => {
      const topicId = 'T-noninteractive-consumed';
      env.createTopics([topicId]);
      env.run(['session', 'draft', '--topic', topicId]);
      const [draftName] = env.listSessions().drafts;
      assert.ok(draftName !== undefined);
      const draftAbs = path.join(env.vaultDir, '.palee', 'sessions', draftName);

      const lock = new Lock(env.vaultDir, draftAbs);
      try {
        await lock.acquire();
        const endRes = env.run(['session', 'end', '--json', '--topic', topicId]);
        assert.strictEqual(endRes.status, 0, `${endRes.stdout}${endRes.stderr}`);
      } finally {
        lock.release();
      }
      // The end recorded this checkpoint as consumed; cleanup skipped it while locked.
      assert.deepStrictEqual(env.listSessions().drafts, [draftName]);

      const startRes = env.run(['session', 'start', '--json', '--topic', topicId]);
      assert.strictEqual(startRes.status, 0, `${startRes.stdout}${startRes.stderr}`);
      const doc = JSON.parse(startRes.stdout) as { status: string };
      assert.strictEqual(
        doc.status,
        'started',
        'a draft a completed session already consumed must not block a non-interactive start'
      );
    });

    test('B4.25: a draft refreshed after its end marker still blocks a non-interactive start', async () => {
      const topicId = 'T-refreshed-marker';
      env.createTopics([topicId]);
      env.run(['session', 'draft', '--topic', topicId]);
      const [draftName] = env.listSessions().drafts;
      assert.ok(draftName !== undefined);
      const draftAbs = path.join(env.vaultDir, '.palee', 'sessions', draftName);

      // Refresh the draft's bytes: the revision a completed note recorded is no longer
      // the revision on disk (what a lock-skipped cleanup retains as a mismatch).
      fs.writeFileSync(
        draftAbs,
        fs.readFileSync(draftAbs, 'utf8').replace('Draft learning notes', 'Refreshed notes'),
        'utf8'
      );
      const sessionId = 'S-20260101T000000-00000200';
      fs.writeFileSync(
        path.join(env.vaultDir, '.palee', 'sessions', `${sessionId}.md`),
        [
          '---',
          'palee_schema: 1',
          `session_id: ${sessionId}`,
          `topic_id: ${topicId}`,
          'started_at: "2026-01-01T00:00:00.000Z"',
          'ended_at: "2026-01-01T00:05:00.000Z"',
          'duration_minutes: 5',
          'status: completed',
          '---',
          `# Session: ${sessionId}`,
          '',
          // Records a different revision than the one on disk.
          `Draft checkpoint: ${draftName} [fingerprint: ${'0'.repeat(64)}]`,
          '',
        ].join('\n'),
        'utf8'
      );

      const startRes = env.run(['session', 'start', '--json', '--topic', topicId]);
      assert.strictEqual(startRes.status, 2, `${startRes.stdout}${startRes.stderr}`);
      const doc = JSON.parse(startRes.stdout) as { status: string };
      // The deciding assertion: a path-only match would call this consumed, but the
      // recorded revision is not the one on disk, so the checkpoint is unconfirmed.
      assert.strictEqual(doc.status, 'drafts_pending', 'a refreshed revision must still block');
    });

    test('B4.7: interactive menu commits save for the first draft and resume for the second', async () => {
      env.createTopics(['T-mixed-first', 'T-mixed-second']);
      env.run(['session', 'draft', '--topic', 'T-mixed-first']);
      env.run(['session', 'draft', '--topic', 'T-mixed-second']);
      const draftsBefore = env.listSessions().drafts;
      assert.strictEqual(draftsBefore.length, 2);
      // Whole-file snapshots: comparing parsed frontmatter alone would miss a
      // body rewrite or truncation on the draft that must stay untouched.
      const snapshots = new Map<string, string>(
        draftsBefore.map((name) => [name, env.readTopic(path.join('.palee', 'sessions', name)).raw])
      );

      // Answer each menu turn as it is emitted. The loop commits each draft as
      // it is answered, so draft 1 is durable history while draft 2 is still
      // being offered the menu. The second arm is `resume`, not `ignore`:
      // resume is also a no-op on disk, but unlike ignore it is indistinguishable
      // from "prompt never answered", which would let this test pass when only
      // the first input line was ever consumed.
      const startRes = await env.runInteractive(
        // #546: the start names its topic, since a topicless start with no active
        // topic would refuse once the menu resolved.
        ['session', 'start', '--interactive', '--topic', 'T-mixed-first'],
        [
          { waitFor: /Draft: DRAFT-S-[0-9a-f]+\.md/, write: 's\n' },
          { waitFor: /Draft: DRAFT-S-[0-9a-f]+\.md/, write: 'r\n' },
        ]
      );
      assert.strictEqual(startRes.status, 0);

      // One `Draft:` banner per checkpoint, in the order getDrafts() surfaced them
      const prompted = (startRes.stdout.match(/Draft: (DRAFT-S-[0-9a-f]+)\.md/g) ?? [])
        .map((line) => line.slice('Draft: '.length));
      assert.strictEqual(prompted.length, 2, 'Both drafts must be offered to the menu');
      assert.deepStrictEqual([...prompted].sort(), [...draftsBefore].sort());
      const [firstPrompted, secondPrompted] = prompted;
      assert.ok(firstPrompted !== undefined && secondPrompted !== undefined);
      assert.notStrictEqual(firstPrompted, secondPrompted);
      // The banner is only reached once every draft has been answered, so it
      // proves the second input line landed on a live prompt in this single run.
      assert.match(startRes.stdout, /PALEE Session Started/);

      // Only the draft answered with 's' was converted; the other is untouched
      const sessions = env.listSessions();
      assert.strictEqual(sessions.confirmed.length, 1, 'Exactly one draft may be converted');
      assert.deepStrictEqual(sessions.drafts, [secondPrompted]);
      assert.ok(!fs.existsSync(path.join(env.vaultDir, '.palee', 'sessions', firstPrompted)));
      assert.strictEqual(
        env.readTopic(path.join('.palee', 'sessions', secondPrompted)).raw,
        snapshots.get(secondPrompted),
        'The resumed draft must be byte-for-byte untouched'
      );

      const [convertedName] = sessions.confirmed;
      assert.ok(convertedName !== undefined);
      const converted = env.readTopic(path.join('.palee', 'sessions', convertedName));
      const firstTopicId = (snapshots.get(firstPrompted)!.match(/^topic_id: "?([Tt]-[a-z-]+)"?$/m) ?? [])[1];
      assert.ok(firstTopicId, 'First draft snapshot should carry its topic_id');
      assert.strictEqual(converted.frontmatter?.topic_id, firstTopicId);
      const index = env.readSessionIndex();
      assert.ok(index, 'index.md should be regenerated by the save arm');
      assert.match(index.raw, new RegExp(`Topic: ${String(converted.frontmatter?.topic_id)}`));
      assert.ok(!index.raw.includes(secondPrompted.replace(/\.md$/, '')), 'Drafts never appear in index.md');
    });

    test('B4.8: unmatched draft recovery input re-prompts the menu without resolving the draft', async () => {
      env.createTopics(['T-reprompt-test']);
      env.run(['session', 'draft', '--topic', 'T-reprompt-test']);
      const draftsBefore = env.listSessions().drafts;
      assert.strictEqual(draftsBefore.length, 1);

      // Anything other than r/s/d/i falls back through the loop: wait for the
      // first rendering, feed a non-answer, and confirm a second rendering
      // appears. Closing stdin afterwards ends the run at EOF.
      const startRes = await env.runInteractive(
        ['session', 'start', '--interactive'],
        [{ waitFor: /\[R\]esume\s+\[S\]ave as session/, write: 'x\n' }]
      );
      assert.strictEqual(startRes.status, 2, 'A re-prompt that ends at EOF resolves nothing');
      assert.match(startRes.stderr, /stdin closed/);
      const prompts = (startRes.stdout.match(/\[R\]esume\s+\[S\]ave as session/g) ?? []).length;
      assert.ok(prompts >= 2, `Unmatched input must re-prompt, saw ${prompts} prompt(s)`);

      const sessions = env.listSessions();
      assert.deepStrictEqual(sessions.drafts, draftsBefore, 'Draft must stay pending after unmatched input');
      assert.strictEqual(sessions.confirmed.length, 0);
    });

    test('B4.9: EOF reached mid-menu exits 2 and leaves the never-answered draft pending', async () => {
      env.createTopics(['T-eof-partial', 'T-eof-unanswered']);
      env.run(['session', 'draft', '--topic', 'T-eof-partial']);
      env.run(['session', 'draft', '--topic', 'T-eof-unanswered']);
      const draftsBefore = env.listSessions().drafts;
      assert.strictEqual(draftsBefore.length, 2);
      const snapshots = new Map<string, string>(
        draftsBefore.map((name) => [name, env.readTopic(path.join('.palee', 'sessions', name)).raw])
      );

      // One answer only: the helper closes stdin when the queue drains, so the
      // remaining draft is met by EOF instead of an endless re-prompt (INV-43).
      const startRes = await env.runInteractive(
        ['session', 'start', '--interactive'],
        [{ waitFor: /Draft: DRAFT-S-[0-9a-f]+\.md/, write: 's\n' }]
      );
      assert.strictEqual(startRes.status, 2, 'EOF with a draft left unanswered must not report success');
      assert.match(startRes.stderr, /stdin closed/);
      assert.ok(
        !startRes.stdout.includes('PALEE Session Started'),
        'No session may start while a checkpoint is unresolved'
      );

      const sessions = env.listSessions();
      assert.strictEqual(sessions.confirmed.length, 1, 'The answered draft must still be saved');
      assert.strictEqual(sessions.drafts.length, 1, 'The unanswered draft must stay pending');
      const [pending] = sessions.drafts;
      assert.ok(pending !== undefined);
      const answered = draftsBefore.find((name) => name !== pending);
      assert.ok(answered, 'Both checkpoints must be known before the run');
      assert.strictEqual(
        env.readTopic(path.join('.palee', 'sessions', pending)).raw,
        snapshots.get(pending),
        'EOF must leave the pending draft byte-identical'
      );
      assert.ok(
        startRes.stderr.includes(pending),
        `stderr must name the unresolved checkpoint ${pending}: ${startRes.stderr}`
      );
      assert.ok(
        !startRes.stderr.includes(answered),
        'A checkpoint resolved by the menu must not be reported as unresolved'
      );
    });

    test('B4.10: stdin closing before any answer leaves every draft pending and exits 2', async () => {
      env.createTopics(['T-eof-none-1', 'T-eof-none-2']);
      env.run(['session', 'draft', '--topic', 'T-eof-none-1']);
      env.run(['session', 'draft', '--topic', 'T-eof-none-2']);
      const draftsBefore = env.listSessions().drafts;
      assert.strictEqual(draftsBefore.length, 2);
      const snapshots = new Map<string, string>(
        draftsBefore.map((name) => [name, env.readTopic(path.join('.palee', 'sessions', name)).raw])
      );

      // The empty write ends stdin without answering: `write: ''` queues no
      // bytes, so the first prompt is what EOF arrives after. INV-43.
      const startRes = await env.runInteractive(
        ['session', 'start', '--interactive'],
        [{ waitFor: /\[R\]esume\s+\[S\]ave as session/, write: '' }]
      );
      assert.strictEqual(startRes.status, 2);
      assert.match(startRes.stderr, /stdin closed/);
      assert.ok(!startRes.stdout.includes('PALEE Session Started'));

      const sessions = env.listSessions();
      assert.deepStrictEqual(sessions.drafts, draftsBefore, 'EOF must never auto-discard a draft');
      assert.strictEqual(sessions.confirmed.length, 0);
      for (const name of draftsBefore) {
        assert.strictEqual(
          env.readTopic(path.join('.palee', 'sessions', name)).raw,
          snapshots.get(name),
          `${name} must be byte-identical after an unanswered menu`
        );
        assert.ok(startRes.stderr.includes(name), `stderr must name unresolved checkpoint ${name}`);
      }
    });
  });

  // =========================================================================
  // 5. Corrupt YAML & Malformed Files Handling
  // =========================================================================
  describe('Corrupt YAML & File Damage Handling', () => {
    test('B5.1: corrupted hot.md is automatically rebuilt on session start', () => {
      env.createTopics(['T-rebuild-on-start']);
      const paleeDir = path.join(env.vaultDir, '.palee');
      fs.mkdirSync(paleeDir, { recursive: true });
      fs.writeFileSync(path.join(paleeDir, 'hot.md'), '---\nbroken: [ { invalid yaml\n---\n# Corrupt\n', 'utf8');

      // #546: the start names its topic — a topicless start on this vault would
      // still rebuild hot.md, but then refuse at exit 2 with no active topic.
      const res = env.run(['session', 'start', '--topic', 'T-rebuild-on-start']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /PALEE Session Started/);

      const hot = env.readHotMemory();
      assert.ok(hot);
      assert.strictEqual(hot.frontmatter?.palee_schema, 1);
    });

    test('B5.2: zero-byte markdown note in vault is safely skipped by loader', () => {
      const zeroFile = path.join(env.vaultDir, 'empty.md');
      fs.writeFileSync(zeroFile, '', 'utf8');

      const res = env.run(['dashboard', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.total_topics, 0);
    });

    test('B5.3: note with non-PALEE frontmatter is ignored by loadTopics', () => {
      env.createTopic('regular-obsidian-note.md', {
        tags: ['journal', 'daily'],
        date: '2026-08-30',
      });
      // Note lacks palee_id or palee_schema
      const rawPath = path.join(env.vaultDir, 'regular-obsidian-note.md');
      fs.writeFileSync(rawPath, '---\ntags: [journal]\ndate: 2026-08-30\n---\n# Daily Note\nToday was productive.', 'utf8');

      const res = env.run(['dashboard', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.total_topics, 0);
    });

    test('B5.4: note with malformed dates in frontmatter does not crash progress command', () => {
      env.createTopic('bad-date.md', {
        palee_id: 'T-bad-date',
        title: 'Bad Date Note',
        assessed_at: 'NOT_A_VALID_DATE_STRING',
        last_reviewed_at: 'GARBAGE_DATE_2026',
      });

      const res = env.run(['progress', '--topic', 'T-bad-date']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /Progress for: Bad Date Note/);
      assert.match(res.stdout, /Last Assessed: NOT_A_VALID_DATE_STRING/);
    });

    test('B5.5: corrupt YAML in roadmap source reports parsing error', () => {
      const corruptRoadmap = path.join(env.tempDir, 'corrupt.yaml');
      fs.writeFileSync(corruptRoadmap, 'topics: [ { invalid yaml without closing', 'utf8');

      const res = env.run(['roadmap', '--from', corruptRoadmap, '--yes']);
      assert.strictEqual(res.status, 2);
      assert.match(res.stderr, /Error:/);
    });
  });

  // =========================================================================
  // 6. Concurrent Locks & OCC Conflict Boundaries
  // =========================================================================
  describe('Concurrency & Lock Boundaries', () => {
    test('B6.1: adopt command exits with code 4 on lock contention', async () => {
      const adoptFile = path.join(env.vaultDir, 'to-adopt.md');
      fs.writeFileSync(adoptFile, '# Unadopted Note\nSome content.', 'utf8');

      const lock = new Lock(env.vaultDir, adoptFile);
      await lock.acquire();

      try {
        const res = env.run(['adopt', 'to-adopt.md', '--yes']);
        assert.strictEqual(res.status, 4, 'Adopt on locked note must exit with code 4');
        assert.match(res.stderr, /conflict|lock/i);
      } finally {
        lock.release();
      }
    });

    test('B6.2: roadmap command exits with code 4 on target note lock contention', async () => {
      const roadmapFile = path.join(env.tempDir, 'lock-roadmap.yaml');
      const targetNote = path.join(env.vaultDir, 'locked-target.md');
      fs.writeFileSync(roadmapFile, `
topics:
  - id: T-lock-target
    title: Lock Target
    path: locked-target.md
`, 'utf8');

      const lock = new Lock(env.vaultDir, targetNote);
      await lock.acquire();

      try {
        const res = env.run(['roadmap', '--from', roadmapFile, '--yes']);
        assert.strictEqual(res.status, 4, 'Roadmap on locked note must exit with code 4');
        assert.match(res.stderr, /conflict|lock/i);
      } finally {
        lock.release();
      }
    });

    test('B6.3: review command exits with code 4 when note is modified on disk right before review', async () => {
      const topicPath = env.createTopic('concurrent-edit.md', {
        palee_id: 'T-conc-edit',
        title: 'Concurrent Edit Topic',
      });

      // 1. Acquire lock on the topic to simulate concurrent edit / lock collision
      const lock = new Lock(env.vaultDir, topicPath);
      await lock.acquire();

      try {
        const conflictRes = env.run(['review', 'T-conc-edit', '4']);
        assert.strictEqual(conflictRes.status, 4, 'Review on locked note must exit with code 4');
        assert.match(conflictRes.stderr, /conflict|lock/i);
      } finally {
        lock.release();
      }

      // 2. Modify note on disk to verify subsequent review succeeds
      env.updateTopic('concurrent-edit.md', {
        difficulty: 'advanced',
      }, 'Updated body after OCC conflict.');

      // 3. Normal review succeeds on modified content
      const successRes = env.run(['review', 'T-conc-edit', '4']);
      assert.strictEqual(successRes.status, 0);
      assert.match(successRes.stdout, /Review recorded/);

      const note = env.readTopic('concurrent-edit.md');
      assert.strictEqual(note.frontmatter?.repetition, 1);
      assert.strictEqual(note.frontmatter?.difficulty, 'advanced');
    });
  });

  // =========================================================================
  // 7. Invalid Roadmap Schemas & Validation Matrix
  // =========================================================================
  describe('Invalid Roadmap Schemas & Validation Matrix', () => {
    test('B7.1: roadmap without topics property exits with code 2', () => {
      const emptyRoadmap = path.join(env.tempDir, 'no-topics.yaml');
      fs.writeFileSync(emptyRoadmap, 'title: Empty Roadmap\nversion: 1\n', 'utf8');

      const res = env.run(['roadmap', '--from', emptyRoadmap, '--yes']);
      assert.strictEqual(res.status, 2);
      assert.match(res.stderr, /topics/i);
    });

    test('B7.2: roadmap with non-existent roadmap file exits with code 2', () => {
      const res = env.run(['roadmap', '--from', path.join(env.tempDir, 'does-not-exist.yaml'), '--yes']);
      assert.strictEqual(res.status, 2);
      assert.match(res.stderr, /Roadmap file not found/);
    });

    test('B7.3: roadmap with duplicate topic IDs exits with code 3', () => {
      const dupRoadmap = path.join(env.tempDir, 'duplicate-ids.yaml');
      fs.writeFileSync(dupRoadmap, `
topics:
  - id: T-dup
    title: Dup 1
    path: dup1.md
  - id: T-dup
    title: Dup 2
    path: dup2.md
`, 'utf8');

      const res = env.run(['roadmap', '--from', dupRoadmap, '--yes']);
      assert.strictEqual(res.status, 3);
      assert.match(res.stderr, /Duplicate topic ID: T-dup/);
    });

    test('B7.3b: id-less roadmap topics report the missing field, not a phantom duplicate', () => {
      // An id-less topic was still added to the seen-sets, so the second one was
      // reported twice — once for the genuinely missing field, once as
      // `Duplicate topic ID: undefined`, which is not a thing the learner typed.
      const noIdRoadmap = path.join(env.tempDir, 'no-ids.yaml');
      fs.writeFileSync(noIdRoadmap, `
topics:
  - title: No Id One
    path: one.md
  - title: No Id Two
    path: two.md
`, 'utf8');

      const res = env.run(['roadmap', '--from', noIdRoadmap, '--yes']);
      assert.strictEqual(res.status, 3);
      assert.match(res.stderr, /Topic missing "id" field/);
      assert.doesNotMatch(res.stderr, /Duplicate topic ID: undefined/);
      assert.doesNotMatch(res.stderr, /Duplicate path: undefined/);
    });

    test('B7.4: roadmap with duplicate file paths exits with code 3', () => {
      const dupPathRoadmap = path.join(env.tempDir, 'duplicate-paths.yaml');
      fs.writeFileSync(dupPathRoadmap, `
topics:
  - id: T-first
    title: First
    path: same-file.md
  - id: T-second
    title: Second
    path: same-file.md
`, 'utf8');

      const res = env.run(['roadmap', '--from', dupPathRoadmap, '--yes']);
      assert.strictEqual(res.status, 3);
      assert.match(res.stderr, /Duplicate path: same-file.md/);
    });

    test('B7.5: roadmap with invalid difficulty level exits with code 3', () => {
      const badDiffRoadmap = path.join(env.tempDir, 'bad-diff.yaml');
      fs.writeFileSync(badDiffRoadmap, `
topics:
  - id: T-diff
    title: Diff Topic
    path: diff.md
    difficulty: super-expert
`, 'utf8');

      const res = env.run(['roadmap', '--from', badDiffRoadmap, '--yes']);
      assert.strictEqual(res.status, 3);
      assert.match(res.stderr, /Invalid difficulty/);
    });

    test('B7.6: roadmap with missing dependency ID in vault or roadmap exits with code 3', () => {
      const missingDepRoadmap = path.join(env.tempDir, 'missing-dep.yaml');
      fs.writeFileSync(missingDepRoadmap, `
topics:
  - id: T-child
    title: Child Topic
    path: child.md
    depends_on: [T-non-existent-parent]
`, 'utf8');

      const res = env.run(['roadmap', '--from', missingDepRoadmap, '--yes']);
      assert.strictEqual(res.status, 3);
      assert.match(res.stderr, /depends on missing topic: T-non-existent-parent/);
    });

    test('B7.7: roadmap with 3-node dependency cycle exits with code 3 and traces path', () => {
      const triangleCycle = path.join(env.tempDir, 'triangle-cycle.yaml');
      fs.writeFileSync(triangleCycle, `
topics:
  - id: T-A
    title: A
    path: a.md
    depends_on: [T-C]
  - id: T-B
    title: B
    path: b.md
    depends_on: [T-A]
  - id: T-C
    title: C
    path: c.md
    depends_on: [T-B]
`, 'utf8');

      const res = env.run(['roadmap', '--from', triangleCycle, '--yes']);
      assert.strictEqual(res.status, 3);
      assert.match(res.stderr, /Dependency cycle detected/);
    });
  });

  // =========================================================================
  // 8. Frontmatter Normalization & Missing Field Defaults
  // =========================================================================
  describe('Frontmatter Missing Field Defaults', () => {
    test('B8.1: note missing topic_mastery defaults to 0.0 without NaN', () => {
      env.createTopic('no-mastery.md', {
        palee_id: 'T-no-mast',
        title: 'No Mastery Note',
      });

      const res = env.run(['dashboard', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.new, 1);
      assert.strictEqual(parsed.mastered, 0);
    });

    test('B8.2: note missing ease_factor defaults to 2.5 during review', () => {
      env.createTopic('no-ease.md', {
        palee_id: 'T-no-ease',
        title: 'No Ease Note',
      });

      const res = env.run(['review', 'T-no-ease', '4']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /New ease factor:\s+2\.5/);
    });

    test('B8.3: note missing repetition and lapses defaults to 0', () => {
      env.createTopic('no-reps.md', {
        palee_id: 'T-no-reps',
        title: 'No Reps Note',
      });

      const res = env.run(['progress', '--topic', 'T-no-reps', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.repetition, 0);
      assert.strictEqual(parsed.lapses, 0);
    });

    test('B8.4: note missing difficulty defaults to intermediate', () => {
      env.createTopic('no-diff.md', {
        palee_id: 'T-no-diff',
        title: 'No Diff Note',
      });

      const res = env.run(['progress', '--topic', 'T-no-diff', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.difficulty, 'intermediate');
    });

    test('B8.5: note with string mastery coerces to number and clamps between 0.0 and 1.0', () => {
      env.createTopic('clamped.md', {
        palee_id: 'T-clamped',
        title: 'Clamped Note',
        topic_mastery: 1.5,
      });

      const res = env.run(['progress', '--topic', 'T-clamped', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.mastery, 1.0, 'Mastery > 1.0 must clamp to 1.0');
    });
  });

  // =========================================================================
  // 9. Extreme Titles, Unicode & Deeply Nested Paths
  // =========================================================================
  describe('Extreme Titles, Unicode & Deeply Nested Paths', () => {
    test('B9.1: max length title (200 characters) is handled cleanly', () => {
      const longTitle = 'A'.repeat(200);
      env.createTopic('long-title.md', {
        palee_id: 'T-long-title',
        title: longTitle,
      });

      const res = env.run(['progress', '--topic', 'T-long-title']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /Progress for: A{50,}/);
    });

    test('B9.2: special characters in topic IDs (hyphens, dots, underscores, pluses)', () => {
      env.createTopic('special-id.md', {
        palee_id: 'T-c++_v2.0-core',
        title: 'C++ Version 2.0 Core',
      });

      const res = env.run(['progress', '--topic', 'T-c++_v2.0-core']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /Progress for: C\+\+ Version 2\.0 Core/);
    });

    test('B9.3: unicode in topic notes (emojis, CJK, accents) preserves byte integrity', () => {
      const unicodeBody = '## 学习笔记 🚀\n\n- 概念: 深度学习\n- Réflexion: Überprüfung und Erklärung\n';
      env.createTopic('unicode.md', {
        palee_id: 'T-unicode',
        title: 'Unicode 学习 🎯',
      }, unicodeBody);

      env.run(['review', 'T-unicode', '5']);
      const note = env.readTopic('unicode.md');
      assert.match(note.body, /学习笔记 🚀/);
      assert.match(note.body, /Überprüfung/);
    });

    test('B9.4: deeply nested directory path (6 levels deep) is discovered and managed', () => {
      env.createTopic('level1/level2/level3/level4/level5/deep.md', {
        palee_id: 'T-deep-nest',
        title: 'Deep Nested Topic',
      });

      const res = env.run(['dashboard', '--json']);
      assert.strictEqual(res.status, 0);
      const parsed = JSON.parse(res.stdout);
      assert.strictEqual(parsed.total_topics, 1);
    });
  });

  // =========================================================================
  // 10. Vault Path Boundaries & CLI Options
  // =========================================================================
  describe('Vault Path & Configuration Boundaries', () => {
    test('B10.1: config show displays current vault and AI provider', () => {
      const res = env.run(['config', 'show']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /Vault Path:/);
    });

    test('B10.2: config set-vault with non-existent directory returns exit code 2', () => {
      const res = env.run(['config', 'set-vault', path.join(env.tempDir, 'does-not-exist')]);
      assert.strictEqual(res.status, 2);
      assert.match(res.stderr, /vault path does not exist/);
    });

    test('B10.3: config set-vault with a file instead of a directory returns exit code 2', () => {
      const dummyFile = path.join(env.tempDir, 'dummy.txt');
      fs.writeFileSync(dummyFile, 'file content', 'utf8');

      const res = env.run(['config', 'set-vault', dummyFile]);
      assert.strictEqual(res.status, 2);
      assert.match(res.stderr, /vault path is not a directory/);
    });

    test('B10.4: config set-provider stores AI provider name', () => {
      const res = env.run(['config', 'set-provider', 'anthropic']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /AI provider set to: anthropic/);
    });

    test('B10.5: config set-model stores model name', () => {
      const res = env.run(['config', 'set-model', 'claude-3-5-sonnet']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /Model set to: claude-3-5-sonnet/);
    });

    test('B10.6: unknown CLI command reports the error and exits with usage code 2', () => {
      const res = env.run(['unknown-command-xyz']);
      assert.strictEqual(res.status, 2, 'exit 1 is reserved for partial roadmap import');
      assert.match(res.stderr, /error: unknown command/i);
      const reported = res.stderr.match(/error: unknown command/g) ?? [];
      assert.strictEqual(reported.length, 1, 'commander prints the error; the handler must not repeat it');
    });

    // Commander emits its own usage errors before any handler runs, so these
    // bypass the per-handler ExitCode mapping entirely (#192).
    test('B10.7: unknown option on a subcommand exits 2, not the partial-import code', () => {
      const res = env.run(['next', '--bogus-flag']);
      assert.strictEqual(res.status, 2);
      assert.match(res.stderr, /unknown option/i);
    });

    test('B10.8: missing required argument exits 2', () => {
      const res = env.run(['review']);
      assert.strictEqual(res.status, 2);
      assert.match(res.stderr, /missing required argument/i);
    });

    test('B10.9: bare invocation prints help once and exits 0', () => {
      const res = env.run([]);
      assert.strictEqual(res.status, 0);
      // Commander routes the no-command help through its error output; an
      // explicit --help goes to stdout (B10.10).
      assert.match(res.stderr, /Usage: palee/);
      const helpBlocks = res.stderr.match(/Usage: palee/g) ?? [];
      assert.strictEqual(helpBlocks.length, 1, 'help must not be printed twice');
    });

    test('B10.10: --help and --version are informational exits, not usage errors', () => {
      const help = env.run(['--help']);
      assert.strictEqual(help.status, 0);
      assert.match(help.stdout, /Usage: palee/);

      const version = env.run(['--version']);
      assert.strictEqual(version.status, 0);
      assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+$/);
    });
  });

  // =========================================================================
  // 11. Review Quality Rating Boundary Values
  // =========================================================================
  describe('Review Quality Rating Boundaries', () => {
    test('B11.1: review quality 0 (complete blackout) resets repetition and interval to 1', () => {
      env.createTopic('blackout.md', {
        palee_id: 'T-blackout',
        title: 'Blackout Topic',
        repetition: 5,
        interval_days: 10,
        ease_factor: 2.5,
      });

      const res = env.run(['review', 'T-blackout', '0']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /Review failed - interval reset to 1 day/);

      const topic = env.readTopic('blackout.md');
      assert.strictEqual(topic.frontmatter?.repetition, 0);
      assert.strictEqual(topic.frontmatter?.interval_days, 1);
    });

    test('B11.2: review quality 5 (perfect recall) increases ease factor and repetition', () => {
      env.createTopic('perfect.md', {
        palee_id: 'T-perfect',
        title: 'Perfect Topic',
        repetition: 0,
        ease_factor: 2.5,
      });

      const res = env.run(['review', 'T-perfect', '5']);
      assert.strictEqual(res.status, 0);
      assert.match(res.stdout, /Quality: 5/);

      const topic = env.readTopic('perfect.md');
      assert.strictEqual(topic.frontmatter?.repetition, 1);
      assert.ok((topic.frontmatter?.ease_factor as number) >= 2.5);
    });

    test('B11.3: review quality 1 and 2 (failed recall) trigger interval resets', () => {
      env.createTopic('fail1.md', { palee_id: 'T-f1', title: 'Fail 1', repetition: 3 });
      env.createTopic('fail2.md', { palee_id: 'T-f2', title: 'Fail 2', repetition: 3 });

      const r1 = env.run(['review', 'T-f1', '1']);
      assert.strictEqual(r1.status, 0);
      assert.match(r1.stdout, /Review failed/);

      const r2 = env.run(['review', 'T-f2', '2']);
      assert.strictEqual(r2.status, 0);
      assert.match(r2.stdout, /Review failed/);
    });

    test('B11.4: review quality 3 and 4 (successful recall) advance interval and repetitions', () => {
      env.createTopic('pass3.md', { palee_id: 'T-p3', title: 'Pass 3' });
      env.createTopic('pass4.md', { palee_id: 'T-p4', title: 'Pass 4' });

      const r3 = env.run(['review', 'T-p3', '3']);
      assert.strictEqual(r3.status, 0);
      assert.doesNotMatch(r3.stdout, /Review failed/);

      const r4 = env.run(['review', 'T-p4', '4']);
      assert.strictEqual(r4.status, 0);
      assert.doesNotMatch(r4.stdout, /Review failed/);
    });
  });
});
