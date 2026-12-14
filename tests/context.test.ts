import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { buildEventContext } from '../src/context';
import { createTempRepo, TempRepo } from './helpers';

describe('buildEventContext', () => {
  let repo: TempRepo;

  beforeEach(() => {
    repo = createTempRepo();
  });

  afterEach(() => repo.cleanup());

  it('describes the PR head commit rather than the merge commit', async () => {
    repo.commit({ 'a.md': '1' }, 'initial');
    repo.git('checkout', '-qb', 'feature');
    const headSha = repo.commit({ 'a.md': '2' }, 'Update the spec');
    repo.git('checkout', '-q', '-');
    repo.git('merge', '-q', '--no-ff', '-m', 'Merge abc into def', 'feature');
    const mergeSha = repo.git('rev-parse', 'HEAD');

    const context = await buildEventContext({
      eventName: 'pull_request',
      sha: mergeSha,
      ref: 'refs/pull/7/merge',
      actor: 'someone-who-reran-the-job',
      refName: '7/merge',
      headRef: 'feature',
      pullRequest: { number: 7, title: 'Spec tweak', head: { sha: headSha }, user: { login: 'pr-author' } },
    });

    expect(context).toMatchObject({
      commit_sha: headSha,
      commit_sha_short: headSha.substring(0, 7),
      commit_message: 'Update the spec',
      branch: 'feature',
      author: 'pr-author',
      pr_number: '7',
      pr_title: 'Spec tweak',
    });
  });

  it('describes the pushed commit for push events', async () => {
    const sha = repo.commit({ 'a.md': '1' }, 'Push commit');

    const context = await buildEventContext({
      eventName: 'push',
      sha,
      ref: 'refs/heads/main',
      actor: 'pusher',
      refName: 'main',
    });

    expect(context).toMatchObject({
      commit_sha: sha,
      commit_message: 'Push commit',
      branch: 'main',
      author: 'pusher',
    });
    expect(context.pr_number).toBeUndefined();
  });
});
