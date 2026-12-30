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

export interface TrackedIssue extends CreatedIssue {
  body?: string;
}

export interface IssueToCreate {
  rendered: RenderedIssue;
  filePath: string;
  previousPath?: string;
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
 * Replaces the hidden tracking marker in an issue body with a marker for
 * newFilePath (or appends one if none is present).
 */
export function updateIssueMarker(body: string, newFilePath: string): string {
  const newMarker = issueMarker(newFilePath);
  if (MARKER_PATTERN.test(body)) {
    return body.replace(MARKER_PATTERN, () => newMarker);
  }
  return `${body}\n\n${newMarker}`;
}

/**
 * Finds open issues created by this action, keyed by the spec file they track
 */
export async function findOpenSpecIssues(
  octokit: Octokit,
  repoRef: RepoRef,
  labels: string[]
): Promise<Map<string, TrackedIssue>> {
  const issues = await octokit.paginate(octokit.rest.issues.listForRepo, {
    ...repoRef,
    state: 'open',
    per_page: 100,
    ...(labels.length > 0 ? { labels: labels.join(',') } : {}),
  });

  const byFile = new Map<string, TrackedIssue>();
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
      byFile.set(filePath, {
        number: issue.number,
        url: issue.html_url,
        title: issue.title,
        body: issue.body ?? undefined,
      });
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
  issues: IssueToCreate[],
  options: IssueOptions,
  dryRun: boolean
): Promise<IssueCreationResult[]> {
  let existing = new Map<string, TrackedIssue>();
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

  // Reserve existing issues whose tracked path was renamed in this batch so a
  // newly added file at the old path does not claim the renamed file's issue
  const claimedPreviousPaths = new Set(
    issues
      .filter(
        i =>
          i.previousPath &&
          i.previousPath !== i.filePath &&
          !existing.has(i.filePath) &&
          existing.has(i.previousPath)
      )
      .map(i => i.previousPath!)
  );

  const results: IssueCreationResult[] = [];
  for (const { rendered, filePath, previousPath } of issues) {
    const directMatch = !claimedPreviousPaths.has(filePath) ? existing.get(filePath) : undefined;
    const previousMatch = !directMatch && previousPath ? existing.get(previousPath) : undefined;
    const match = directMatch ?? previousMatch;
    const matchedPreviousPath = !directMatch && !!previousMatch && !!previousPath;

    try {
      if (match && options.onExistingIssue === 'skip') {
        const issueRef: CreatedIssue = { number: match.number, url: match.url, title: match.title };
        if (matchedPreviousPath) {
          await syncRenamedIssueMarker(octokit, repoRef, match, previousPath, filePath, existing, dryRun);
        }
        core.info(`⏭️  Skipping ${filePath}: open issue #${match.number} already tracks it`);
        results.push({ success: true, action: 'skipped', issue: issueRef, filePath });
      } else if (match && options.onExistingIssue === 'comment') {
        const issueRef: CreatedIssue = { number: match.number, url: match.url, title: match.title };
        if (dryRun) {
          core.info(`\n💬 Would comment on #${match.number} for: ${filePath}`);
          if (matchedPreviousPath) {
            await syncRenamedIssueMarker(octokit, repoRef, match, previousPath, filePath, existing, true);
          }
        } else {
          const heading = matchedPreviousPath
            ? `### Specification updated again (renamed from \`${previousPath}\`)`
            : '### Specification updated again';
          await octokit.rest.issues.createComment({
            ...repoRef,
            issue_number: match.number,
            body: `${heading}\n\n${rendered.body}`,
          });
          core.info(`💬 Commented on issue #${match.number} for ${filePath}: ${match.url}`);
          if (matchedPreviousPath) {
            await syncRenamedIssueMarker(octokit, repoRef, match, previousPath, filePath, existing, false);
          }
        }
        results.push({ success: true, action: 'commented', issue: issueRef, filePath });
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

async function syncRenamedIssueMarker(
  octokit: Octokit,
  repoRef: RepoRef,
  match: TrackedIssue,
  previousPath: string,
  newPath: string,
  existing: Map<string, TrackedIssue>,
  dryRun: boolean
): Promise<void> {
  const updatedBody = match.body !== undefined ? updateIssueMarker(match.body, newPath) : undefined;
  if (dryRun) {
    core.info(`   Would update tracking marker on #${match.number} from ${previousPath} to ${newPath}`);
    moveTrackedIssue(existing, match, previousPath, newPath, updatedBody);
    return;
  }
  if (updatedBody !== undefined && updatedBody !== match.body) {
    await octokit.rest.issues.update({
      ...repoRef,
      issue_number: match.number,
      body: updatedBody,
    });
    core.info(`🔄 Updated tracking marker on issue #${match.number} from ${previousPath} to ${newPath}`);
  }
  moveTrackedIssue(existing, match, previousPath, newPath, updatedBody);
}

function moveTrackedIssue(
  existing: Map<string, TrackedIssue>,
  match: TrackedIssue,
  previousPath: string,
  newPath: string,
  updatedBody: string | undefined
): void {
  if (existing.get(previousPath)?.number === match.number) {
    existing.delete(previousPath);
  }
  existing.set(newPath, { ...match, body: updatedBody });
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
 * Resolves a milestone input to its number. All-digit input is treated as a
 * milestone number; anything else (e.g. "2025 Q1") is looked up by title.
 */
export async function resolveMilestone(
  octokit: Octokit,
  repoRef: RepoRef,
  milestoneInput: string
): Promise<number | undefined> {
  const input = milestoneInput.trim();
  if (!input) {
    return undefined;
  }

  if (/^\d+$/.test(input)) {
    return parseInt(input, 10);
  }

  try {
    const milestones = await octokit.paginate(octokit.rest.issues.listMilestones, {
      ...repoRef,
      state: 'open',
      per_page: 100,
    });

    const milestone = milestones.find(
      m => m.title.toLowerCase() === input.toLowerCase()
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
