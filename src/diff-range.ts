import * as core from '@actions/core';
import { git } from './git';

/**
 * The commits to compare. When `mergeBase` is true the comparison is
 * `base...head` (changes on head since it diverged from base), otherwise
 * it is a direct `base..head` comparison.
 */
export interface DiffRange {
  base: string;
  head: string;
  mergeBase: boolean;
}

export interface RangeContext {
  eventName: string;
  payload: { before?: string; after?: string };
  sha: string;
  baseRef?: string;
}

const NULL_SHA = /^0+$/;

/**
 * Works out which commits to diff for the triggering event. Returns null
 * when there is no base to compare against (e.g. the repository's first commit).
 */
export async function resolveDiffRange(ctx: RangeContext): Promise<DiffRange | null> {
  if (ctx.eventName === 'pull_request') {
    // The default PR checkout is a merge commit whose first parent is the base
    // branch, so HEAD^1..HEAD is exactly what the PR changes
    if (await commitExists('HEAD^2')) {
      return { base: 'HEAD^1', head: 'HEAD', mergeBase: false };
    }
    if (ctx.baseRef) {
      try {
        await git(['fetch', '--depth=1', 'origin', '--', ctx.baseRef]);
      } catch (error) {
        core.debug(`Could not fetch base ref, continuing with existing refs: ${error}`);
      }
      return { base: `origin/${ctx.baseRef}`, head: 'HEAD', mergeBase: true };
    }
  }

  const { before, after } = ctx.payload;
  if (ctx.eventName === 'push' && before && !NULL_SHA.test(before)) {
    const head = after || ctx.sha;
    if (await ensureCommit(before)) {
      return { base: before, head, mergeBase: false };
    }
    core.warning(`Could not fetch push base ${before}; only the last commit will be checked.`);
  }

  // New branch, missing push base, or other events: fall back to the parent commit
  if (await commitExists('HEAD~1')) {
    return { base: 'HEAD~1', head: 'HEAD', mergeBase: false };
  }
  return null;
}

/**
 * Formats the range for `git diff`
 */
export function rangeArgs(range: DiffRange): string[] {
  return range.mergeBase ? [`${range.base}...${range.head}`] : [range.base, range.head];
}

async function ensureCommit(sha: string): Promise<boolean> {
  if (await commitExists(sha)) {
    return true;
  }
  try {
    await git(['fetch', '--depth=1', 'origin', '--', sha]);
  } catch (error) {
    core.debug(`Could not fetch ${sha}: ${error}`);
  }
  return commitExists(sha);
}

async function commitExists(rev: string): Promise<boolean> {
  try {
    await git(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}
