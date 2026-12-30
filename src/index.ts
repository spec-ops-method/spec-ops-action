import * as core from '@actions/core';
import * as github from '@actions/github';
import { buildEventContext } from './context';
import { detectChangedFiles, parsePatterns, FileDetectorOptions } from './file-detector';
import { generateDiffs, DiffOptions } from './diff-generator';
import { resolveDiffRange } from './diff-range';
import { renderIssue, RenderOptions } from './template-renderer';
import {
  createIssues,
  resolveMilestone,
  parseCommaSeparatedList,
  IssueOptions,
  OnExistingIssue,
  ON_EXISTING_ISSUE_VALUES,
} from './issue-creator';

interface ActionInputs {
  // File detection
  filePattern: string;
  filePatterns: string;
  excludePattern: string;
  caseSensitive: boolean;
  
  // Issue content
  issueTitleTemplate: string;
  issueBodyTemplate: string;
  includeDiff: boolean;
  diffContextLines: number;
  maxDiffLines: number;
  includeFileLink: boolean;
  includeCommitLink: boolean;
  includePrLink: boolean;
  
  // Issue metadata
  labels: string;
  assignees: string;
  milestone: string;
  
  // Behavior
  createOnNewFiles: boolean;
  createOnDeletedFiles: boolean;
  createOnPureRenames: boolean;
  onExistingIssue: OnExistingIssue;
  dryRun: boolean;
  githubToken: string;
}

async function run(): Promise<void> {
  try {
    // Validate event type
    const eventName = github.context.eventName;
    if (eventName !== 'push' && eventName !== 'pull_request') {
      core.warning(`This action is designed for 'push' and 'pull_request' events. Current event: '${eventName}'. Exiting gracefully.`);
      setEmptyOutputs();
      return;
    }

    core.info(`🚀 Spec Ops Action running on '${eventName}' event`);

    // Parse inputs
    const inputs = parseInputs();
    
    // Build file detection options
    const patterns = parsePatterns(inputs.filePattern, inputs.filePatterns);
    if (patterns.length === 0) {
      patterns.push('**/*specification*.md'); // Default pattern
    }
    
    const excludePatterns = inputs.excludePattern 
      ? parsePatterns(inputs.excludePattern, undefined)
      : [];

    core.info(`📁 Looking for files matching: ${patterns.join(', ')}`);
    if (excludePatterns.length > 0) {
      core.info(`   Excluding: ${excludePatterns.join(', ')}`);
    }

    const fileDetectorOptions: FileDetectorOptions = {
      patterns,
      excludePatterns,
      caseSensitive: inputs.caseSensitive,
      createOnNewFiles: inputs.createOnNewFiles,
      createOnDeletedFiles: inputs.createOnDeletedFiles,
      createOnPureRenames: inputs.createOnPureRenames,
    };

    const range = await resolveDiffRange({
      eventName,
      payload: { before: github.context.payload.before, after: github.context.payload.after },
      sha: github.context.sha,
      baseRef: process.env.GITHUB_BASE_REF,
    });
    core.info(range
      ? `🔀 Comparing ${range.base}${range.mergeBase ? '...' : '..'}${range.head}`
      : '🔀 No base commit found; treating all tracked files as added');

    // Detect changed specification files
    const changedFiles = await detectChangedFiles(fileDetectorOptions, range);
    
    if (changedFiles.length === 0) {
      core.info('📭 No specification files changed. Nothing to do.');
      setEmptyOutputs();
      return;
    }

    core.info(`📋 Found ${changedFiles.length} changed specification file(s):`);
    changedFiles.forEach(f => core.info(`   - ${f.path} (${f.changeType})`));

    // Set files-detected output early
    core.setOutput('files-detected', JSON.stringify(changedFiles.map(f => f.path)));
    core.setOutput('files-count', changedFiles.length.toString());

    // Generate diffs
    const diffOptions: DiffOptions = {
      contextLines: inputs.diffContextLines,
      maxLines: inputs.maxDiffLines,
    };
    
    const diffs = await generateDiffs(changedFiles, diffOptions, range);

    // Get context for templates
    const templateContext = await buildEventContext({
      eventName,
      sha: github.context.sha,
      ref: github.context.ref,
      actor: process.env.GITHUB_ACTOR,
      refName: process.env.GITHUB_REF_NAME,
      headRef: process.env.GITHUB_HEAD_REF,
      pullRequest: github.context.payload.pull_request,
    });

    // Render issues
    const renderOptions: RenderOptions = {
      titleTemplate: inputs.issueTitleTemplate,
      bodyTemplate: inputs.issueBodyTemplate,
      includeDiff: inputs.includeDiff,
      includeFileLink: inputs.includeFileLink,
      includeCommitLink: inputs.includeCommitLink,
      includePrLink: inputs.includePrLink,
    };

    const issuesToCreate = diffs.map(fileDiff => ({
      rendered: renderIssue(fileDiff, renderOptions, templateContext),
      filePath: fileDiff.file.path,
      ...(fileDiff.file.previousPath ? { previousPath: fileDiff.file.previousPath } : {}),
    }));

    const octokit = github.getOctokit(inputs.githubToken);
    const milestoneNumber = await resolveMilestone(octokit, github.context.repo, inputs.milestone);

    // Create issues
    const issueOptions: IssueOptions = {
      labels: parseCommaSeparatedList(inputs.labels),
      assignees: parseCommaSeparatedList(inputs.assignees),
      milestone: milestoneNumber,
      onExistingIssue: inputs.onExistingIssue,
    };

    const results = await createIssues(
      octokit,
      github.context.repo,
      issuesToCreate,
      issueOptions,
      inputs.dryRun
    );

    // Process results
    const issueNumbers = (action: string) =>
      results.filter(r => r.success && r.action === action).map(r => r.issue!.number);
    const created = issueNumbers('created');
    const updated = issueNumbers('commented');
    const skipped = issueNumbers('skipped');
    const failedIssues = results.filter(r => !r.success);

    // Set outputs
    core.setOutput('issues-created', JSON.stringify(created));
    core.setOutput('issues-count', created.length.toString());
    core.setOutput('issues-updated', JSON.stringify(updated));

    // Summary
    core.info('');
    core.info('📊 Summary:');
    core.info(`   Files detected: ${changedFiles.length}`);
    core.info(`   Issues created: ${created.length}`);
    core.info(`   Existing issues commented on: ${updated.length}`);
    if (skipped.length > 0) {
      core.info(`   Skipped (already tracked): ${skipped.length}`);
    }
    
    if (failedIssues.length > 0) {
      core.warning(`   Failed: ${failedIssues.length}`);
      failedIssues.forEach(f => core.warning(`      - ${f.filePath}: ${f.error}`));
    }

    if (inputs.dryRun) {
      core.info('   (Dry run mode - no issues were actually created or commented on)');
    }

    // Fail if every file failed
    if (failedIssues.length === results.length && results.length > 0 && !inputs.dryRun) {
      core.setFailed('Failed to create or update any issues. Check the logs for details.');
    }

  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (error instanceof Error && error.cause) {
      core.info(`Cause: ${error.cause}`);
    }
    core.setFailed(`Action failed: ${errorMessage}`);
  }
}

function parseInputs(): ActionInputs {
  return {
    // File detection
    filePattern: core.getInput('file-pattern'),
    filePatterns: core.getInput('file-patterns'),
    excludePattern: core.getInput('exclude-pattern'),
    caseSensitive: core.getBooleanInput('case-sensitive'),
    
    // Issue content
    issueTitleTemplate: core.getInput('issue-title-template') || 'Specification Change: {{ filename }}',
    issueBodyTemplate: core.getInput('issue-body-template'),
    includeDiff: core.getBooleanInput('include-diff'),
    diffContextLines: parseInt(core.getInput('diff-context-lines') || '3', 10),
    maxDiffLines: parseInt(core.getInput('max-diff-lines') || '500', 10),
    includeFileLink: core.getBooleanInput('include-file-link'),
    includeCommitLink: core.getBooleanInput('include-commit-link'),
    includePrLink: core.getBooleanInput('include-pr-link'),
    
    // Issue metadata
    labels: core.getInput('labels') || 'spec-change',
    assignees: core.getInput('assignees'),
    milestone: core.getInput('milestone'),
    
    // Behavior
    createOnNewFiles: core.getBooleanInput('create-on-new-files'),
    createOnDeletedFiles: core.getBooleanInput('create-on-deleted-files'),
    createOnPureRenames: core.getInput('create-on-pure-renames')
      ? core.getBooleanInput('create-on-pure-renames')
      : false,
    onExistingIssue: parseOnExistingIssue(core.getInput('on-existing-issue')),
    dryRun: core.getBooleanInput('dry-run'),
    githubToken: core.getInput('github-token') || process.env.GITHUB_TOKEN || '',
  };
}

function parseOnExistingIssue(value: string): OnExistingIssue {
  const normalized = (value || 'comment').trim().toLowerCase();
  if (!(ON_EXISTING_ISSUE_VALUES as readonly string[]).includes(normalized)) {
    throw new Error(
      `Invalid on-existing-issue '${value}'. Expected one of: ${ON_EXISTING_ISSUE_VALUES.join(', ')}`
    );
  }
  return normalized as OnExistingIssue;
}

function setEmptyOutputs(): void {
  core.setOutput('issues-created', '[]');
  core.setOutput('issues-count', '0');
  core.setOutput('issues-updated', '[]');
  core.setOutput('files-detected', '[]');
  core.setOutput('files-count', '0');
}

run();
