/**
 * Memory-subsystem validation rule tests (#27, #41, #42, #44)
 *
 * Contracts under test:
 * - valid-managed-note-kind (#27): notes declaring palee_schema
 *   must carry exactly one recognized identity (palee_id, session_id,
 *   memory_id) or the index marker; ambiguity and conflicts warn.
 * - valid-session-schema (#41): canonical session notes need the
 *   required fields, completed/draft status coherent with the
 *   filename convention, matching session_id, and ordered ISO
 *   timestamps; malformed YAML is one error, never a skip.
 * - no-session-unknown-topic (#42): session topic_id must reference
 *   an existing topic (T-general included); shape-invalid sessions
 *   are #41's, skipped here.
 * - valid-session-index (#44): the index's session refs must point
 *   at confirmed sessions; corrupt index warns; missing index never
 *   reports; empty index is legal.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert';
import { validManagedNoteKindRule } from '../src/validation/rules/valid-managed-note-kind';
import { validSessionSchemaRule } from '../src/validation/rules/valid-session-schema';
import { noSessionUnknownTopicRule } from '../src/validation/rules/no-session-unknown-topic';
import { validSessionIndexRule } from '../src/validation/rules/valid-session-index';
import { readFailureRule } from '../src/validation/rules/parse-frontmatter';
import type { ValidationContext } from '../src/validation/types';
import type { LoadedTopic } from '../src/storage/loader';
import type { LoadedSession, SessionIndexRead } from '../src/storage/sessions';
import type { HotMemoryRead } from '../src/storage/memory';
import type { ScannedNote } from '../src/types';

/** Minimal topic builder (kept for the unknown-topic rule). */
function makeTopic(overrides: Partial<LoadedTopic> = {}): LoadedTopic {
  return {
    palee_id: 'T-topic',
    id: 'T-topic',
    title: 'Topic',
    path: 'topic.md',
    filePath: '/vault/topic.md',
    content: '---\n---\n',
    frontmatter: {},
    difficulty: 'beginner',
    depends_on: [],
    topic_mastery: 0,
    status: 'not_started',
    ...overrides,
  };
}

/** Minimal scanned-note builder. */
function makeNote(overrides: Partial<ScannedNote> = {}): ScannedNote {
  return {
    absolutePath: '/vault/note.md',
    relativePath: 'note.md',
    frontmatter: {},
    ...overrides,
  };
}

/** The exact frontmatter writeSessionNote produces for a confirmed session. */
function confirmedFrontmatter(sessionId: string, topicId: string): Record<string, unknown> {
  return {
    palee_schema: 1,
    session_id: sessionId,
    topic_id: topicId,
    started_at: '2026-09-12T10:00:00.000Z',
    ended_at: '2026-09-12T10:30:00.000Z',
    status: 'completed',
    duration_minutes: 30,
  };
}

/** The exact frontmatter writeDraftCheckpoint produces. */
function draftFrontmatter(draftId: string, topicId: string): Record<string, unknown> {
  return {
    palee_schema: 1,
    session_id: draftId,
    topic_id: topicId,
    started_at: '2026-09-12T10:00:00.000Z',
    ended_at: null,
    status: 'draft',
  };
}

/** Session-note builder; defaults to a canonical confirmed session. */
function makeSession(overrides: Partial<LoadedSession> = {}): LoadedSession {
  const sessionId = overrides.sessionId ?? 'S-20260912T100000-abcd';
  return {
    sessionId,
    isDraft: sessionId.startsWith('DRAFT-'),
    path: `.palee/sessions/${sessionId}.md`,
    filePath: `/vault/.palee/sessions/${sessionId}.md`,
    frontmatter: confirmedFrontmatter(sessionId, 'T-topic'),
    ...overrides,
  };
}

/** Context builder with an empty memory subsystem by default. */
function makeContext(overrides: Partial<ValidationContext> = {}): ValidationContext {
  return {
    vaultPath: '/vault',
    files: [],
    topics: [],
    notes: [],
    sessions: [],
    sessionIndex: { state: 'missing', refs: null },
    hotMemory: { state: 'missing', frontmatter: null, body: '' },
    memoryReadErrors: [],
    readIncomplete: false,
    ...overrides,
  };
}

describe('valid-managed-note-kind rule (#27)', () => {
  test('topic note with palee_id passes', () => {
    const context = makeContext({
      notes: [makeNote({ frontmatter: { palee_schema: 1, palee_id: 'T-topic' } })],
    });
    assert.deepStrictEqual(validManagedNoteKindRule.run(context), []);
  });

  test('session and hot-memory identities pass', () => {
    const context = makeContext({
      notes: [
        makeNote({ relativePath: 's.md', frontmatter: { palee_schema: 1, session_id: 'S-1' } }),
        makeNote({ relativePath: 'h.md', frontmatter: { palee_schema: 1, memory_id: 'H-active' } }),
      ],
    });
    assert.deepStrictEqual(validManagedNoteKindRule.run(context), []);
  });

  test('index marker passes', () => {
    const context = makeContext({
      notes: [makeNote({ frontmatter: { palee_schema: 1, type: 'session_index' } })],
    });
    assert.deepStrictEqual(validManagedNoteKindRule.run(context), []);
  });

  test('palee_schema with no identity reports a warning', () => {
    const context = makeContext({
      notes: [makeNote({ relativePath: 'orphan.md', frontmatter: { palee_schema: 1, title: 'X' } })],
    });
    const issues = validManagedNoteKindRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.ruleId, 'valid-managed-note-kind');
    assert.strictEqual(firstIssue.severity, 'warning');
    assert.strictEqual(firstIssue.file, 'orphan.md');
    assert.strictEqual(firstIssue.field, 'palee_schema');
  });

  test('conflicting identities (palee_id + session_id) report a warning', () => {
    const context = makeContext({
      notes: [
        makeNote({
          relativePath: 'conflict.md',
          frontmatter: { palee_schema: 1, palee_id: 'T-x', session_id: 'S-1' },
        }),
      ],
    });
    const issues = validManagedNoteKindRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.match(firstIssue.message, /conflicting identities/);
  });

  test('identity key plus index marker reports a warning', () => {
    const context = makeContext({
      notes: [
        makeNote({
          relativePath: 'both.md',
          frontmatter: { palee_schema: 1, memory_id: 'H-active', type: 'session_index' },
        }),
      ],
    });
    const issues = validManagedNoteKindRule.run(context);
    assert.strictEqual(issues.length, 1);
  });

  test('session note carrying only palee_id conflicts with its location (Greptile P1)', () => {
    // A session note whose ONLY identity marker is palee_id (no
    // session_id at all) is a cross-kind claim: location says session,
    // the marker says topic. The location-implied kind must count as a
    // claim so the conflict reports.
    const session = makeSession({
      sessionId: 'S-1',
      frontmatter: (() => {
        const fm = confirmedFrontmatter('S-1', 'T-topic');
        delete fm.session_id;
        fm.palee_id = 'T-x';
        return fm;
      })(),
    });
    const context = makeContext({ sessions: [session] });
    const issues = validManagedNoteKindRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.match(firstIssue.message, /conflicting identities/);
  });

  test('session note carrying only the index marker conflicts with its location', () => {
    const fm = confirmedFrontmatter('S-1', 'T-topic');
    delete fm.session_id;
    fm.type = 'session_index';
    const session = makeSession({ sessionId: 'S-1', frontmatter: fm });
    const context = makeContext({ sessions: [session] });
    const issues = validManagedNoteKindRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.match(firstIssue.message, /conflicting identities/);
  });

  test('hot memory carrying only session_id conflicts with its location', () => {
    const context = makeContext({
      hotMemory: {
        state: 'ok',
        frontmatter: {
          palee_schema: 1,
          session_id: 'S-1',
          last_session: null,
          active_topic: null,
          updated_at: '2026-09-12',
        } as unknown as HotMemoryRead['frontmatter'],
        body: '',
      },
    });
    const issues = validManagedNoteKindRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.match(firstIssue.message, /conflicting identities/);
    assert.strictEqual(firstIssue.file, '.palee/hot.md');
  });

  test('session note carrying only session_id is the canonical shape (no finding)', () => {
    const context = makeContext({ sessions: [makeSession()] });
    assert.deepStrictEqual(validManagedNoteKindRule.run(context), []);
  });

  test('user notes without palee_schema are never reported', () => {
    const context = makeContext({
      notes: [
        makeNote({ relativePath: 'plain.md', frontmatter: { title: 'My note' } }),
        makeNote({ relativePath: 'noparse.md', frontmatter: null, parseError: 'bad' }),
      ],
    });
    assert.deepStrictEqual(validManagedNoteKindRule.run(context), []);
  });

  test('findings sort by file path', () => {
    const context = makeContext({
      notes: [
        makeNote({ relativePath: 'z.md', frontmatter: { palee_schema: 1 } }),
        makeNote({ relativePath: 'a.md', frontmatter: { palee_schema: 1 } }),
      ],
    });
    const issues = validManagedNoteKindRule.run(context);
    assert.deepStrictEqual(issues.map((i) => i.file), ['a.md', 'z.md']);
  });

  test('rule metadata: id, warning severity, manual fixability', () => {
    assert.strictEqual(validManagedNoteKindRule.id, 'valid-managed-note-kind');
    assert.strictEqual(validManagedNoteKindRule.severity, 'warning');
    assert.strictEqual(validManagedNoteKindRule.fixable, 'manual');
  });

  test('internal session notes with conflicting identities are reported (#27 scope)', () => {
    // Greptile: the kind rule examined only context.notes — internal
    // session notes bypassed the conflict check. The collected session
    // notes must be classified too.
    const conflicting = makeSession({
      frontmatter: {
        ...confirmedFrontmatter('S-1', 'T-topic'),
        palee_id: 'T-x',
      } as Record<string, unknown>,
    });
    const context = makeContext({ sessions: [conflicting] });
    const issues = validManagedNoteKindRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.match(firstIssue.message, /conflicting identities/);
    assert.strictEqual(firstIssue.file, conflicting.path);
  });

  test('internal session note with exactly one identity passes', () => {
    const context = makeContext({ sessions: [makeSession()] });
    assert.deepStrictEqual(validManagedNoteKindRule.run(context), []);
  });

  test('internal session note with no identity is not #27\'s finding', () => {
    // A session note missing session_id is #41's missing-required-field
    // error; the location (.palee/sessions/) already determines the
    // kind. #27 reports only IDENTITY CONFLICTS on internal notes.
    const fm = confirmedFrontmatter('S-1', 'T-topic');
    delete fm.session_id;
    const orphan = makeSession({ frontmatter: { ...fm, palee_schema: 1 } as Record<string, unknown> });
    const context = makeContext({ sessions: [orphan] });
    assert.deepStrictEqual(validManagedNoteKindRule.run(context), []);
  });

  test('session note with palee_schema but unparseable frontmatter is skipped', () => {
    const context = makeContext({
      sessions: [makeSession({ frontmatter: null, parseError: 'bad yaml' })],
    });
    assert.deepStrictEqual(validManagedNoteKindRule.run(context), []);
  });

  test('session read failure is skipped (read-failure rule owns it)', () => {
    const context = makeContext({
      sessions: [makeSession({ frontmatter: null, readError: 'EBUSY' })],
    });
    assert.deepStrictEqual(validManagedNoteKindRule.run(context), []);
  });

  test('index note with palee_schema and only the type marker passes', () => {
    const context = makeContext({
      sessionIndex: {
        state: 'ok',
        refs: [],
        frontmatter: { palee_schema: 1, type: 'session_index' },
      } as SessionIndexRead,
    });
    assert.deepStrictEqual(validManagedNoteKindRule.run(context), []);
  });

  test('index note with an identity key plus the marker reports a conflict', () => {
    const context = makeContext({
      sessionIndex: {
        state: 'ok',
        refs: [],
        frontmatter: {
          palee_schema: 1,
          type: 'session_index',
          session_id: 'S-1',
        },
      } as SessionIndexRead,
    });
    const issues = validManagedNoteKindRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.match(firstIssue.message, /conflicting identities/);
    assert.strictEqual(firstIssue.file, '.palee/index.md');
  });

  test('index note with palee_schema but no identity is not #27\'s finding', () => {
    // The index's KIND is fixed by its location (`.palee/index.md`) and
    // its schema version is #28's concern. #27 reports only identity
    // CONFLICTS on internal notes — a missing identity there is not
    // an ambiguity about what the note IS.
    const context = makeContext({
      sessionIndex: {
        state: 'ok',
        refs: [],
        frontmatter: { palee_schema: 1, title: 'hand-edited' },
      } as SessionIndexRead,
    });
    assert.deepStrictEqual(validManagedNoteKindRule.run(context), []);
  });

  test('corrupt or missing index is never classified', () => {
    const corrupt = makeContext({
      sessionIndex: { state: 'corrupt', refs: null, parseError: 'bad' } as SessionIndexRead,
    });
    assert.deepStrictEqual(validManagedNoteKindRule.run(corrupt), []);
    const missing = makeContext();
    assert.deepStrictEqual(validManagedNoteKindRule.run(missing), []);
  });

  test('hot memory with palee_schema and memory_id passes', () => {
    const context = makeContext({
      hotMemory: {
        state: 'ok',
        frontmatter: {
          palee_schema: 1,
          memory_id: 'H-active',
          last_session: null,
          active_topic: null,
          updated_at: '2026-09-12',
        },
        body: '',
      },
    });
    assert.deepStrictEqual(validManagedNoteKindRule.run(context), []);
  });

  test('hot memory with conflicting identities reports a conflict', () => {
    const context = makeContext({
      hotMemory: {
        state: 'ok',
        frontmatter: {
          palee_schema: 1,
          memory_id: 'H-active',
          palee_id: 'T-x',
          last_session: null,
          active_topic: null,
          updated_at: '2026-09-12',
        } as unknown as HotMemoryRead['frontmatter'],
        body: '',
      },
    });
    const issues = validManagedNoteKindRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.match(firstIssue.message, /conflicting identities/);
    assert.strictEqual(firstIssue.file, '.palee/hot.md');
  });

  test('unparseable or missing hot memory is never classified', () => {
    const corrupt = makeContext({
      hotMemory: { state: 'corrupt', frontmatter: null, body: '' },
    });
    assert.deepStrictEqual(validManagedNoteKindRule.run(corrupt), []);
  });
});

describe('valid-session-schema rule (#41)', () => {
  test('canonical completed session passes', () => {
    const context = makeContext({ sessions: [makeSession()] });
    assert.deepStrictEqual(validSessionSchemaRule.run(context), []);
  });

  test('canonical draft session passes', () => {
    const draft = makeSession({
      sessionId: 'DRAFT-S-1a2b3c4d',
      isDraft: true,
      frontmatter: draftFrontmatter('DRAFT-S-1a2b3c4d', 'T-topic'),
    });
    const context = makeContext({ sessions: [draft] });
    assert.deepStrictEqual(validSessionSchemaRule.run(context), []);
  });

  test('empty memory subsystem (fresh vault) passes', () => {
    assert.deepStrictEqual(validSessionSchemaRule.run(makeContext()), []);
  });

  test('malformed YAML reports one error, never skips the note', () => {
    const broken = makeSession({ frontmatter: null, parseError: 'bad yaml' });
    const context = makeContext({ sessions: [broken] });
    const issues = validSessionSchemaRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.ruleId, 'valid-session-schema');
    assert.strictEqual(firstIssue.severity, 'error');
    assert.strictEqual(firstIssue.file, broken.path);
    assert.match(firstIssue.message, /bad yaml/);
  });

  test('missing required fields report one error per field', () => {
    const stripped = makeSession({
      frontmatter: { palee_schema: 1, status: 'completed' },
    });
    const context = makeContext({ sessions: [stripped] });
    const issues = validSessionSchemaRule.run(context);
    // session_id, topic_id, started_at, ended_at all missing
    assert.strictEqual(issues.length, 4);
    assert.deepStrictEqual(
      issues.map((i) => i.field),
      ['session_id', 'topic_id', 'started_at', 'ended_at']
    );
  });

  test('session_id not matching the filename stem reports an error', () => {
    const mismatch = makeSession({
      frontmatter: { ...confirmedFrontmatter('S-OTHER', 'T-topic') },
    });
    const context = makeContext({ sessions: [mismatch] });
    const issues = validSessionSchemaRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.field, 'session_id');
    assert.match(firstIssue.message, /does not match the filename stem/);
  });

  test('invalid status reports an error', () => {
    const bad = makeSession({
      frontmatter: { ...confirmedFrontmatter('S-20260912T100000-abcd', 'T-topic'), status: 'finished' },
    });
    const context = makeContext({ sessions: [bad] });
    const issues = validSessionSchemaRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.field, 'status');
  });

  test('completed status in a DRAFT- file conflicts with the filename convention', () => {
    const conflict = makeSession({
      sessionId: 'DRAFT-S-1a2b3c4d',
      isDraft: true,
      frontmatter: { ...confirmedFrontmatter('DRAFT-S-1a2b3c4d', 'T-topic') },
    });
    const context = makeContext({ sessions: [conflict] });
    const issues = validSessionSchemaRule.run(context);
    // status 'completed' in a DRAFT file: allowed-value check passes,
    // convention check fires; ended_at is a valid timestamp so no
    // third finding.
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.match(firstIssue.message, /conflicts with the DRAFT-/);
  });

  test('draft status in an S- file conflicts with the filename convention', () => {
    const conflict = makeSession({
      sessionId: 'S-20260912T100000-abcd',
      isDraft: false,
      frontmatter: draftFrontmatter('S-20260912T100000-abcd', 'T-topic'),
    });
    const context = makeContext({ sessions: [conflict] });
    const issues = validSessionSchemaRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.match(firstIssue.message, /conflicts with the S-/);
  });

  test('draft with non-null ended_at reports an error', () => {
    const bad = makeSession({
      sessionId: 'DRAFT-S-1a2b3c4d',
      isDraft: true,
      frontmatter: {
        ...draftFrontmatter('DRAFT-S-1a2b3c4d', 'T-topic'),
        ended_at: '2026-09-12T10:30:00.000Z',
      },
    });
    const context = makeContext({ sessions: [bad] });
    const issues = validSessionSchemaRule.run(context);
    // ended_at present and parseable but the draft contract expects
    // null — reported via the draft-convention mismatch only when
    // status is draft in a DRAFT file... here ended_at is a timestamp
    // in a draft: reported as ended_at must be null? The rule reports
    // a draft with a non-null ended_at as an ended_at shape error.
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.field, 'ended_at');
  });

  test('completed session with null ended_at reports an error', () => {
    const bad = makeSession({
      frontmatter: { ...confirmedFrontmatter('S-20260912T100000-abcd', 'T-topic'), ended_at: null },
    });
    const context = makeContext({ sessions: [bad] });
    const issues = validSessionSchemaRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.field, 'ended_at');
  });

  test('ended_at before started_at reports the inversion', () => {
    const bad = makeSession({
      frontmatter: {
        ...confirmedFrontmatter('S-20260912T100000-abcd', 'T-topic'),
        started_at: '2026-09-12T11:00:00.000Z',
        ended_at: '2026-09-12T10:00:00.000Z',
      },
    });
    const context = makeContext({ sessions: [bad] });
    const issues = validSessionSchemaRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.match(firstIssue.message, /precedes started_at/);
  });

  test('unparseable timestamp reports an error', () => {
    const bad = makeSession({
      frontmatter: {
        ...confirmedFrontmatter('S-20260912T100000-abcd', 'T-topic'),
        started_at: 'yesterday',
      },
    });
    const context = makeContext({ sessions: [bad] });
    const issues = validSessionSchemaRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.field, 'started_at');
  });

  test('parsed session with malformed frontmatter is not schema-clean (parseError explicit)', () => {
    // isSessionSchemaClean must reject on an explicit parseError, not
    // only on frontmatter === null — a future parse path that leaves
    // partial frontmatter alongside an error must still be #41's
    // finding, never judged by #42.
    const context = makeContext({
      topics: [],
      sessions: [
        makeSession({
          frontmatter: { ...confirmedFrontmatter('S-1', 'T-ghost') },
          parseError: 'parser reported errors but left values',
        }),
      ],
    });
    assert.deepStrictEqual(noSessionUnknownTopicRule.run(context), []);
  });

  test('rule metadata: id, error severity, manual fixability', () => {
    assert.strictEqual(validSessionSchemaRule.id, 'valid-session-schema');
    assert.strictEqual(validSessionSchemaRule.severity, 'error');
    assert.strictEqual(validSessionSchemaRule.fixable, 'manual');
  });

  test('missing palee_schema reports an error (writer always emits it)', () => {
    const noSchema = makeSession({
      frontmatter: (() => {
        const fm = confirmedFrontmatter('S-20260912T100000-abcd', 'T-topic');
        delete fm.palee_schema;
        return fm;
      })(),
    });
    const context = makeContext({ sessions: [noSchema] });
    const issues = validSessionSchemaRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.ruleId, 'valid-session-schema');
    assert.strictEqual(firstIssue.severity, 'error');
    assert.strictEqual(firstIssue.field, 'palee_schema');
    assert.match(firstIssue.message, /missing palee_schema/);
  });

  test('non-integer palee_schema reports an error', () => {
    const bad = makeSession({
      frontmatter: {
        ...confirmedFrontmatter('S-20260912T100000-abcd', 'T-topic'),
        palee_schema: 'one',
      },
    });
    const context = makeContext({ sessions: [bad] });
    const issues = validSessionSchemaRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.field, 'palee_schema');
    assert.match(firstIssue.message, /Invalid palee_schema/);
  });

  test('unsupported palee_schema version reports an error', () => {
    const future = makeSession({
      frontmatter: {
        ...confirmedFrontmatter('S-20260912T100000-abcd', 'T-topic'),
        palee_schema: 2,
      },
    });
    const context = makeContext({ sessions: [future] });
    const issues = validSessionSchemaRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.field, 'palee_schema');
    assert.match(firstIssue.message, /Unsupported palee_schema/);
  });

  test('read-failed session notes are skipped by the schema rule', () => {
    // A note that could not be READ (locked/deleted mid-scan) is not a
    // schema finding — the read-failure rule owns it.
    const locked = makeSession({ frontmatter: null, readError: 'EBUSY' });
    const context = makeContext({ sessions: [locked] });
    assert.deepStrictEqual(validSessionSchemaRule.run(context), []);
  });

  test('topic_id must be a non-empty string (CodeRabbit)', () => {
    // Presence alone is not enough: topic_id null/empty/non-string must
    // error in #41 — #42 skips malformed topic refs, so without this
    // check the defect would produce NO finding anywhere.
    for (const bad of [null, '', '   ', 42] as unknown[]) {
      const session = makeSession({
        sessionId: 'S-1',
        frontmatter: { ...confirmedFrontmatter('S-1', 'T-topic'), topic_id: bad },
      });
      const issues = validSessionSchemaRule.run(makeContext({ sessions: [session] }));
      assert.strictEqual(
        issues.filter((i) => i.field === 'topic_id').length,
        1,
        `topic_id ${JSON.stringify(bad)} must produce exactly one topic_id finding`
      );
    }
  });

  test('timestamps must be ISO 8601 with an explicit timezone (CodeRabbit + Greptile)', () => {
    // Writers emit toISOString() (Z form), but writeSessionNote persists
    // caller-supplied strings unchanged and its own tests use offset
    // forms like +05:30 — both are valid ISO 8601 instants. Date-only
    // strings, timezone-less strings, and human-readable dates fail.
    const good = [
      '2026-09-12T10:00:00.000Z', // toISOString() output
      '2026-08-08T18:00:00+05:30', // offset form used by the storage tests
      '2026-09-12T10:00:00Z', // no milliseconds
      '2026-09-12T10:00:00.123-07:00', // negative offset with ms
    ];
    for (const value of good) {
      const session = makeSession({
        sessionId: 'S-1',
        frontmatter: { ...confirmedFrontmatter('S-1', 'T-topic'), started_at: value },
      });
      const issues = validSessionSchemaRule.run(makeContext({ sessions: [session] }));
      assert.strictEqual(
        issues.filter((i) => i.field === 'started_at').length,
        0,
        `started_at ${JSON.stringify(value)} is a valid ISO instant and must pass`
      );
    }
    const badTimestamps = [
      '2026-09-12', // date-only
      '2026-09-12T10:00:00.000', // timezone-less
      'September 12, 2026', // parseable junk
      '2026-13-45T99:99:99Z', // designator present but impossible instant
      '2026-02-30T10:00:00Z', // calendar rollover (Date normalizes to March 2)
      '2026-09-12 10:00:00Z', // space separator (Date accepts, ISO does not)
      'Sat Sep 12 2026 10:00:00 GMT+0530', // human-readable form with offset
      '2026-09-12T24:00:00Z', // hour 24 (Date normalizes to next day)
      '2026-09-12T10:00:00+99:99', // out-of-range offset
      '2026-09-12T10:00:00+0530', // basic offset form (extended ±HH:MM only)
      ' 2026-09-12T10:00:00.000Z', // whitespace-padded (raw values are validated as stored)
      '2026-09-12T10:00:00.000Z ', // trailing padding
    ];
    for (const bad of badTimestamps) {
      const session = makeSession({
        sessionId: 'S-1',
        frontmatter: {
          ...confirmedFrontmatter('S-1', 'T-topic'),
          started_at: bad,
        },
      });
      const issues = validSessionSchemaRule.run(makeContext({ sessions: [session] }));
      assert.strictEqual(
        issues.filter((i) => i.field === 'started_at').length,
        1,
        `started_at ${JSON.stringify(bad)} must be rejected`
      );
    }
    // ended_at is held to the same shape (including the padded form).
    const badEnd = makeSession({
      sessionId: 'S-1',
      frontmatter: {
        ...confirmedFrontmatter('S-1', 'T-topic'),
        ended_at: ' 2026-09-12T10:30:00.000Z',
      },
    });
    const endIssues = validSessionSchemaRule.run(makeContext({ sessions: [badEnd] }));
    assert.strictEqual(endIssues.filter((i) => i.field === 'ended_at').length, 1);
    // Chronology compares instants across designators (Z vs offset).
    const inverted = makeSession({
      sessionId: 'S-1',
      frontmatter: {
        ...confirmedFrontmatter('S-1', 'T-topic'),
        started_at: '2026-09-12T18:00:00.000Z',
        ended_at: '2026-09-12T10:00:00.000Z',
      },
    });
    const invIssues = validSessionSchemaRule.run(makeContext({ sessions: [inverted] }));
    assert.strictEqual(invIssues.filter((i) => i.field === 'ended_at').length, 1);
  });
});

describe('no-session-unknown-topic rule (#42)', () => {
  test('session referencing an existing topic passes', () => {
    const context = makeContext({
      topics: [makeTopic({ palee_id: 'T-topic', id: 'T-topic' })],
      sessions: [makeSession()],
    });
    assert.deepStrictEqual(noSessionUnknownTopicRule.run(context), []);
  });

  test('empty memory subsystem passes', () => {
    assert.deepStrictEqual(noSessionUnknownTopicRule.run(makeContext()), []);
  });

  test('session with unknown topic reports a warning with the session and topic IDs', () => {
    const context = makeContext({
      topics: [],
      sessions: [makeSession({
        sessionId: 'S-1',
        frontmatter: confirmedFrontmatter('S-1', 'T-missing'),
      })],
    });
    const issues = noSessionUnknownTopicRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.ruleId, 'no-session-unknown-topic');
    assert.strictEqual(firstIssue.severity, 'warning');
    assert.strictEqual(firstIssue.sessionId, 'S-1');
    assert.strictEqual(firstIssue.topicId, 'T-missing');
    assert.strictEqual(firstIssue.details?.topicId, 'T-missing');
  });

  test('phantom T-general session reports like any other unknown topic', () => {
    const context = makeContext({
      topics: [],
      sessions: [makeSession({ sessionId: 'S-1', frontmatter: confirmedFrontmatter('S-1', 'T-general') })],
    });
    const issues = noSessionUnknownTopicRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.topicId, 'T-general');
  });

  test('T-general passes when a real topic with that ID exists', () => {
    const context = makeContext({
      topics: [makeTopic({ palee_id: 'T-general', id: 'T-general' })],
      sessions: [makeSession({ sessionId: 'S-1', frontmatter: confirmedFrontmatter('S-1', 'T-general') })],
    });
    assert.deepStrictEqual(noSessionUnknownTopicRule.run(context), []);
  });

  test('shape-invalid sessions are skipped (no double-reporting with #41)', () => {
    const context = makeContext({
      topics: [],
      sessions: [
        makeSession({ frontmatter: null, parseError: 'bad yaml' }),
        makeSession({ frontmatter: { palee_schema: 1, session_id: 'S-1', started_at: 'x', ended_at: null, status: 'draft' } }), // no topic_id
        makeSession({ frontmatter: { ...confirmedFrontmatter('S-2', 'T-x'), topic_id: 42 } }), // non-string topic_id
      ],
    });
    assert.deepStrictEqual(noSessionUnknownTopicRule.run(context), []);
  });

  test('draft sessions follow the same policy', () => {
    const draft = makeSession({
      sessionId: 'DRAFT-S-1a2b3c4d',
      isDraft: true,
      frontmatter: draftFrontmatter('DRAFT-S-1a2b3c4d', 'T-ghost'),
    });
    const context = makeContext({ topics: [], sessions: [draft] });
    const issues = noSessionUnknownTopicRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.topicId, 'T-ghost');
  });

  test('rule metadata: id, warning severity, manual fixability', () => {
    assert.strictEqual(noSessionUnknownTopicRule.id, 'no-session-unknown-topic');
    assert.strictEqual(noSessionUnknownTopicRule.severity, 'warning');
    assert.strictEqual(noSessionUnknownTopicRule.fixable, 'manual');
  });

  test('schema-invalid sessions are skipped, not just topic_id-shape-invalid ones', () => {
    // Greptile P2: isJudgable only checked topic_id's shape. A session
    // failing any #41 check (bad status, unparseable timestamp, stem
    // mismatch, missing ended_at) must not ALSO get an unknown-topic
    // warning — #41 owns the finding, #42's double-report is noise.
    const context = makeContext({
      topics: [],
      sessions: [
        // invalid status + unknown topic → #41 only
        makeSession({
          sessionId: 'S-1',
          frontmatter: { ...confirmedFrontmatter('S-1', 'T-ghost'), status: 'finished' },
        }),
        // stem mismatch + unknown topic → #41 only
        makeSession({
          frontmatter: confirmedFrontmatter('S-OTHER', 'T-ghost'),
        }),
        // unparseable started_at + unknown topic → #41 only
        makeSession({
          sessionId: 'S-2',
          frontmatter: { ...confirmedFrontmatter('S-2', 'T-ghost'), started_at: 'yesterday' },
        }),
        // read-failed note → read-failure rule owns it
        makeSession({ frontmatter: null, readError: 'EBUSY' }),
      ],
    });
    assert.deepStrictEqual(noSessionUnknownTopicRule.run(context), []);
  });

  test('schema-valid session with unknown topic still reports', () => {
    // The guard tightening must not over-suppress: a fully valid session
    // (all #41 checks pass) with a dangling topic_id still warns.
    const context = makeContext({
      topics: [],
      sessions: [
        makeSession({
          sessionId: 'S-1',
          frontmatter: confirmedFrontmatter('S-1', 'T-missing'),
        }),
      ],
    });
    const issues = noSessionUnknownTopicRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.topicId, 'T-missing');
  });

  test('an incomplete snapshot reports nothing (#548 A35)', () => {
    // The topic a session names may be the note that failed to read, so a
    // dangling reference over a provisional scan is speculation; read-failure
    // is the finding that reports the incomplete snapshot itself.
    const context = makeContext({
      readIncomplete: true,
      topics: [],
      sessions: [makeSession({ sessionId: 'S-1', frontmatter: confirmedFrontmatter('S-1', 'T-missing') })],
    });
    assert.deepStrictEqual(noSessionUnknownTopicRule.run(context), []);
  });
});

describe('valid-session-index rule (#44)', () => {
  test('missing index never reports (fresh vault / rebuildable projection)', () => {
    const context = makeContext();
    assert.deepStrictEqual(validSessionIndexRule.run(context), []);
  });

  test('valid index referencing existing confirmed sessions passes', () => {
    const context = makeContext({
      sessions: [makeSession({ sessionId: 'S-1' }), makeSession({ sessionId: 'S-2' })],
      sessionIndex: { state: 'ok', refs: ['S-1', 'S-2'] } as SessionIndexRead,
    });
    assert.deepStrictEqual(validSessionIndexRule.run(context), []);
  });

  test('index reference to a missing confirmed session reports a warning', () => {
    const context = makeContext({
      sessions: [makeSession({ sessionId: 'S-1' })],
      sessionIndex: { state: 'ok', refs: ['S-1', 'S-gone'] } as SessionIndexRead,
    });
    const issues = validSessionIndexRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.ruleId, 'valid-session-index');
    assert.strictEqual(firstIssue.severity, 'warning');
    assert.strictEqual(firstIssue.file, '.palee/index.md');
    assert.strictEqual(firstIssue.details?.missingSession, 'S-gone');
  });

  test('an incomplete snapshot skips the reference check but keeps the index state (#548 A35)', () => {
    // A session note that failed to read is indistinguishable from a stale index
    // entry, so the reference check waits for a complete scan. The index's own
    // state is still decidable from the file that was read.
    const stale = makeContext({
      readIncomplete: true,
      sessions: [],
      sessionIndex: { state: 'ok', refs: ['S-gone'] } as SessionIndexRead,
    });
    assert.deepStrictEqual(validSessionIndexRule.run(stale), []);

    const corrupt = makeContext({
      readIncomplete: true,
      sessionIndex: { state: 'corrupt', refs: null, parseError: 'bad YAML' } as SessionIndexRead,
    });
    const issues = validSessionIndexRule.run(corrupt);
    assert.strictEqual(issues.length, 1);
    assert.strictEqual(issues[0]?.ruleId, 'valid-session-index');
  });

  test('index reference to a draft session is unknown (drafts are never indexed)', () => {
    const draft = makeSession({
      sessionId: 'DRAFT-S-1a2b3c4d',
      isDraft: true,
      frontmatter: draftFrontmatter('DRAFT-S-1a2b3c4d', 'T-topic'),
    });
    const context = makeContext({
      sessions: [draft],
      sessionIndex: { state: 'ok', refs: ['DRAFT-S-1a2b3c4d'] } as SessionIndexRead,
    });
    const issues = validSessionIndexRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.details?.missingSession, 'DRAFT-S-1a2b3c4d');
  });

  test('empty index is legal even when sessions exist (staleness deferred)', () => {
    const context = makeContext({
      sessions: [makeSession({ sessionId: 'S-1' })],
      sessionIndex: { state: 'ok', refs: [] } as SessionIndexRead,
    });
    assert.deepStrictEqual(validSessionIndexRule.run(context), []);
  });

  test('corrupt index reports one warning with the parser error', () => {
    const context = makeContext({
      sessionIndex: { state: 'corrupt', refs: null, parseError: 'unclosed fence' },
    });
    const issues = validSessionIndexRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.severity, 'warning');
    assert.match(firstIssue.message, /unclosed fence/);
  });

  test('multiple unknown refs each report', () => {
    const context = makeContext({
      sessionIndex: { state: 'ok', refs: ['S-x', 'S-y'] } as SessionIndexRead,
    });
    const issues = validSessionIndexRule.run(context);
    assert.strictEqual(issues.length, 2);
    assert.deepStrictEqual(
      issues.map((i) => i.details?.missingSession),
      ['S-x', 'S-y']
    );
  });

  test('topic wikilinks in the index are never session refs', () => {
    // Greptile P2 / Kilo: readSessionIndex collected ALL wikilinks, so an
    // editable index linking a topic ([[T-typescript]]) was reported as
    // an unknown session. Only [[S-…]]-shaped refs are session refs —
    // non-session links are ignored, per the reader's own contract.
    const context = makeContext({
      sessions: [makeSession({ sessionId: 'S-1' })],
      sessionIndex: {
        state: 'ok',
        refs: ['S-1', 'T-typescript', 'Some Note Title'],
      } as SessionIndexRead,
    });
    assert.deepStrictEqual(validSessionIndexRule.run(context), []);
  });

  test('rule metadata: id, warning severity, safe fixability (rebuildable)', () => {
    assert.strictEqual(validSessionIndexRule.id, 'valid-session-index');
    assert.strictEqual(validSessionIndexRule.severity, 'warning');
    assert.strictEqual(validSessionIndexRule.fixable, 'safe');
  });
});

describe('read-failure rule over the memory subsystem', () => {
  test('session note read failures are reported with the session path', () => {
    const context = makeContext({
      sessions: [makeSession({ frontmatter: null, readError: 'EBUSY: locked' })],
    });
    const issues = readFailureRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.ruleId, 'read-failure');
    assert.strictEqual(firstIssue.severity, 'warning');
    assert.strictEqual(firstIssue.file, '.palee/sessions/S-20260912T100000-abcd.md');
    assert.match(firstIssue.message, /EBUSY: locked/);
  });

  test('memory component read failures are reported', () => {
    const context = makeContext({
      memoryReadErrors: [{ path: '.palee/sessions/', readError: 'EPERM: denied' }],
    });
    const issues = readFailureRule.run(context);
    assert.strictEqual(issues.length, 1);
    const [firstIssue] = issues;
    assert.ok(firstIssue !== undefined);
    assert.strictEqual(firstIssue.file, '.palee/sessions/');
    assert.match(firstIssue.message, /EPERM: denied/);
  });

  test('note and memory read failures merge and sort by file', () => {
    const context = makeContext({
      notes: [makeNote({ relativePath: 'z.md', readError: 'x' })],
      sessions: [makeSession({ frontmatter: null, readError: 'y' })],
      memoryReadErrors: [{ path: '.palee/hot.md', readError: 'z' }],
    });
    const issues = readFailureRule.run(context);
    assert.strictEqual(issues.length, 3);
    assert.deepStrictEqual(issues.map((i) => i.file), [
      '.palee/hot.md',
      '.palee/sessions/S-20260912T100000-abcd.md',
      'z.md',
    ]);
  });
});
