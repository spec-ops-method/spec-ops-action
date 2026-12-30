import * as core from '@actions/core';
import micromatch from 'micromatch';
import { git } from './git';
import { DiffRange, rangeArgs } from './diff-range';

export interface ChangedFile {
  path: string;
  changeType: 'added' | 'modified' | 'deleted' | 'renamed';
  previousPath?: string;
  similarity?: number;
}

export interface FileDetectorOptions {
  patterns: string[];
  excludePatterns: string[];
  caseSensitive: boolean;
  createOnNewFiles: boolean;
  createOnDeletedFiles: boolean;
  createOnPureRenames?: boolean;
}

/**
 * Detects which specification files have changed in the current commit or PR
 */
export async function detectChangedFiles(
  options: FileDetectorOptions,
  range: DiffRange | null
): Promise<ChangedFile[]> {
  const {
    patterns,
    excludePatterns,
    caseSensitive,
    createOnNewFiles,
    createOnDeletedFiles,
    createOnPureRenames = false,
  } = options;

  // Get the list of changed files from git
  const changedFiles = await getChangedFilesFromGit(range);
  
  core.debug(`Found ${changedFiles.length} changed files in git`);
  changedFiles.forEach(f =>
    core.debug(`  ${f.changeType}${f.similarity !== undefined ? ` (${f.similarity}%)` : ''}: ${f.path}`)
  );

  // Filter files based on patterns
  const matchedFiles = filterFilesByPatterns(
    changedFiles,
    patterns,
    excludePatterns,
    caseSensitive
  );

  core.debug(`After pattern filtering: ${matchedFiles.length} files match`);

  // Filter based on change type settings
  const filteredFiles = matchedFiles.filter(file => {
    if (file.changeType === 'added' && !createOnNewFiles) {
      core.debug(`Skipping new file (create-on-new-files=false): ${file.path}`);
      return false;
    }
    if (file.changeType === 'deleted' && !createOnDeletedFiles) {
      core.debug(`Skipping deleted file (create-on-deleted-files=false): ${file.path}`);
      return false;
    }
    if (file.changeType === 'renamed' && file.similarity === 100 && !createOnPureRenames) {
      const from = file.previousPath ? `${file.previousPath} -> ` : '';
      core.info(`⏭️  Skipping pure rename (create-on-pure-renames=false): ${from}${file.path}`);
      return false;
    }
    return true;
  });

  return filteredFiles;
}

/**
 * Gets the list of changed files in the given range. With no range (initial
 * commit), every tracked file is treated as added.
 */
async function getChangedFilesFromGit(range: DiffRange | null): Promise<ChangedFile[]> {
  if (!range) {
    const stdout = await git(['ls-files']);
    return stdout
      .trim()
      .split('\n')
      .filter(line => line.length > 0)
      .map(path => ({ path, changeType: 'added' as const }));
  }

  try {
    const stdout = await git(['diff', '--name-status', ...rangeArgs(range)]);
    return parseGitDiffNameStatus(stdout);
  } catch (error) {
    // Don't fall back to listing every file: that would open an issue for every spec
    throw new Error(
      `Could not diff ${rangeArgs(range).join(' ')}. The checkout may be too shallow; ` +
      `try 'fetch-depth: 2' (or 0) on actions/checkout.`,
      { cause: error }
    );
  }
}

/**
 * Parses the output of git diff --name-status
 */
export function parseGitDiffNameStatus(output: string): ChangedFile[] {
  const lines = output.trim().split(/\r?\n/).filter(line => line.length > 0);
  const files: ChangedFile[] = [];

  for (const line of lines) {
    const parts = line.split('\t');
    const status = parts[0];
    const path = parts[1];

    if (!path) continue;

    let changeType: ChangedFile['changeType'];

    if (status.startsWith('R')) {
      // Renamed file: R100\told-name\tnew-name
      const newPath = parts[2];
      if (newPath) {
        const scoreText = status.slice(1);
        const similarity = /^\d+$/.test(scoreText) ? parseInt(scoreText, 10) : undefined;
        files.push({
          path: newPath,
          changeType: 'renamed',
          previousPath: path,
          ...(similarity !== undefined ? { similarity } : {}),
        });
      }
      continue;
    } else if (status === 'A') {
      changeType = 'added';
    } else if (status === 'D') {
      changeType = 'deleted';
    } else if (status === 'M' || status.startsWith('M')) {
      changeType = 'modified';
    } else {
      // Default to modified for other statuses (C for copied, etc.)
      changeType = 'modified';
    }

    files.push({ path, changeType });
  }

  return files;
}

/**
 * Filters files based on include and exclude glob patterns
 */
function filterFilesByPatterns(
  files: ChangedFile[],
  includePatterns: string[],
  excludePatterns: string[],
  caseSensitive: boolean
): ChangedFile[] {
  const matchOptions = { nocase: !caseSensitive };

  return files.filter(file => {
    // Check if file matches any include pattern
    const included = micromatch.isMatch(file.path, includePatterns, matchOptions);
    
    if (!included) {
      return false;
    }

    // Check if file matches any exclude pattern
    if (excludePatterns.length > 0) {
      const excluded = micromatch.isMatch(file.path, excludePatterns, matchOptions);
      if (excluded) {
        core.debug(`File excluded by pattern: ${file.path}`);
        return false;
      }
    }

    return true;
  });
}

/**
 * Parses input patterns from action inputs
 * Handles both single patterns and multi-line pattern lists
 */
export function parsePatterns(
  singlePattern: string | undefined,
  multiPattern: string | undefined
): string[] {
  const patterns: string[] = [];

  if (multiPattern) {
    // Multi-line patterns take precedence
    const lines = multiPattern.split('\n').map(line => line.trim()).filter(line => line.length > 0);
    patterns.push(...lines);
  } else if (singlePattern) {
    patterns.push(singlePattern);
  }

  return patterns;
}
