import { describe, it, expect } from 'vitest';
import {
  createIssues,
  findOpenSpecIssues,
  issueMarker,
  updateIssueMarker,
  parseCommaSeparatedList,
  resolveMilestone,
  IssueOptions,
  Octokit,
} from '../src/issue-creator';

interface FakeIssue {
  number: number;
  title?: string;
  body?: string | null;
  pull_request?: object;
}

function fakeOctokit(openIssues: FakeIssue[]) {
  const calls = {
    list: [] as Record<string, unknown>[],
    create: [] as Record<string, unknown>[],
    comment: [] as Record<string, unknown>[],
    update: [] as Record<string, unknown>[],
  };
  let nextNumber = 100;
  const octokit = {
    paginate: async (_method: unknown, params: Record<string, unknown>) => {
      calls.list.push(params);
      return openIssues.map(i => ({ title: 't', html_url: `https://x/${i.number}`, ...i }));
    },
    rest: {
      issues: {
        listForRepo: () => undefined,
        create: async (params: { title: string }) => {
          calls.create.push(params);
          const number = nextNumber++;
          return { data: { number, html_url: `https://x/${number}`, title: params.title } };
        },
        createComment: async (params: Record<string, unknown>) => {
          calls.comment.push(params);
          return { data: {} };
        },
        update: async (params: Record<string, unknown>) => {
          calls.update.push(params);
          return { data: {} };
        },
      },
    },
  } as unknown as Octokit;
  return { octokit, calls };
}

const repoRef = { owner: 'o', repo: 'r' };
const rendered = (filePath: string, previousPath?: string) => ({
  rendered: { title: `Spec: ${filePath}`, body: `diff for ${filePath}` },
  filePath,
  ...(previousPath ? { previousPath } : {}),
});
const options = (onExistingIssue: IssueOptions['onExistingIssue']): IssueOptions => ({
  labels: ['spec-change'],
  assignees: [],
  onExistingIssue,
});
const trackedIssue = (number: number, filePath: string): FakeIssue => ({
  number,
  body: `body\n\n${issueMarker(filePath)}`,
});

describe('issue-creator', () => {
  describe('parseCommaSeparatedList', () => {
    it('should parse comma-separated values', () => {
      const result = parseCommaSeparatedList('label1, label2, label3');
      expect(result).toEqual(['label1', 'label2', 'label3']);
    });

    it('should trim whitespace', () => {
      const result = parseCommaSeparatedList('  user1  ,  user2  ,  user3  ');
      expect(result).toEqual(['user1', 'user2', 'user3']);
    });

    it('should handle single value', () => {
      const result = parseCommaSeparatedList('single-label');
      expect(result).toEqual(['single-label']);
    });

    it('should return empty array for empty string', () => {
      const result = parseCommaSeparatedList('');
      expect(result).toEqual([]);
    });

    it('should return empty array for undefined', () => {
      const result = parseCommaSeparatedList(undefined);
      expect(result).toEqual([]);
    });

    it('should return empty array for whitespace-only string', () => {
      const result = parseCommaSeparatedList('   ');
      expect(result).toEqual([]);
    });

    it('should filter out empty values from list', () => {
      const result = parseCommaSeparatedList('label1, , label2,  , label3');
      expect(result).toEqual(['label1', 'label2', 'label3']);
    });

    it('should handle values without spaces', () => {
      const result = parseCommaSeparatedList('a,b,c');
      expect(result).toEqual(['a', 'b', 'c']);
    });
  });

  describe('createIssues', () => {
    it('creates a new issue with a tracking marker when none is open', async () => {
      const { octokit, calls } = fakeOctokit([]);

      const [result] = await createIssues(octokit, repoRef, [rendered('docs/a.md')], options('comment'), false);

      expect(result).toMatchObject({ success: true, action: 'created', issue: { number: 100 } });
      expect(calls.create[0].body).toBe(`diff for docs/a.md\n\n${issueMarker('docs/a.md')}`);
      expect(calls.list[0]).toMatchObject({ state: 'open', labels: 'spec-change' });
    });

    it('comments on the open issue that already tracks the file', async () => {
      const { octokit, calls } = fakeOctokit([trackedIssue(7, 'docs/a.md'), trackedIssue(8, 'docs/b.md')]);

      const results = await createIssues(
        octokit, repoRef, [rendered('docs/a.md'), rendered('docs/c.md')], options('comment'), false
      );

      expect(results.map(r => [r.action, r.issue?.number])).toEqual([['commented', 7], ['created', 100]]);
      expect(calls.comment).toEqual([
        expect.objectContaining({ issue_number: 7, body: expect.stringContaining('diff for docs/a.md') }),
      ]);
      expect(calls.create).toHaveLength(1);
    });

    it('skips files that already have an open issue in skip mode', async () => {
      const { octokit, calls } = fakeOctokit([trackedIssue(7, 'docs/a.md')]);

      const [result] = await createIssues(octokit, repoRef, [rendered('docs/a.md')], options('skip'), false);

      expect(result).toMatchObject({ action: 'skipped', issue: { number: 7 } });
      expect(calls.comment).toHaveLength(0);
      expect(calls.create).toHaveLength(0);
    });

    it('always creates without looking up issues in create mode', async () => {
      const { octokit, calls } = fakeOctokit([trackedIssue(7, 'docs/a.md')]);

      const [result] = await createIssues(octokit, repoRef, [rendered('docs/a.md')], options('create'), false);

      expect(result.action).toBe('created');
      expect(calls.list).toHaveLength(0);
    });

    it('makes no changes in dry run mode', async () => {
      const { octokit, calls } = fakeOctokit([trackedIssue(7, 'docs/a.md')]);

      const results = await createIssues(
        octokit, repoRef, [rendered('docs/a.md'), rendered('docs/b.md')], options('comment'), true
      );

      expect(results.map(r => r.action)).toEqual(['commented', 'created']);
      expect(calls.comment).toHaveLength(0);
      expect(calls.create).toHaveLength(0);
      expect(calls.update).toHaveLength(0);
    });

    it('matches an open issue via previousPath on rename, comments, and updates the marker', async () => {
      const { octokit, calls } = fakeOctokit([trackedIssue(7, 'docs/old-spec.md')]);

      const [result] = await createIssues(
        octokit,
        repoRef,
        [rendered('docs/new-spec.md', 'docs/old-spec.md')],
        options('comment'),
        false
      );

      expect(result).toEqual({
        success: true,
        action: 'commented',
        issue: { number: 7, url: 'https://x/7', title: 't' },
        filePath: 'docs/new-spec.md',
      });
      expect(calls.create).toHaveLength(0);
      expect(calls.comment).toEqual([
        expect.objectContaining({
          issue_number: 7,
          body: expect.stringContaining('renamed from `docs/old-spec.md`'),
        }),
      ]);
      expect(calls.update).toEqual([
        expect.objectContaining({
          issue_number: 7,
          body: `body\n\n${issueMarker('docs/new-spec.md')}`,
        }),
      ]);
    });

    it('matches previousPath in skip mode and updates the marker without commenting', async () => {
      const { octokit, calls } = fakeOctokit([trackedIssue(7, 'docs/old-spec.md')]);

      const [result] = await createIssues(
        octokit,
        repoRef,
        [rendered('docs/new-spec.md', 'docs/old-spec.md')],
        options('skip'),
        false
      );

      expect(result).toMatchObject({ action: 'skipped', issue: { number: 7 } });
      expect(calls.comment).toHaveLength(0);
      expect(calls.create).toHaveLength(0);
      expect(calls.update).toEqual([
        expect.objectContaining({
          issue_number: 7,
          body: `body\n\n${issueMarker('docs/new-spec.md')}`,
        }),
      ]);
    });

    it('does not re-update the marker when the open issue already tracks the new path', async () => {
      const { octokit, calls } = fakeOctokit([trackedIssue(7, 'docs/new-spec.md')]);

      const [result] = await createIssues(
        octokit,
        repoRef,
        [rendered('docs/new-spec.md', 'docs/old-spec.md')],
        options('comment'),
        false
      );

      expect(result).toMatchObject({ action: 'commented', issue: { number: 7 } });
      expect(calls.comment).toHaveLength(1);
      expect(calls.update).toHaveLength(0);
    });

    it('keeps the renamed file issue separate when a new file is added at previousPath', async () => {
      const { octokit, calls } = fakeOctokit([trackedIssue(7, 'docs/old-spec.md')]);

      const results = await createIssues(
        octokit,
        repoRef,
        [
          rendered('docs/old-spec.md'),
          rendered('docs/z-new-spec.md', 'docs/old-spec.md'),
        ],
        options('comment'),
        false
      );

      expect(results.map(r => [r.filePath, r.action, r.issue?.number])).toEqual([
        ['docs/old-spec.md', 'created', 100],
        ['docs/z-new-spec.md', 'commented', 7],
      ]);
      expect(calls.update).toEqual([
        expect.objectContaining({
          issue_number: 7,
          body: `body\n\n${issueMarker('docs/z-new-spec.md')}`,
        }),
      ]);
    });

    it('does not update markers in dry run mode when matched via previousPath', async () => {
      const { octokit, calls } = fakeOctokit([trackedIssue(7, 'docs/old-spec.md')]);

      const [result] = await createIssues(
        octokit,
        repoRef,
        [rendered('docs/new-spec.md', 'docs/old-spec.md')],
        options('comment'),
        true
      );

      expect(result).toMatchObject({ action: 'commented', issue: { number: 7 } });
      expect(calls.comment).toHaveLength(0);
      expect(calls.update).toHaveLength(0);
      expect(calls.create).toHaveLength(0);
    });
  });

  describe('updateIssueMarker', () => {
    it('replaces an existing marker while preserving surrounding content', () => {
      const original = `## Spec\n- [x] Checked\n\n${issueMarker('docs/old.md')}`;
      expect(updateIssueMarker(original, 'docs/new $pec-->.md')).toBe(
        `## Spec\n- [x] Checked\n\n${issueMarker('docs/new $pec-->.md')}`
      );
    });

    it('appends a marker when none is present', () => {
      expect(updateIssueMarker('## Spec', 'docs/new.md')).toBe(
        `## Spec\n\n${issueMarker('docs/new.md')}`
      );
    });
  });

  describe('findOpenSpecIssues', () => {
    it('matches markers on issues only, keeping the oldest issue per file', async () => {
      const { octokit } = fakeOctokit([
        trackedIssue(9, 'docs/my spec-->.md'),
        trackedIssue(3, 'docs/my spec-->.md'),
        { ...trackedIssue(4, 'docs/a.md'), pull_request: {} },
        { number: 5, body: 'Specification Change: docs/a.md' },
        { number: 6, body: null },
      ]);

      const found = await findOpenSpecIssues(octokit, repoRef, []);

      expect([...found.entries()].map(([file, issue]) => [file, issue.number])).toEqual([
        ['docs/my spec-->.md', 3],
      ]);
    });
  });

  describe('resolveMilestone', () => {
    const milestoneClient = (titles: string[]) => ({
      paginate: async () => titles.map((title, i) => ({ title, number: i + 1 })),
      rest: { issues: { listMilestones: () => undefined } },
    }) as unknown as Octokit;

    it('treats all-digit input as a milestone number', async () => {
      expect(await resolveMilestone(milestoneClient([]), repoRef, ' 12 ')).toBe(12);
    });

    it('looks up names that start with digits by title', async () => {
      const client = milestoneClient(['v1.0', '2025 Q1']);
      expect(await resolveMilestone(client, repoRef, '2025 q1')).toBe(2);
    });

    it('returns undefined for empty input or unknown names', async () => {
      expect(await resolveMilestone(milestoneClient([]), repoRef, '')).toBeUndefined();
      expect(await resolveMilestone(milestoneClient(['v1.0']), repoRef, 'v2.0')).toBeUndefined();
    });
  });
});

