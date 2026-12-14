import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { formatDiffAsCodeBlock, generateDiffs } from '../src/diff-generator';

describe('diff-generator', () => {
  describe('formatDiffAsCodeBlock', () => {
    it('should wrap diff in code block with diff syntax', () => {
      const diff = `--- a/file.md
+++ b/file.md
@@ -1,3 +1,3 @@
 line 1
-old line 2
+new line 2
 line 3`;
      
      const result = formatDiffAsCodeBlock(diff);
      
      expect(result).toBe('```diff\n' + diff + '\n```');
    });

    it('should handle empty diff', () => {
      const result = formatDiffAsCodeBlock('');
      expect(result).toBe('```\nNo changes detected.\n```');
    });

    it('should handle whitespace-only diff', () => {
      const result = formatDiffAsCodeBlock('   \n  \n');
      expect(result).toBe('```\nNo changes detected.\n```');
    });

    it('should preserve diff content exactly', () => {
      const diff = '+added line\n-removed line\n unchanged';
      const result = formatDiffAsCodeBlock(diff);
      expect(result).toContain('+added line');
      expect(result).toContain('-removed line');
      expect(result).toContain(' unchanged');
    });
  });

  describe('generateDiffs', () => {
    const originalCwd = process.cwd();
    let repo: string;

    beforeEach(() => {
      repo = fs.mkdtempSync(path.join(os.tmpdir(), 'spec-ops-'));
      process.chdir(repo);
      const run = (...args: string[]) => execFileSync('git', args, { cwd: repo });
      run('init', '-q');
      run('config', 'user.email', 'test@example.com');
      run('config', 'user.name', 'test');
      fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed');
      run('add', '.');
      run('commit', '-qm', 'seed');
    });

    afterEach(() => {
      process.chdir(originalCwd);
      fs.rmSync(repo, { recursive: true, force: true });
    });

    it('treats shell metacharacters in file paths literally', async () => {
      const name = '$(touch pwned)`touch pwned2`-specification.md';
      fs.writeFileSync(path.join(repo, name), '# spec');
      execFileSync('git', ['add', '.'], { cwd: repo });
      execFileSync('git', ['commit', '-qm', 'add spec'], { cwd: repo });

      const [result] = await generateDiffs(
        [{ path: name, changeType: 'added' }],
        { contextLines: 3, maxLines: 500 }
      );

      expect(result.diff).toContain('+# spec');
      expect(fs.existsSync(path.join(repo, 'pwned'))).toBe(false);
      expect(fs.existsSync(path.join(repo, 'pwned2'))).toBe(false);
    });
  });
});
