import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { formatDiffAsCodeBlock, generateDiffs } from '../src/diff-generator';
import { createTempRepo, TempRepo } from './helpers';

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

    it('uses a fence longer than any backtick run so content cannot escape', () => {
      const diff = ' intro\n+```\n+@everyone <img src=x>\n+````\n';

      const result = formatDiffAsCodeBlock(diff);

      expect(result).toBe('`````diff\n' + diff + '\n`````');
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
    let repo: TempRepo;

    beforeEach(() => {
      repo = createTempRepo();
      repo.commit({ 'seed.txt': 'seed' });
    });

    afterEach(() => repo.cleanup());

    it('treats shell metacharacters in file paths literally', async () => {
      const name = '$(touch pwned)`touch pwned2`-specification.md';
      repo.commit({ [name]: '# spec' });

      const [result] = await generateDiffs(
        [{ path: name, changeType: 'added' }],
        { contextLines: 3, maxLines: 500 },
        { base: 'HEAD~1', head: 'HEAD', mergeBase: false }
      );

      expect(result.diff).toContain('+# spec');
      expect(fs.existsSync(path.join(repo.dir, 'pwned'))).toBe(false);
      expect(fs.existsSync(path.join(repo.dir, 'pwned2'))).toBe(false);
    });
  });
});
