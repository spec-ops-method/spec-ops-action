import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { resolveDiffRange } from '../src/diff-range';
import { detectChangedFiles, FileDetectorOptions } from '../src/file-detector';
import { generateDiffs } from '../src/diff-generator';
import { createTempRepo, TempRepo } from './helpers';

const detectorOptions: FileDetectorOptions = {
  patterns: ['**/*specification*.md'],
  excludePatterns: [],
  caseSensitive: false,
  createOnNewFiles: true,
  createOnDeletedFiles: true,
};

describe('resolveDiffRange', () => {
  let repo: TempRepo;

  beforeEach(() => {
    repo = createTempRepo();
  });

  afterEach(() => repo.cleanup());

  it('covers every commit in a multi-commit push', async () => {
    const before = repo.commit({ 'docs/api-specification.md': 'v1\n' });
    repo.commit({ 'docs/api-specification.md': 'v1\nv2\n' }, 'change spec');
    const after = repo.commit({ 'README.md': 'unrelated' }, 'later commit');

    const range = await resolveDiffRange({
      eventName: 'push',
      payload: { before, after },
      sha: after,
    });
    expect(range).toEqual({ base: before, head: after, mergeBase: false });

    const files = await detectChangedFiles(detectorOptions, range);
    expect(files).toEqual([{ path: 'docs/api-specification.md', changeType: 'modified' }]);

    const [diff] = await generateDiffs(files, { contextLines: 3, maxLines: 500 }, range);
    expect(diff.diff).toContain('+v2');
  });

  it('falls back to the parent commit when a new branch is pushed', async () => {
    repo.commit({ 'a.txt': '1' });
    const after = repo.commit({ 'a.txt': '2' });

    const range = await resolveDiffRange({
      eventName: 'push',
      payload: { before: '0000000000000000000000000000000000000000', after },
      sha: after,
    });

    expect(range).toEqual({ base: 'HEAD~1', head: 'HEAD', mergeBase: false });
  });

  it('falls back to the parent commit when the push base cannot be found', async () => {
    repo.commit({ 'a.txt': '1' });
    const after = repo.commit({ 'a.txt': '2' });

    const range = await resolveDiffRange({
      eventName: 'push',
      payload: { before: 'deadbeef'.repeat(5), after },
      sha: after,
    });

    expect(range).toEqual({ base: 'HEAD~1', head: 'HEAD', mergeBase: false });
  });

  it('returns null for the initial commit, so all files are treated as added', async () => {
    const after = repo.commit({ 'docs/api-specification.md': 'v1\n' });

    const range = await resolveDiffRange({ eventName: 'push', payload: { after }, sha: after });
    expect(range).toBeNull();

    const files = await detectChangedFiles(detectorOptions, range);
    expect(files).toEqual([{ path: 'docs/api-specification.md', changeType: 'added' }]);

    const [diff] = await generateDiffs(files, { contextLines: 3, maxLines: 500 }, range);
    expect(diff.diff).toContain('+v1');
  });

  it('diffs a PR merge commit against its first parent', async () => {
    repo.commit({ 'a-specification.md': 'a1\n', 'b-specification.md': 'b1\n' });
    repo.git('checkout', '-qb', 'feature');
    repo.commit({ 'a-specification.md': 'a1\na2\n' }, 'PR change');
    repo.git('checkout', '-q', '-');
    repo.commit({ 'b-specification.md': 'b1\nb2\n' }, 'base branch moved on');
    repo.git('merge', '-q', '--no-ff', '-m', 'Merge feature', 'feature');

    const range = await resolveDiffRange({
      eventName: 'pull_request',
      payload: {},
      sha: repo.git('rev-parse', 'HEAD'),
      baseRef: 'main',
    });
    expect(range).toEqual({ base: 'HEAD^1', head: 'HEAD', mergeBase: false });

    const files = await detectChangedFiles(detectorOptions, range);
    expect(files).toEqual([{ path: 'a-specification.md', changeType: 'modified' }]);
  });

  it('fails instead of flagging every file when the range cannot be diffed', async () => {
    repo.commit({ 'a-specification.md': 'a1\n' });
    const range = await resolveDiffRange({
      eventName: 'pull_request',
      payload: {},
      sha: repo.git('rev-parse', 'HEAD'),
      baseRef: 'main',
    });

    await expect(detectChangedFiles(detectorOptions, range)).rejects.toThrow(/fetch-depth/);
  });
});

