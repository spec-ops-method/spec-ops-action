import * as core from '@actions/core';
import * as github from '@actions/github';
import { RenderedIssue } from './template-renderer';

export type OnExistingIssue = 'create' | 'comment' | 'skip';

export const ON_EXISTING_ISSUE_VALUES: readonly OnExistingIssue[] = ['create', 'comment', 'skip'];

export interface IssueOptions {
  labels: string[];
  assignees: string[];
  milestone?: number;
  onExistingIssue: OnExistingIssue;
}

export interface CreatedIssue {
  number: number;
  url: string;
  title: string;
}

export interface IssueCreationResult {
  success: boolean;
  action?: 'created' | 'commented' | 'skipped';
  issue?: CreatedIssue;
  error?: string;
  filePath: string;
}

export type Octokit = ReturnType<typeof github.getOctokit>;

export interface RepoRef {
  owner: string;
  repo: string;
}

const MARKER_PATTERN = /<!-- spec-ops-action:file=(\S+) -->/;

/**
 * Hidden marker identifying the spec file an issue tracks. The path is
 * URI-encoded so it can't contain `-->` or whitespace.
 */
export function issueMarker(filePath: string): string {
  return `<!-- spec-ops-action:file=${encodeURIComponent(filePath)} -->`;
}

/**
 * Finds open issues created by this action, keyed by the spec file they track
 */
export async function findOpenSpecIssues(
  octokit: Octokit,
  repoRef: RepoRef,
  labels: string[]
): Promise<Map<string, CreatedIssue>> {
  const issues = await octokit.paginate(octokit.rest.issues.listForRepo, {
    ...repoRef,
    state: 'open',
    per_page: 100,
    ...(labels.length > 0 ? { labels: labels.join(',') } : {}),
  });

  const byFile = new Map<string, CreatedIssue>();
  // Oldest first, so the earliest matching issue wins
  for (const issue of [...issues].sort((a, b) => a.number - b.number)) {
    if (issue.pull_request) continue;
    const match = issue.body?.match(MARKER_PATTERN);
    if (!match) continue;
    let filePath: string;
    try {
      filePath = decodeURIComponent(match[1]);
    } catch {
      continue;
    }
    if (!byFile.has(filePath)) {
      byFile.set(filePath, { number: issue.number, url: issue.html_url, title: issue.title });
    }
  }
  return byFile;
}

/**
 * Creates (or comments on / skips existing) GitHub issues for the rendered issues
 */
export async function createIssues(
  octokit: Octokit,
  repoRef: RepoRef,
  issues: Array<{ rendered: RenderedIssue; filePath: string }>,
  options: IssueOptions,
  dryRun: boolean
): Promise<IssueCreationResult[]> {
  let existing = new Map<string, CreatedIssue>();
  if (options.onExistingIssue !== 'create') {
    try {
      existing = await findOpenSpecIssues(octokit, repoRef, options.labels);
      core.debug(`Found ${existing.size} open issue(s) tracking spec files`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!dryRun) {
        throw new Error(`Could not check for existing issues: ${message}`, { cause: error });
      }
      core.warning(`Could not check for existing issues (dry run continues): ${message}`);
    }
  }

  if (dryRun) {
    core.info('🔍 Dry run mode - no issues will be created or commented on');
  }

  const results: IssueCreationResult[] = [];
  for (const { rendered, filePath } of issues) {
    const match = existing.get(filePath);
    try {
      if (match && options.onExistingIssue === 'skip') {
        core.info(`⏭️  Skipping ${filePath}: open issue #${match.number} already tracks it`);
        results.push({ success: true, action: 'skipped', issue: match, filePath });
      } else if (match && options.onExistingIssue === 'comment') {
        if (dryRun) {
          core.info(`\n💬 Would comment on #${match.number} for: ${filePath}`);
        } else {
          await octokit.rest.issues.createComment({
            ...repoRef,
            issue_number: match.number,
            body: `### Specification updated again\n\n${rendered.body}`,
          });
          core.info(`💬 Commented on issue #${match.number} for ${filePath}: ${match.url}`);
        }
        results.push({ success: true, action: 'commented', issue: match, filePath });
      } else if (dryRun) {
        logDryRunIssue(rendered, filePath, options);
        results.push({
          success: true,
          action: 'created',
          filePath,
          issue: { number: 0, url: '(dry run)', title: rendered.title },
        });
      } else {
        results.push({
          success: true,
          action: 'created',
          filePath,
          issue: await createIssue(octokit, repoRef, rendered, filePath, options),
        });
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      core.warning(`❌ Failed to process issue for ${filePath}: ${errorMessage}`);
      results.push({ success: false, error: errorMessage, filePath });
    }
  }

  return results;
}

async function createIssue(
  octokit: Octokit,
  repoRef: RepoRef,
  rendered: RenderedIssue,
  filePath: string,
  options: IssueOptions
): Promise<CreatedIssue> {
  core.info(`Creating issue for: ${filePath}`);

  const response = await octokit.rest.issues.create({
    ...repoRef,
    title: rendered.title,
    body: `${rendered.body}\n\n${issueMarker(filePath)}`,
    labels: options.labels,
    ...(options.assignees.length > 0 ? { assignees: options.assignees } : {}),
    ...(options.milestone ? { milestone: options.milestone } : {}),
  });

  const createdIssue: CreatedIssue = {
    number: response.data.number,
    url: response.data.html_url,
    title: response.data.title,
  };
  core.info(`✅ Created issue #${createdIssue.number}: ${createdIssue.url}`);
  return createdIssue;
}

function logDryRunIssue(rendered: RenderedIssue, filePath: string, options: IssueOptions): void {
  core.info(`\n📄 Would create issue for: ${filePath}`);
  core.info(`   Title: ${rendered.title}`);
  core.info(`   Labels: ${options.labels.join(', ')}`);
  if (options.assignees.length > 0) {
    core.info(`   Assignees: ${options.assignees.join(', ')}`);
  }
  if (options.milestone) {
    core.info(`   Milestone: ${options.milestone}`);
  }
  // Avoid logging body preview to reduce risk of exposing sensitive content
}

/**
 * Resolves a milestone name to its number
 */
export async function resolveMilestone(
  token: string,
  milestoneInput: string
): Promise<number | undefined> {
  if (!milestoneInput) {
    return undefined;
  }

  // If it's already a number, use it directly
  const milestoneNumber = parseInt(milestoneInput, 10);
  if (!isNaN(milestoneNumber)) {
    return milestoneNumber;
  }

  // Otherwise, look up by name
  try {
    const octokit = github.getOctokit(token);
    const { owner, repo } = github.context.repo;

    const { data: milestones } = await octokit.rest.issues.listMilestones({
      owner,
      repo,
      state: 'open',
    });

    const milestone = milestones.find(
      m => m.title.toLowerCase() === milestoneInput.toLowerCase()
    );

    if (milestone) {
      core.debug(`Resolved milestone "${milestoneInput}" to number ${milestone.number}`);
      return milestone.number;
    } else {
      core.warning(`Milestone "${milestoneInput}" not found`);
      return undefined;
    }
  } catch (error) {
    core.warning(`Failed to resolve milestone: ${error}`);
    return undefined;
  }
}

/**
 * Parses comma-separated list into array, trimming whitespace
 */
export function parseCommaSeparatedList(input: string | undefined): string[] {
  if (!input || input.trim() === '') {
    return [];
  }
  return input.split(',').map(item => item.trim()).filter(item => item.length > 0);
}
