import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface TempRepo {
  dir: string;
  git: (...args: string[]) => string;
  /** Writes the given files and commits them, returning the new commit SHA */
  commit: (files: Record<string, string>, message?: string) => string;
  cleanup: () => void;
}

/**
 * Creates a throwaway git repository and makes it the working directory
 */
export function createTempRepo(): TempRepo {
  const originalCwd = process.cwd();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-ops-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf-8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  process.chdir(dir);

  return {
    dir,
    git,
    commit: (files, message = 'commit') => {
      for (const [name, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), content);
      }
      git('add', '-A');
      git('commit', '-qm', message);
      return git('rev-parse', 'HEAD');
    },
    cleanup: () => {
      process.chdir(originalCwd);
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
