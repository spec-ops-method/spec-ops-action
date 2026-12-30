import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import {
  detectChangedFiles,
  parseGitDiffNameStatus,
  parsePatterns,
  FileDetectorOptions,
} from '../src/file-detector';
import { DiffRange } from '../src/diff-range';
import { createTempRepo, TempRepo } from './helpers';

describe('file-detector', () => {
  describe('parsePatterns', () => {
    it('should return single pattern when provided', () => {
      const result = parsePatterns('**/*.md', undefined);
      expect(result).toEqual(['**/*.md']);
    });

    it('should return multi-line patterns when provided', () => {
      const multiPattern = `specs/**/*.md
docs/specs/**/*.md
**/*-spec.md`;
      const result = parsePatterns(undefined, multiPattern);
      expect(result).toEqual([
        'specs/**/*.md',
        'docs/specs/**/*.md',
        '**/*-spec.md',
      ]);
    });

    it('should prefer multi-line patterns over single pattern', () => {
      const multiPattern = `specs/**/*.md
docs/**/*.md`;
      const result = parsePatterns('single/*.md', multiPattern);
      expect(result).toEqual(['specs/**/*.md', 'docs/**/*.md']);
    });

    it('should return empty array when no patterns provided', () => {
      const result = parsePatterns(undefined, undefined);
      expect(result).toEqual([]);
    });

    it('should filter out empty lines from multi-line patterns', () => {
      const multiPattern = `specs/**/*.md

docs/**/*.md
   
**/*-spec.md`;
      const result = parsePatterns(undefined, multiPattern);
      expect(result).toEqual([
        'specs/**/*.md',
        'docs/**/*.md',
        '**/*-spec.md',
      ]);
    });

    it('should trim whitespace from patterns', () => {
      const multiPattern = `  specs/**/*.md  
  docs/**/*.md  `;
      const result = parsePatterns(undefined, multiPattern);
      expect(result).toEqual(['specs/**/*.md', 'docs/**/*.md']);
    });
  });

  describe('parseGitDiffNameStatus', () => {
    it('captures similarity scores on renamed files (R100 vs R095)', () => {
      const output = [
        'R100\tdocs/old-specification.md\tdocs/new-specification.md',
        'R095\tdocs/v1-specification.md\tdocs/v2-specification.md',
        'R085\tdocs/a-spec.md\tdocs/b-spec.md',
      ].join('\n');

      expect(parseGitDiffNameStatus(output)).toEqual([
        {
          path: 'docs/new-specification.md',
          changeType: 'renamed',
          previousPath: 'docs/old-specification.md',
          similarity: 100,
        },
        {
          path: 'docs/v2-specification.md',
          changeType: 'renamed',
          previousPath: 'docs/v1-specification.md',
          similarity: 95,
        },
        {
          path: 'docs/b-spec.md',
          changeType: 'renamed',
          previousPath: 'docs/a-spec.md',
          similarity: 85,
        },
      ]);
    });

    it('parses added, modified, deleted, and bare rename statuses', () => {
      const output = [
        'A\tdocs/added-specification.md',
        'M\tdocs/modified-specification.md',
        'D\tdocs/deleted-specification.md',
        'R\tdocs/bare-old.md\tdocs/bare-new.md',
      ].join('\r\n');

      expect(parseGitDiffNameStatus(output)).toEqual([
        { path: 'docs/added-specification.md', changeType: 'added' },
        { path: 'docs/modified-specification.md', changeType: 'modified' },
        { path: 'docs/deleted-specification.md', changeType: 'deleted' },
        { path: 'docs/bare-new.md', changeType: 'renamed', previousPath: 'docs/bare-old.md' },
      ]);
    });
  });

  describe('detectChangedFiles', () => {
    let repo: TempRepo;
    const headRange: DiffRange = { base: 'HEAD~1', head: 'HEAD', mergeBase: false };
    const baseOptions: FileDetectorOptions = {
      patterns: ['**/*specification*.md'],
      excludePatterns: [],
      caseSensitive: false,
      createOnNewFiles: true,
      createOnDeletedFiles: true,
    };

    beforeAll(() => {
      repo = createTempRepo();
      const lines = Array.from({ length: 20 }, (_, i) => `Requirement ${i + 1}`).join('\n') + '\n';
      repo.commit({
        'docs/pure-specification.md': '# Auth Spec\n\nLine 1\nLine 2\nLine 3\n',
        'docs/edited-specification.md': lines,
        'README.md': '# Repo\n',
      });
      repo.git('mv', 'docs/pure-specification.md', 'docs/pure-renamed-specification.md');
      repo.git('mv', 'docs/edited-specification.md', 'docs/edited-renamed-specification.md');
      repo.git('mv', 'README.md', 'OVERVIEW.md');
      repo.commit(
        { 'docs/edited-renamed-specification.md': lines + 'Requirement 21\n' },
        'pure and modified renames'
      );
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    afterAll(() => {
      repo.cleanup();
    });

    it('skips pure renames (R100) by default while keeping modified renames (< 100%) and logging clearly', async () => {
      const writes: string[] = [];
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'));
        return true;
      });

      const files = await detectChangedFiles(baseOptions, headRange);

      expect(files).toHaveLength(1);
      expect(files[0]).toMatchObject({
        path: 'docs/edited-renamed-specification.md',
        changeType: 'renamed',
        previousPath: 'docs/edited-specification.md',
      });
      expect(files[0].similarity).toBeLessThan(100);
      expect(files[0].similarity).toBeGreaterThan(50);

      const infoLogs = writes.filter(line => !line.startsWith('::debug::'));
      expect(infoLogs).toHaveLength(1);
      expect(infoLogs[0]).toContain('Skipping pure rename');
      expect(infoLogs[0]).toContain(
        'docs/pure-specification.md -> docs/pure-renamed-specification.md'
      );
    });

    it('includes pure renames (R100) when createOnPureRenames is true', async () => {
      const files = await detectChangedFiles(
        { ...baseOptions, createOnPureRenames: true },
        headRange
      );

      expect(files).toEqual([
        expect.objectContaining({
          path: 'docs/edited-renamed-specification.md',
          changeType: 'renamed',
          previousPath: 'docs/edited-specification.md',
        }),
        {
          path: 'docs/pure-renamed-specification.md',
          changeType: 'renamed',
          previousPath: 'docs/pure-specification.md',
          similarity: 100,
        },
      ]);
    });
  });
});
