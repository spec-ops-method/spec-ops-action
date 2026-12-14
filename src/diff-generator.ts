import * as core from '@actions/core';
import { ChangedFile } from './file-detector';
import { git } from './git';
import { DiffRange, rangeArgs } from './diff-range';

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

export interface DiffOptions {
  contextLines: number;
  maxLines: number;
}

export interface FileDiff {
  file: ChangedFile;
  diff: string;
  truncated: boolean;
  lineCount: number;
}

/**
 * Generates git diffs for the specified changed files
 */
export async function generateDiffs(
  files: ChangedFile[],
  options: DiffOptions,
  range: DiffRange | null
): Promise<FileDiff[]> {
  const diffs: FileDiff[] = [];

  for (const file of files) {
    const diff = await generateDiffForFile(file, options, range);
    diffs.push(diff);
  }

  return diffs;
}

/**
 * Generates a diff for a single file
 */
async function generateDiffForFile(
  file: ChangedFile,
  options: DiffOptions,
  range: DiffRange | null
): Promise<FileDiff> {
  const { contextLines, maxLines } = options;
  
  try {
    const paths = file.changeType === 'renamed' && file.previousPath
      ? [file.previousPath, file.path]
      : [file.path];

    // With no base commit, diff against the empty tree so the whole file shows as added
    const revs = range ? rangeArgs(range) : [EMPTY_TREE, 'HEAD'];
    const stdout = await git(['diff', `-U${contextLines}`, ...revs, '--', ...paths]);
    
    return processDiffOutput(file, stdout, maxLines);
  } catch (error) {
    core.warning(`Failed to generate diff for ${file.path}: ${error}`);
    return {
      file,
      diff: `Unable to generate diff for this file.`,
      truncated: false,
      lineCount: 0,
    };
  }
}

/**
 * Processes diff output, handling truncation if needed
 */
function processDiffOutput(
  file: ChangedFile,
  rawDiff: string,
  maxLines: number
): FileDiff {
  const lines = rawDiff.split('\n');
  const lineCount = lines.length;
  
  let diff: string;
  let truncated = false;

  if (lineCount > maxLines) {
    // Truncate the diff and add a note
    const truncatedLines = lines.slice(0, maxLines);
    truncatedLines.push('');
    truncatedLines.push(`... (diff truncated, ${lineCount - maxLines} more lines)`);
    diff = truncatedLines.join('\n');
    truncated = true;
    core.debug(`Diff for ${file.path} truncated from ${lineCount} to ${maxLines} lines`);
  } else {
    diff = rawDiff;
  }

  return {
    file,
    diff,
    truncated,
    lineCount,
  };
}

/**
 * Formats a diff as a markdown code block. The fence is made longer than any
 * backtick run in the diff so the content can't close the block early.
 */
export function formatDiffAsCodeBlock(diff: string): string {
  if (!diff || diff.trim().length === 0) {
    return '```\nNo changes detected.\n```';
  }
  const longestRun = Math.max(0, ...(diff.match(/`+/g) ?? []).map(run => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  return `${fence}diff\n${diff}\n${fence}`;
}
