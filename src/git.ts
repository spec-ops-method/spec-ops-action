import * as core from '@actions/core';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

/**
 * Runs a git command without a shell, so file paths and refs are passed
 * as literal arguments and cannot be interpreted as shell syntax.
 */
export async function git(args: string[]): Promise<string> {
  core.debug(`Running: git ${args.join(' ')}`);
  const { stdout } = await execFileAsync('git', args, { maxBuffer: 10 * 1024 * 1024 });
  return stdout;
}
