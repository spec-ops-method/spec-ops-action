import * as core from '@actions/core';
import { git } from './git';
import { TemplateContext } from './template-renderer';

export interface EventContext {
  eventName: string;
  sha: string;
  ref: string;
  actor?: string;
  refName?: string;
  headRef?: string;
  pullRequest?: {
    number?: number;
    title?: string;
    head?: { sha?: string };
    user?: { login?: string };
  };
}

/**
 * Builds the commit/PR/branch template variables for the triggering event.
 * For pull requests this describes the PR's head commit rather than the
 * temporary merge commit that actions/checkout checks out by default.
 */
export async function buildEventContext(event: EventContext): Promise<Partial<TemplateContext>> {
  const pr = event.eventName === 'pull_request' ? event.pullRequest : undefined;
  const commitSha = pr?.head?.sha || event.sha;

  const context: Partial<TemplateContext> = {
    commit_sha: commitSha,
    commit_sha_short: commitSha.substring(0, 7),
    branch: pr
      ? event.headRef || ''
      : event.refName || event.ref.replace(/^refs\/(heads|tags)\//, ''),
    author: pr?.user?.login || event.actor || '',
  };

  try {
    const [message, date, authorName] = (
      await git(['log', '-1', '--format=%s%n%ci%n%an', commitSha, '--'])
    ).split('\n');
    context.commit_message = message;
    context.commit_date = date;
    context.author ||= authorName;
  } catch (error) {
    core.debug(`Could not get commit info for ${commitSha}: ${error}`);
  }

  if (pr?.number) {
    context.pr_number = pr.number.toString();
    context.pr_title = pr.title || '';
  }

  return context;
}
