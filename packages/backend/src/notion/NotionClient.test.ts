import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

// Stub modules with side effects so NotionClient.ts can be imported without
// a real database connection or environment variables.
vi.mock('../config', () => ({
  config: { notionApiKey: 'test', notionDatabaseId: 'test', port: 3000 },
}));
vi.mock('../db/queries', () => ({
  getGrantedCapabilities: vi.fn(() => []),
  upsertTaskCache: vi.fn(),
  getCacheAge: vi.fn(() => Infinity),
  getTaskCache: vi.fn(() => null),
  updateTaskCacheStatus: vi.fn(),
  deleteTaskCacheRow: vi.fn(),
  getRecentTaskStatusWrite: vi.fn(() => null),
}));

import {
  parseSection,
  parseDependsOn,
  parseExpectedSize,
  blockToLine,
  truncateForError,
  NotionClient,
  NotionPageEditStaleBaseError,
  NotionPageEditUnpatchableTargetError,
  NotionPageEditPartialApplyError,
} from './NotionClient';
import type { NotionBlockPayload } from './NotionClient';
import { parseTaskId } from '../tasks/taskId';
import {
  updateTaskCacheStatus,
  getCacheAge,
  getTaskCache,
  getRecentTaskStatusWrite,
  deleteTaskCacheRow,
} from '../db/queries';

const source = fs.readFileSync(
  path.join(__dirname, 'NotionClient.ts'),
  'utf-8',
);

describe('NotionClient.fetchReadyTasks() — Notion query filter', () => {
  it('includes Deferred tasks in the board fetch (no does_not_equal filter for Deferred)', () => {
    // Deferred tasks must be returned so DependencyResolver can surface them as blockers.
    expect(source).not.toMatch(
      /does_not_equal.*Deferred|Deferred.*does_not_equal/,
    );
  });

  it('does not restrict to a hard-coded allowlist of statuses (no or-filter with equals)', () => {
    // There must be no allowlist — all statuses including Deferred must be fetched.
    expect(source).not.toMatch(/select:\s*\{\s*equals:\s*['"]🗂️ Ready['"]/);
    expect(source).not.toMatch(/select:\s*\{\s*equals:\s*['"]✅ Done['"]/);
  });
});

// ─── parseSection unit tests ──────────────────────────────────────────────────

const SAMPLE_MD = `
## Summary

This is the summary.

## Context

Some context here.

## Acceptance Criteria

- Do the thing

### 🤖 Automated tests

- test A
- test B

### 👁️ Manual verification

- check X

## Files / paths affected

- src/foo.ts

## Implementation Notes

Details here.
`.trim();

describe('truncateForError()', () => {
  it('returns the JSON-quoted text unchanged when under the length bound', () => {
    expect(truncateForError('short text')).toBe('"short text"');
  });

  it('bounds output length for a very long section text', () => {
    const long = 'x'.repeat(10_000);
    const result = truncateForError(long);
    expect(result.length).toBeLessThan(2100);
  });

  it('does not leave a dangling escape backslash when truncating through an escape sequence', () => {
    // Force the cut point to fall inside a "\n" escape sequence by
    // repeating a short escaping string past the bound.
    const long = 'a\n'.repeat(2000);
    const result = truncateForError(long);
    // A dangling unescaped backslash right before the closing quote/ellipsis
    // would break JSON.parse and any log line splicing.
    expect(result).not.toMatch(/[^\\](\\)"\.\.\."$/);
    expect(() => JSON.parse(result.replace(/\.\.\."$/, '"'))).not.toThrow();
  });
});

describe('blockToLine()', () => {
  it('renders a heading_4 block with a #### prefix', () => {
    const line = blockToLine({
      type: 'heading_4',
      heading_4: { rich_text: [{ plain_text: 'Add env var [notion:src-a]' }] },
    });
    expect(line).toBe('#### Add env var [notion:src-a]');
  });

  it('renders a to_do block with a - prefix, regardless of checked state', () => {
    const unchecked = blockToLine({
      type: 'to_do',
      to_do: {
        rich_text: [{ plain_text: 'Verify the thing' }],
        checked: false,
      },
    });
    const checked = blockToLine({
      type: 'to_do',
      to_do: {
        rich_text: [{ plain_text: 'Confirm the thing' }],
        checked: true,
      },
    });
    expect(unchecked).toBe('- Verify the thing');
    expect(checked).toBe('- Confirm the thing');
  });
});

describe('parseSection()', () => {
  it('captures acceptance criteria including sub-headings', () => {
    const result = parseSection(SAMPLE_MD, 'acceptance criteria');
    expect(result).toContain('🤖 Automated tests');
    expect(result).toContain('👁️ Manual verification');
    expect(result).toContain('test A');
    expect(result).toContain('check X');
  });

  it('stops before the next top-level section (Files)', () => {
    const result = parseSection(SAMPLE_MD, 'acceptance criteria');
    expect(result).not.toContain('src/foo.ts');
    expect(result).not.toContain('paths affected');
  });

  it('returns only summary content (no regression)', () => {
    const result = parseSection(SAMPLE_MD, 'summary');
    expect(result).toBe('This is the summary.');
    expect(result).not.toContain('context');
    expect(result).not.toContain('acceptance');
  });

  it('returns only context content (no regression)', () => {
    const result = parseSection(SAMPLE_MD, 'context');
    expect(result).toBe('Some context here.');
    expect(result).not.toContain('acceptance');
  });

  it('returns only files content (no regression)', () => {
    const result = parseSection(SAMPLE_MD, 'files');
    expect(result).toContain('src/foo.ts');
    expect(result).not.toContain('Implementation Notes');
  });

  it('stops Files at a following "## Notion pages affected" section, an unrecognised heading (task 3b522f91 repro)', () => {
    const md = [
      '## Files Changed',
      '',
      '- packages/backend/src/foo.ts (update)',
      '',
      '## Notion pages affected',
      '',
      '- 🏗️ Technical Architecture (already updated by the design task this implements)',
    ].join('\n');
    const result = parseSection(md, 'files');
    expect(result).toContain('packages/backend/src/foo.ts');
    expect(result).not.toContain('Notion pages affected');
    expect(result).not.toContain('Technical Architecture');
  });

  it('stops Files at a following "## Operational seed" section (the renderer-emitted heading)', () => {
    const md = [
      '## Files Changed',
      '',
      '- packages/backend/src/foo.ts (update)',
      '',
      '## Operational seed',
      '',
      '- some seed content',
    ].join('\n');
    const result = parseSection(md, 'files');
    expect(result).toContain('packages/backend/src/foo.ts');
    expect(result).not.toContain('Operational seed');
    expect(result).not.toContain('some seed content');
  });

  it('stops at a same-level heading with an invented, unrecognised name', () => {
    const md = [
      '## Summary',
      '',
      'This is the summary.',
      '',
      '## Some Invented Section Nobody Named',
      '',
      'unexpected content',
    ].join('\n');
    const result = parseSection(md, 'summary');
    expect(result).toBe('This is the summary.');
    expect(result).not.toContain('unexpected content');
  });

  it('matches a non-canonical heading via keyword ("## Files Changed" for keyword "files")', () => {
    const md = [
      '## Files Changed',
      '',
      '- packages/backend/src/foo.ts (update)',
    ].join('\n');
    const result = parseSection(md, 'files');
    expect(result).toBe('- packages/backend/src/foo.ts (update)');
  });

  it('prefers the canonical Files/paths section over a Context subheading that merely mentions "files" (2026-09-26 repro)', () => {
    const md = [
      '## Context',
      '',
      'Some background.',
      '',
      '### The fallback both files claim does not exist',
      '',
      'A subheading whose text happens to contain the word "files".',
      '',
      '## Files / paths affected',
      '',
      '- packages/backend/src/foo.ts (update)',
      '- packages/backend/src/bar.ts (update)',
    ].join('\n');
    const result = parseSection(md, 'files');
    expect(result).toContain('packages/backend/src/foo.ts');
    expect(result).toContain('packages/backend/src/bar.ts');
    expect(result).not.toContain('subheading whose text');
  });

  it('falls back to a substring match when no heading prefix-matches the keyword', () => {
    const md = [
      '## Executive Summary',
      '',
      'This is the summary content.',
      '',
      '## Context',
      '',
      'Some context here.',
    ].join('\n');
    const result = parseSection(md, 'summary');
    expect(result).toBe('This is the summary content.');
  });
});

// ─── parseDependsOn unit tests ───────────────────────────────────────────────

describe('parseDependsOn()', () => {
  it('splits a pipe-delimited list (canonical)', () => {
    expect(parseDependsOn('abc123|def456')).toEqual(['abc123', 'def456']);
  });

  it('splits a comma-delimited list (accepted leniently)', () => {
    expect(parseDependsOn('abc123,def456')).toEqual(['abc123', 'def456']);
  });

  it('splits a mixed pipe/comma list', () => {
    expect(parseDependsOn('abc123|def456,ghi789')).toEqual([
      'abc123',
      'def456',
      'ghi789',
    ]);
  });

  it('trims whitespace around delimiters', () => {
    expect(parseDependsOn(' abc123 | def456 , ghi789 ')).toEqual([
      'abc123',
      'def456',
      'ghi789',
    ]);
  });

  it('resolves a single ID with no delimiter to one entry', () => {
    expect(parseDependsOn('abc123')).toEqual(['abc123']);
  });

  it('returns an empty array for an empty string', () => {
    expect(parseDependsOn('')).toEqual([]);
  });

  it('drops empty segments produced by stray delimiters', () => {
    expect(parseDependsOn('abc123,,def456|')).toEqual(['abc123', 'def456']);
  });
});

// ─── parseExpectedSize unit tests ────────────────────────────────────────────

describe('parseExpectedSize()', () => {
  it('returns undefined when the section is absent', () => {
    expect(parseExpectedSize(SAMPLE_MD)).toBeUndefined();
  });

  it('returns the numeric value from a top-level Expected size section', () => {
    const md = `## Expected size\n1500\n\n## Summary\nbody`;
    expect(parseExpectedSize(md)).toBe(1500);
  });

  it('does not bleed into adjacent sections when Summary follows', () => {
    const md = `## Expected size\n1500\n\n## Summary\nThis is the summary.`;
    expect(parseSection(md, 'summary')).toBe('This is the summary.');
    expect(parseSection(md, 'expected size')).toBe('1500');
  });

  it('ignores zero/negative values (treated as unset)', () => {
    expect(parseExpectedSize(`## Expected size\n0\n`)).toBeUndefined();
    expect(parseExpectedSize(`## Expected size\n-100\n`)).toBeUndefined();
  });

  it('returns undefined when the section is empty or non-numeric', () => {
    expect(
      parseExpectedSize(`## Expected size\n\n## Summary\nx`),
    ).toBeUndefined();
    expect(parseExpectedSize(`## Expected size\nlarge\n`)).toBeUndefined();
  });
});

// ─── NotionClient prefix-stripping tests ─────────────────────────────────────

describe('NotionClient — prefix stripping in public methods', () => {
  let client: NotionClient;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.mocked(updateTaskCacheStatus).mockReset();
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    client = new NotionClient();
  });

  it('updateStatus calls Notion API at /pages/abc (not /pages/notion:abc)', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      json: async () => ({}),
    });

    await client.updateStatus('notion:abc', '✅ Done');

    const [url] = fetchSpy.mock.calls[0] as [string, unknown];
    expect(url).toContain('/pages/abc');
    expect(url).not.toContain('notion:abc');
  });

  it('updateStatus updates task_cache keyed notion:abc (not abc)', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      json: async () => ({}),
    });

    await client.updateStatus('notion:abc', '✅ Done');

    expect(vi.mocked(updateTaskCacheStatus)).toHaveBeenCalledWith(
      'notion:abc',
      '✅ Done',
    );
    expect(vi.mocked(updateTaskCacheStatus)).not.toHaveBeenCalledWith(
      'abc',
      expect.anything(),
    );
  });

  it('fetchTaskPage calls Notion API at /pages/abc (not /pages/notion:abc)', async () => {
    const mockPage = {
      id: 'abc',
      url: 'https://notion.so/abc',
      properties: {
        'Task Name': { type: 'title', title: [{ text: { content: 'Test' } }] },
        Status: { type: 'select', select: null },
        Type: { type: 'select', select: null },
        'Depends On': { type: 'rich_text', rich_text: [] },
        Notes: { type: 'rich_text', rich_text: [] },
      },
    };
    fetchSpy
      .mockResolvedValueOnce({ ok: true, json: async () => mockPage })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ results: [], has_more: false, next_cursor: null }),
      });

    await client.fetchTaskPage('notion:abc');

    const firstUrl = fetchSpy.mock.calls[0][0] as string;
    expect(firstUrl).toContain('/pages/abc');
    expect(firstUrl).not.toContain('notion:abc');
  });

  it('createTask always sets Status to 🔲 Backlog regardless of input fields', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'new-id',
        url: 'https://notion.so/new-id',
        properties: {
          'Task Name': { type: 'title', title: [{ text: { content: 'X' } }] },
          Status: { type: 'select', select: { name: '🔲 Backlog' } },
          Type: { type: 'select', select: null },
          'Depends On': { type: 'rich_text', rich_text: [] },
          Notes: { type: 'rich_text', rich_text: [] },
        },
      }),
    });

    await client.createTask('db-1', {
      title: 'New task',
      // Even a caller who somehow slips a status-like field through must not
      // influence the persisted status — createTask's fields type has no
      // status field at all, so this is enforced entirely by omission.
    });

    const [, options] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(options.body as string);
    expect(body.properties.Status).toEqual({ select: { name: '🔲 Backlog' } });
    expect(body.parent).toEqual({ database_id: 'db-1' });
  });

  it('createTask encodes dependsOn as a pipe-delimited Depends On rich_text', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'new-id',
        url: 'https://notion.so/new-id',
        properties: {
          'Task Name': { type: 'title', title: [{ text: { content: 'X' } }] },
          Status: { type: 'select', select: { name: '🔲 Backlog' } },
          Type: { type: 'select', select: null },
          'Depends On': { type: 'rich_text', rich_text: [] },
          Notes: { type: 'rich_text', rich_text: [] },
        },
      }),
    });

    await client.createTask('db-1', {
      title: 'New task',
      dependsOn: ['notion:dep1', 'notion:dep2'],
    });

    const [, options] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(options.body as string);
    expect(body.properties['Depends On']).toEqual({
      rich_text: [{ text: { content: 'dep1|dep2' } }],
    });
  });

  it('createTask writes the priority field through as a Notion Priority select', async () => {
    fetchSpy.mockResolvedValue({
      ok: true,
      json: async () => ({
        id: 'new-id',
        url: 'https://notion.so/new-id',
        properties: {
          'Task Name': { type: 'title', title: [{ text: { content: 'X' } }] },
          Status: { type: 'select', select: { name: '🔲 Backlog' } },
          Type: { type: 'select', select: null },
          'Depends On': { type: 'rich_text', rich_text: [] },
          Notes: { type: 'rich_text', rich_text: [] },
        },
      }),
    });

    await client.createTask('db-1', {
      title: 'New task',
      priority: '🔴 High',
    });

    const [, options] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(options.body as string);
    expect(body.properties.Priority).toEqual({ select: { name: '🔴 High' } });
  });

  it('setDependsOn writes a pipe-delimited Depends On rich_text at /pages/abc', async () => {
    fetchSpy.mockResolvedValue({ ok: true, json: async () => ({}) });

    await client.setDependsOn('notion:abc', ['notion:dep1', 'notion:dep2']);

    const [url, options] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/pages/abc');
    expect(url).not.toContain('notion:abc');
    const body = JSON.parse(options.body as string);
    expect(body.properties['Depends On']).toEqual({
      rich_text: [{ text: { content: 'dep1|dep2' } }],
    });
  });

  it('setDependsOn round-trips through parseDependsOn', async () => {
    fetchSpy.mockResolvedValue({ ok: true, json: async () => ({}) });

    await client.setDependsOn('notion:abc', ['notion:dep1', 'notion:dep2']);

    const [, options] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(options.body as string);
    const written = body.properties['Depends On'].rich_text[0].text.content;
    expect(parseDependsOn(written)).toEqual(['dep1', 'dep2']);
  });

  it('archive PATCHes { archived: true } at /pages/abc (not /pages/notion:abc)', async () => {
    fetchSpy.mockResolvedValue({ ok: true, json: async () => ({}) });

    await client.archive('notion:abc');

    const [url, options] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/pages/abc');
    expect(url).not.toContain('notion:abc');
    expect(options.method).toBe('PATCH');
    const body = JSON.parse(options.body as string);
    expect(body).toEqual({ archived: true });
  });
});

// ─── NotionClient.patchBodySection() — heading-bounded block engine ────────

describe('NotionClient.fetchTaskPage() — nested blocks', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  const mockPage = {
    id: 'abc',
    url: 'https://notion.so/abc',
    properties: {
      'Task Name': { type: 'title', title: [{ text: { content: 'Test' } }] },
      Status: { type: 'select', select: null },
      Type: { type: 'select', select: null },
      'Depends On': { type: 'rich_text', rich_text: [] },
      Notes: { type: 'rich_text', rich_text: [] },
    },
  };
  const blk = (
    id: string,
    type: string,
    text: string,
    hasChildren = false,
  ) => ({
    id,
    type,
    has_children: hasChildren,
    [type]: { rich_text: [{ plain_text: text }] },
  });
  const page = (
    results: unknown[],
    next: string | null = null,
  ): { ok: true; json: () => Promise<unknown> } => ({
    ok: true,
    json: async () => ({
      results,
      has_more: next !== null,
      next_cursor: next,
    }),
  });

  // Routes by URL: children of `parent` come from `tree[parent]` (array of pages).
  function route(tree: Record<string, unknown[][]>): void {
    const served: Record<string, number> = {};
    fetchSpy.mockImplementation(async (url: string) => {
      if (/\/pages\/abc$/.test(url)) {
        return { ok: true, json: async () => mockPage };
      }
      const m = url.match(/\/blocks\/([^/]+)\/children/);
      const parent = m![1];
      const idx = served[parent] ?? 0;
      served[parent] = idx + 1;
      const pages = tree[parent] ?? [[]];
      const next = idx + 1 < pages.length ? `cur${idx + 1}` : null;
      return page(pages[idx], next);
    });
  }

  beforeEach(() => {
    vi.mocked(getCacheAge).mockReturnValue(Infinity);
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });

  it('renders bullet children indented two spaces under the parent', async () => {
    route({
      abc: [[blk('p', 'bulleted_list_item', 'Q1', true)]],
      p: [
        [
          blk('c1', 'bulleted_list_item', 'one'),
          blk('c2', 'bulleted_list_item', 'two'),
        ],
      ],
    });
    const result = await new NotionClient().fetchTaskPage('notion:abc');
    expect(result.rawMarkdown).toBe('- Q1\n  - one\n  - two');
  });

  it('renders children of numbered items and to-dos but not child_page children', async () => {
    route({
      abc: [
        [
          blk('n', 'numbered_list_item', 'step', true),
          blk('t', 'to_do', 'todo', true),
          { id: 'cp', type: 'child_page', has_children: true, child_page: {} },
        ],
      ],
      n: [[blk('nc', 'bulleted_list_item', 'sub-step')]],
      t: [[blk('tc', 'to_do', 'sub-todo')]],
      cp: [[blk('x', 'bulleted_list_item', 'never')]],
    });
    const result = await new NotionClient().fetchTaskPage('notion:abc');
    expect(result.rawMarkdown).toContain('1. step\n  - sub-step');
    expect(result.rawMarkdown).toContain('- todo\n  - sub-todo');
    expect(result.rawMarkdown).not.toContain('never');
    expect(
      fetchSpy.mock.calls.some(([u]) => String(u).includes('/blocks/cp/')),
    ).toBe(false);
  });

  it('paginates a child list longer than 100 blocks', async () => {
    const first = Array.from({ length: 100 }, (_, i) =>
      blk(`a${i}`, 'bulleted_list_item', `a${i}`),
    );
    const second = [blk('b0', 'bulleted_list_item', 'b0')];
    route({
      abc: [[blk('p', 'bulleted_list_item', 'parent', true)]],
      p: [first, second],
    });
    const result = await new NotionClient().fetchTaskPage('notion:abc');
    const lines = result.rawMarkdown.split('\n');
    expect(lines).toHaveLength(102);
    expect(lines[101]).toBe('  - b0');
  });

  it('stops recursing beyond 4 levels of nesting without error', async () => {
    const tree: Record<string, unknown[][]> = {
      abc: [[blk('l0', 'bulleted_list_item', 'L0', true)]],
    };
    for (let i = 0; i < 8; i++) {
      tree[`l${i}`] = [
        [blk(`l${i + 1}`, 'bulleted_list_item', `L${i + 1}`, true)],
      ];
    }
    route(tree);
    const result = await new NotionClient().fetchTaskPage('notion:abc');
    const lines = result.rawMarkdown.split('\n');
    expect(lines).toHaveLength(5);
    expect(lines[4]).toBe('        - L4');
  });

  it('produces unchanged rawMarkdown for a page with no nested blocks', async () => {
    route({
      abc: [
        [
          blk('h', 'heading_2', 'Summary'),
          blk('p', 'paragraph', 'Body text'),
          blk('b', 'bulleted_list_item', 'item'),
        ],
      ],
    });
    const result = await new NotionClient().fetchTaskPage('notion:abc');
    expect(result.rawMarkdown).toBe('## Summary\nBody text\n- item');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  const row = (id: string, cells: string[]) => ({
    id,
    type: 'table_row',
    has_children: false,
    table_row: { cells: cells.map((c) => [{ plain_text: c }]) },
  });
  const table = (id: string, header: boolean, width: number) => ({
    id,
    type: 'table',
    has_children: true,
    table: { has_column_header: header, table_width: width },
  });

  it('renders a table with a column header as header, separator, data row at its own indent', async () => {
    route({
      abc: [[blk('p', 'bulleted_list_item', 'Q', true)]],
      p: [[table('t', true, 2)]],
      t: [[row('r1', ['A', 'B']), row('r2', ['1', '2'])]],
    });
    const result = await new NotionClient().fetchTaskPage('notion:abc');
    expect(result.rawMarkdown).toBe(
      '- Q\n  | A | B |\n  | --- | --- |\n  | 1 | 2 |',
    );
  });

  it('omits the separator row when the table has no column header', async () => {
    route({
      abc: [[table('t', false, 2)]],
      t: [[row('r1', ['A', 'B']), row('r2', ['1', '2'])]],
    });
    const result = await new NotionClient().fetchTaskPage('notion:abc');
    expect(result.rawMarkdown).toBe('| A | B |\n| 1 | 2 |');
  });

  it('renders table rows beyond one page of children', async () => {
    route({
      abc: [[table('t', true, 1)]],
      t: [[row('r1', ['H']), row('r2', ['x'])], [row('r3', ['y'])]],
    });
    const result = await new NotionClient().fetchTaskPage('notion:abc');
    expect(result.rawMarkdown).toBe('| H |\n| --- |\n| x |\n| y |');
  });

  it('fetchPageMarkdown renders tables and nested children', async () => {
    route({
      abc: [
        [
          blk('h', 'heading_2', 'Modes'),
          table('t', true, 2),
          blk('b', 'bulleted_list_item', 'top', true),
        ],
      ],
      t: [[row('r1', ['A', 'B']), row('r2', ['1', '2'])]],
      b: [[blk('c', 'bulleted_list_item', 'nested')]],
    });
    const result = await new NotionClient().fetchPageMarkdown('notion:abc');
    expect(result.markdown).toBe(
      '## Modes\n| A | B |\n| --- | --- |\n| 1 | 2 |\n- top\n  - nested',
    );
  });
});

describe('blockToLine() — table_row', () => {
  it('renders cells as a pipe row and escapes literal pipes', () => {
    const cell = (s: string) => [{ plain_text: s }];
    expect(
      blockToLine({
        type: 'table_row',
        table_row: { cells: [cell('Mode'), cell('When'), cell('Posture')] },
      }),
    ).toBe('| Mode | When | Posture |');
    expect(
      blockToLine({
        type: 'table_row',
        table_row: { cells: [cell('a|b')] },
      }),
    ).toBe('| a\\|b |');
  });
});

describe('NotionClient.patchBodySection()', () => {
  let client: NotionClient;
  let fetchSpy: ReturnType<typeof vi.fn>;

  // Fixture page: Summary -> Context (two paragraphs) -> Files (one paragraph).
  function fixtureChildren() {
    return [
      {
        id: 'h-summary',
        type: 'heading_2',
        heading_2: { rich_text: [{ plain_text: 'Summary' }] },
      },
      {
        id: 'p-summary',
        type: 'paragraph',
        paragraph: { rich_text: [{ plain_text: 'Summary text' }] },
      },
      {
        id: 'h-context',
        type: 'heading_2',
        heading_2: { rich_text: [{ plain_text: 'Context' }] },
      },
      {
        id: 'p-context-1',
        type: 'paragraph',
        paragraph: { rich_text: [{ plain_text: 'Context line 1' }] },
      },
      {
        id: 'p-context-2',
        type: 'paragraph',
        paragraph: { rich_text: [{ plain_text: 'Context line 2' }] },
      },
      {
        id: 'h-files',
        type: 'heading_2',
        heading_2: { rich_text: [{ plain_text: 'Files' }] },
      },
      {
        id: 'p-files',
        type: 'paragraph',
        paragraph: { rich_text: [{ plain_text: 'file a' }] },
      },
    ];
  }

  function mockChildrenFetch() {
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        results: fixtureChildren(),
        has_more: false,
        next_cursor: null,
      }),
    });
  }

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    client = new NotionClient();
  });

  it("append inserts new blocks right after the section's last block", async () => {
    mockChildrenFetch();
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ results: [{ id: 'new-1' }] }),
    });

    await client.patchBodySection('notion:abc', 'Context', {
      operation: 'append',
      content: 'A new context line',
    });

    const [url, options] = fetchSpy.mock.calls[1] as [string, RequestInit];
    expect(url).toContain('/blocks/abc/children');
    const body = JSON.parse(options.body as string);
    expect(body.after).toBe('p-context-2');
    expect(body.children[0].paragraph.rich_text[0].text.content).toBe(
      'A new context line',
    );
  });

  it('append auto-creates an absent section (heading + content) at the page end', async () => {
    mockChildrenFetch();
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ results: [{ id: 'new-heading' }, { id: 'new-1' }] }),
    });

    await client.patchBodySection('notion:abc', 'Open Questions', {
      operation: 'append',
      content: 'None.',
    });

    const [, options] = fetchSpy.mock.calls[1] as [string, RequestInit];
    const body = JSON.parse(options.body as string);
    expect(body.after).toBeUndefined();
    expect(body.children[0].type).toBe('heading_2');
    expect(body.children[0].heading_2.rich_text[0].text.content).toBe(
      'Open Questions',
    );
  });

  it('replace substitutes find/replaceWith against the section text, inserts before deleting', async () => {
    mockChildrenFetch();
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ results: [{ id: 'new-1' }, { id: 'new-2' }] }),
    });
    fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({}) }); // delete p-context-1
    fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({}) }); // delete p-context-2

    await client.patchBodySection('notion:abc', 'Context', {
      operation: 'replace',
      find: 'line 1',
      replaceWith: 'LINE ONE',
    });

    const insertCall = fetchSpy.mock.calls[1] as [string, RequestInit];
    const insertBody = JSON.parse(insertCall[1].body as string);
    expect(insertBody.after).toBe('p-context-2');
    const renderedText = insertBody.children
      .map(
        (b: { paragraph: { rich_text: { text: { content: string } }[] } }) =>
          b.paragraph.rich_text[0].text.content,
      )
      .join('\n');
    expect(renderedText).toContain('LINE ONE');
    expect(renderedText).not.toContain('line 1');

    const deleteCalls = fetchSpy.mock.calls.slice(2);
    expect(deleteCalls).toHaveLength(2);
    expect(deleteCalls[0][0]).toContain('/blocks/p-context-1');
    expect(deleteCalls[1][0]).toContain('/blocks/p-context-2');
  });

  it('replace fails explicitly when the section does not exist', async () => {
    mockChildrenFetch();

    await expect(
      client.patchBodySection('notion:abc', 'Nonexistent', {
        operation: 'replace',
        find: 'x',
        replaceWith: 'y',
      }),
    ).rejects.toThrow(/section "Nonexistent" not found/);
  });

  it('replace fails explicitly when the find text is not present in the section', async () => {
    mockChildrenFetch();

    await expect(
      client.patchBodySection('notion:abc', 'Context', {
        operation: 'replace',
        find: 'no such text',
        replaceWith: 'y',
      }),
    ).rejects.toThrow(/text to replace not found/);
  });

  it('replace-not-found error includes the rendered section text so the caller can retry against ground truth', async () => {
    mockChildrenFetch();

    await expect(
      client.patchBodySection('notion:abc', 'Context', {
        operation: 'replace',
        find: 'no such text',
        replaceWith: 'y',
      }),
    ).rejects.toThrow(/Context line 1.*Context line 2/s);
  });

  it('replace succeeds for a multi-line find spanning two bulleted list items', async () => {
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        results: [
          {
            id: 'h-files',
            type: 'heading_2',
            heading_2: { rich_text: [{ plain_text: 'Files' }] },
          },
          {
            id: 'li-1',
            type: 'bulleted_list_item',
            bulleted_list_item: { rich_text: [{ plain_text: 'src/a.ts' }] },
          },
          {
            id: 'li-2',
            type: 'bulleted_list_item',
            bulleted_list_item: { rich_text: [{ plain_text: 'src/b.ts' }] },
          },
        ],
        has_more: false,
        next_cursor: null,
      }),
    });
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ results: [{ id: 'new-1' }, { id: 'new-2' }] }),
    });
    fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({}) }); // delete li-1
    fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({}) }); // delete li-2

    await client.patchBodySection('notion:abc', 'Files', {
      operation: 'replace',
      find: '- src/a.ts\n- src/b.ts',
      replaceWith: '- src/a.ts\n- src/c.ts',
    });

    const insertCall = fetchSpy.mock.calls[1] as [string, RequestInit];
    const insertBody = JSON.parse(insertCall[1].body as string);
    const renderedText = insertBody.children
      .map(
        (b: {
          bulleted_list_item: { rich_text: { text: { content: string } }[] };
        }) => b.bulleted_list_item.rich_text[0].text.content,
      )
      .join('\n');
    expect(renderedText).toContain('src/c.ts');
    expect(renderedText).not.toContain('src/b.ts');
  });

  it('remove deletes every block in the section plus the heading', async () => {
    mockChildrenFetch();
    fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({}) }); // delete p-files
    fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({}) }); // delete h-files

    await client.patchBodySection('notion:abc', 'Files', {
      operation: 'remove',
    });

    expect(fetchSpy.mock.calls[1][0]).toContain('/blocks/p-files');
    expect(fetchSpy.mock.calls[2][0]).toContain('/blocks/h-files');
  });

  it('remove on an already-absent section is a no-op', async () => {
    mockChildrenFetch();

    await client.patchBodySection('notion:abc', 'Nonexistent', {
      operation: 'remove',
    });

    // Only the initial children fetch — no delete calls issued.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('NotionClient.updateBody()', () => {
  let client: NotionClient;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    client = new NotionClient();
  });

  function okJson(body: unknown) {
    return { ok: true, json: async () => body };
  }

  function errJson(status: number, body: unknown) {
    return { ok: false, status, text: async () => JSON.stringify(body) };
  }

  const archivedError = {
    object: 'error',
    status: 400,
    code: 'validation_error',
    message:
      "Can't edit block that is archived. You must unarchive the block before editing.",
  };

  it('issues every children-listing request before any delete request', async () => {
    fetchSpy.mockResolvedValueOnce(
      okJson({
        results: [{ id: 'b1' }],
        has_more: true,
        next_cursor: 'cursor-2',
      }),
    );
    fetchSpy.mockResolvedValueOnce(
      okJson({ results: [{ id: 'b2' }], has_more: false, next_cursor: null }),
    );
    fetchSpy.mockResolvedValueOnce(okJson({})); // delete b1
    fetchSpy.mockResolvedValueOnce(okJson({})); // delete b2
    fetchSpy.mockResolvedValueOnce(okJson({ results: [] })); // append

    await client.updateBody('notion:abc', []);

    const calls = fetchSpy.mock.calls.map(
      (c) => [c[0] as string, (c[1] as RequestInit).method] as const,
    );
    expect(calls[0][0]).toContain('/blocks/abc/children');
    expect(calls[0][1]).toBe('GET');
    expect(calls[1][0]).toContain('/blocks/abc/children');
    expect(calls[1][1]).toBe('GET');
    expect(calls[2][1]).toBe('DELETE');
    expect(calls[3][1]).toBe('DELETE');
  });

  it('deletes every block across multiple pages exactly once, with no id deleted twice', async () => {
    fetchSpy.mockResolvedValueOnce(
      okJson({
        results: [{ id: 'b1' }, { id: 'b2' }],
        has_more: true,
        next_cursor: 'cursor-2',
      }),
    );
    fetchSpy.mockResolvedValueOnce(
      okJson({
        results: [{ id: 'b3' }],
        has_more: false,
        next_cursor: null,
      }),
    );
    fetchSpy.mockResolvedValueOnce(okJson({})); // delete b1
    fetchSpy.mockResolvedValueOnce(okJson({})); // delete b2
    fetchSpy.mockResolvedValueOnce(okJson({})); // delete b3
    fetchSpy.mockResolvedValueOnce(okJson({ results: [] })); // append

    await client.updateBody('notion:abc', []);

    const deleteUrls = fetchSpy.mock.calls
      .filter((c) => (c[1] as RequestInit).method === 'DELETE')
      .map((c) => c[0] as string);
    expect(deleteUrls).toEqual([
      expect.stringContaining('/blocks/b1'),
      expect.stringContaining('/blocks/b2'),
      expect.stringContaining('/blocks/b3'),
    ]);
    expect(new Set(deleteUrls).size).toBe(3);
  });

  it('swallows a DELETE that returns the archived-block validation error and continues', async () => {
    fetchSpy.mockResolvedValueOnce(
      okJson({
        results: [{ id: 'b1' }, { id: 'b2' }],
        has_more: false,
        next_cursor: null,
      }),
    );
    fetchSpy.mockResolvedValueOnce(errJson(400, archivedError)); // delete b1 -> already archived
    fetchSpy.mockResolvedValueOnce(okJson({})); // delete b2
    fetchSpy.mockResolvedValueOnce(okJson({ results: [] })); // append

    await expect(client.updateBody('notion:abc', [])).resolves.toBeUndefined();

    const deleteUrls = fetchSpy.mock.calls
      .filter((c) => (c[1] as RequestInit).method === 'DELETE')
      .map((c) => c[0] as string);
    expect(deleteUrls).toHaveLength(2);
  });

  it('treats a DELETE returning 404 as already-gone', async () => {
    fetchSpy.mockResolvedValueOnce(
      okJson({ results: [{ id: 'b1' }], has_more: false, next_cursor: null }),
    );
    fetchSpy.mockResolvedValueOnce(errJson(404, { message: 'not found' }));
    fetchSpy.mockResolvedValueOnce(okJson({ results: [] })); // append

    await expect(client.updateBody('notion:abc', [])).resolves.toBeUndefined();
  });

  it('rethrows a DELETE error that is not archived-already or 404 (e.g. 500)', async () => {
    fetchSpy.mockResolvedValueOnce(
      okJson({ results: [{ id: 'b1' }], has_more: false, next_cursor: null }),
    );
    fetchSpy.mockResolvedValueOnce(errJson(500, { message: 'server error' }));

    await expect(client.updateBody('notion:abc', [])).rejects.toThrow();
  });

  it('calling updateBody twice in a row succeeds both times (second call is a no-op delete pass)', async () => {
    fetchSpy.mockResolvedValueOnce(
      okJson({ results: [{ id: 'b1' }], has_more: false, next_cursor: null }),
    );
    fetchSpy.mockResolvedValueOnce(okJson({})); // delete b1
    fetchSpy.mockResolvedValueOnce(okJson({ results: [] })); // append

    await client.updateBody('notion:abc', []);

    // Second call: the page is already empty of the old blocks.
    fetchSpy.mockResolvedValueOnce(
      okJson({ results: [], has_more: false, next_cursor: null }),
    );
    fetchSpy.mockResolvedValueOnce(okJson({ results: [] })); // append

    await expect(client.updateBody('notion:abc', [])).resolves.toBeUndefined();
  });

  it('chunks the append phase at 100 blocks per request and invalidates the task page cache', async () => {
    fetchSpy.mockResolvedValueOnce(
      okJson({ results: [], has_more: false, next_cursor: null }),
    );
    const blocks = Array.from({ length: 150 }, (_, i) => ({
      type: 'paragraph',
      paragraph: { rich_text: [{ text: { content: `line ${i}` } }] },
    })) as unknown as NotionBlockPayload[];
    fetchSpy.mockResolvedValueOnce(okJson({ results: [] })); // append chunk 1
    fetchSpy.mockResolvedValueOnce(okJson({ results: [] })); // append chunk 2

    await client.updateBody('notion:abc', blocks);

    const appendCalls = fetchSpy.mock.calls.filter((c) =>
      (c[0] as string).includes('/children'),
    );
    // 1 listing call + 2 append chunk calls.
    expect(appendCalls).toHaveLength(3);
    const chunk1 = JSON.parse(
      (appendCalls[1][1] as RequestInit).body as string,
    );
    const chunk2 = JSON.parse(
      (appendCalls[2][1] as RequestInit).body as string,
    );
    expect(chunk1.children).toHaveLength(100);
    expect(chunk2.children).toHaveLength(50);

    expect(deleteTaskCacheRow).toHaveBeenCalledWith(
      expect.stringContaining('abc'),
    );
  });
});

describe('NotionClient.applyPageEdit()', () => {
  let client: NotionClient;
  let fetchSpy: ReturnType<typeof vi.fn>;

  function fixtureChildren() {
    return [
      {
        id: 'h-summary',
        type: 'heading_2',
        heading_2: { rich_text: [{ plain_text: 'Summary' }] },
      },
      {
        id: 'p-summary',
        type: 'paragraph',
        paragraph: { rich_text: [{ plain_text: 'Old summary text' }] },
      },
    ];
  }

  /** A page with a table (no rich_text) and a has_children bullet, alongside a plain paragraph. */
  function fixtureChildrenWithTableAndNestedBullet() {
    return [
      {
        id: 'table-1',
        type: 'table',
        has_children: true,
        table: {
          table_width: 2,
          has_column_header: true,
          has_row_header: false,
        },
      },
      {
        id: 'bullet-nested',
        type: 'bulleted_list_item',
        has_children: true,
        bulleted_list_item: { rich_text: [{ plain_text: 'Parent bullet' }] },
      },
      {
        id: 'p-unrelated',
        type: 'paragraph',
        has_children: false,
        paragraph: { rich_text: [{ plain_text: 'Old summary text' }] },
      },
    ];
  }

  function mockChildrenFetch(children: unknown[] = fixtureChildren()) {
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        results: children,
        has_more: false,
        next_cursor: null,
      }),
    });
  }

  beforeEach(() => {
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    client = new NotionClient();
  });

  it('patches only the single matched block (PATCH /v1/blocks/{id}) — no insert, no delete', async () => {
    mockChildrenFetch();
    fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({}) }); // PATCH p-summary

    await client.applyPageEdit('notion:abc', [
      { old_str: 'Old summary text', new_str: 'New summary text' },
    ]);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const patchCall = fetchSpy.mock.calls[1] as [string, RequestInit];
    expect(patchCall[0]).toContain('/blocks/p-summary');
    expect(patchCall[1].method).toBe('PATCH');
    const patchBody = JSON.parse(patchCall[1].body as string);
    expect(patchBody.paragraph.rich_text[0].text.content).toBe(
      'New summary text',
    );

    // Nothing else was touched: no insert onto /children, no DELETE at all.
    expect(
      fetchSpy.mock.calls.some(
        (c) => (c[1] as RequestInit).method === 'DELETE',
      ),
    ).toBe(false);
    expect(
      fetchSpy.mock.calls.some((c) => (c[0] as string).endsWith('/children')),
    ).toBe(false);
  });

  it('rejects with NotionPageEditStaleBaseError when old_str no longer matches, without writing anything', async () => {
    mockChildrenFetch();

    await expect(
      client.applyPageEdit('notion:abc', [
        { old_str: 'text that no longer exists', new_str: 'replacement' },
      ]),
    ).rejects.toBeInstanceOf(NotionPageEditStaleBaseError);

    // Only the initial children fetch — no insert/delete/patch calls issued.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('accepts a bare Notion page uuid (no notion: prefix) and applies unchanged (task 3b522f91 repro)', async () => {
    mockChildrenFetch();
    fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({}) }); // PATCH p-summary

    await expect(
      client.applyPageEdit('3a322f91-52f3-8165-9613-f265dfe4d874', [
        { old_str: 'Old summary text', new_str: 'New summary text' },
      ]),
    ).resolves.toBeUndefined();

    // Bare uuid is normalized to the same /blocks/<id>/children path a
    // notion:-prefixed id would hit — assert the children-fetch call used it.
    const childrenCall = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(childrenCall[0]).toContain(
      '/blocks/3a322f91-52f3-8165-9613-f265dfe4d874/children',
    );
  });

  it('leaves parseTaskId itself unmodified — a bare uuid still throws (applyPageEdit normalizes before parseTaskId ever sees it)', () => {
    expect(() => parseTaskId('3a322f91-52f3-8165-9613-f265dfe4d874')).toThrow(
      /Invalid task ID \(no colon\)/,
    );
  });

  it('a page with a table and a has_children bullet: a content_update matching an unrelated paragraph issues exactly one block-update call and zero block-delete calls', async () => {
    mockChildrenFetch(fixtureChildrenWithTableAndNestedBullet());
    fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({}) }); // PATCH p-unrelated

    await client.applyPageEdit('notion:abc', [
      { old_str: 'Old summary text', new_str: 'New summary text' },
    ]);

    const patchCalls = fetchSpy.mock.calls.filter(
      (c) => (c[1] as RequestInit).method === 'PATCH',
    );
    const deleteCalls = fetchSpy.mock.calls.filter(
      (c) => (c[1] as RequestInit).method === 'DELETE',
    );
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0][0]).toContain('/blocks/p-unrelated');
    expect(deleteCalls).toHaveLength(0);
  });

  it('rejects with NotionPageEditUnpatchableTargetError when old_str spans two blocks, without writing anything', async () => {
    mockChildrenFetch();

    await expect(
      client.applyPageEdit('notion:abc', [
        // Crosses the '\n' joiner between the heading_2 line and the paragraph line.
        { old_str: 'Summary\nOld summary', new_str: 'replacement' },
      ]),
    ).rejects.toBeInstanceOf(NotionPageEditUnpatchableTargetError);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects with NotionPageEditUnpatchableTargetError when old_str matches a block with children, without writing anything', async () => {
    mockChildrenFetch(fixtureChildrenWithTableAndNestedBullet());

    await expect(
      client.applyPageEdit('notion:abc', [
        { old_str: 'Parent bullet', new_str: 'replacement' },
      ]),
    ).rejects.toBeInstanceOf(NotionPageEditUnpatchableTargetError);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('paragraph with icon: null patches rich_text and color but never icon', async () => {
    mockChildrenFetch([
      {
        id: 'p-1',
        type: 'paragraph',
        paragraph: {
          rich_text: [{ plain_text: 'Last reviewed: old' }],
          icon: null,
          color: 'default',
        },
      },
    ]);
    fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({}) });

    await client.applyPageEdit('notion:abc', [
      { old_str: 'old', new_str: 'new' },
    ]);

    const body = JSON.parse(
      (fetchSpy.mock.calls[1] as [string, RequestInit])[1].body as string,
    );
    expect(body.paragraph.rich_text[0].text.content).toBe('Last reviewed: new');
    expect(body.paragraph.color).toBe('default');
    expect('icon' in body.paragraph).toBe(false);
  });

  it('bulleted_list_item and code blocks still patch, preserving code language', async () => {
    mockChildrenFetch([
      {
        id: 'b-1',
        type: 'bulleted_list_item',
        bulleted_list_item: {
          rich_text: [{ plain_text: 'bullet old' }],
          color: 'default',
        },
      },
      {
        id: 'c-1',
        type: 'code',
        code: {
          rich_text: [{ plain_text: 'const a = 1;' }],
          language: 'typescript',
        },
      },
    ]);
    fetchSpy.mockResolvedValue({ ok: true, json: async () => ({}) });

    await client.applyPageEdit('notion:abc', [
      { old_str: 'bullet old', new_str: 'bullet new' },
      { old_str: 'const a = 1;', new_str: 'const a = 2;' },
    ]);

    const bodies = fetchSpy.mock.calls
      .slice(1)
      .map((c) => JSON.parse((c[1] as RequestInit).body as string));
    expect(bodies[0].bulleted_list_item.rich_text[0].text.content).toBe(
      'bullet new',
    );
    expect(bodies[1].code.language).toBe('typescript');
    expect(bodies[1].code.rich_text[0].text.content).toContain('const a = 2;');
  });

  it('throws NotionPageEditPartialApplyError when the second of three PATCHes fails and skips the third', async () => {
    mockChildrenFetch([
      {
        id: 'b-1',
        type: 'paragraph',
        paragraph: { rich_text: [{ plain_text: 'one' }] },
      },
      {
        id: 'b-2',
        type: 'paragraph',
        paragraph: { rich_text: [{ plain_text: 'two' }] },
      },
      {
        id: 'b-3',
        type: 'paragraph',
        paragraph: { rich_text: [{ plain_text: 'three' }] },
      },
    ]);
    fetchSpy.mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    fetchSpy.mockResolvedValueOnce({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      headers: new Headers(),
      text: async () => 'validation_error boom',
    });

    const err = await client
      .applyPageEdit('notion:abc', [
        { old_str: 'one', new_str: '1' },
        { old_str: 'two', new_str: '2' },
        { old_str: 'three', new_str: '3' },
      ])
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(NotionPageEditPartialApplyError);
    const partial = err as NotionPageEditPartialApplyError;
    expect(partial.writtenBlockIds).toEqual(['b-1']);
    expect(partial.failedBlockId).toBe('b-2');
    expect(partial.notionMessage).toContain('validation_error boom');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});

// ─── NotionClient.readBoardCache — prefix-stripping on cache-hit ──────────────

describe('NotionClient.fetchReadyTasks — readBoardCache strips notion: prefix', () => {
  const BOARD_ID_STRIP = 'strip-test-board-id';
  const RAW_TASK_ID = 'aaaa1111-bbbb-2222-cccc-ddddeeeeeeee';
  const PREFIXED_TASK_ID = `notion:${RAW_TASK_ID}`;

  let client: NotionClient;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.mocked(getCacheAge).mockReset();
    vi.mocked(getTaskCache).mockReset();
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    client = new NotionClient();
  });

  it('returns raw IDs when board cache contains notion:-prefixed IDs', async () => {
    vi.mocked(getCacheAge).mockReturnValue(0);
    vi.mocked(getTaskCache).mockReturnValue({
      task_id: `board:${BOARD_ID_STRIP}`,
      fetched_at: Date.now(),
      raw_json: JSON.stringify([
        {
          id: PREFIXED_TASK_ID,
          title: 'Task A',
          status: '🗂️ Ready',
          type: '💻 Code',
          dependsOn: [],
          notionUrl: 'https://notion.so/x',
          priority: '',
        },
      ]),
    });

    const tasks = await client.fetchReadyTasks(BOARD_ID_STRIP);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].task.id).toBe(RAW_TASK_ID);
    expect(tasks[0].task.id).not.toContain('notion:');
  });

  it('leaves raw IDs unchanged when board cache has no prefix', async () => {
    vi.mocked(getCacheAge).mockReturnValue(0);
    vi.mocked(getTaskCache).mockReturnValue({
      task_id: `board:${BOARD_ID_STRIP}`,
      fetched_at: Date.now(),
      raw_json: JSON.stringify([
        {
          id: RAW_TASK_ID,
          title: 'Task A',
          status: '🗂️ Ready',
          type: '💻 Code',
          dependsOn: [],
          notionUrl: 'https://notion.so/x',
          priority: '',
        },
      ]),
    });

    const tasks = await client.fetchReadyTasks(BOARD_ID_STRIP);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(tasks[0].task.id).toBe(RAW_TASK_ID);
  });

  it('strips notion: prefix from dependsOn entries when board cache has prefixed-everywhere shape', async () => {
    const DEP_RAW = 'bbbb2222-cccc-3333-dddd-eeeeffffffff';
    const DEP_PREFIXED = `notion:${DEP_RAW}`;
    vi.mocked(getCacheAge).mockReturnValue(0);
    vi.mocked(getTaskCache).mockReturnValue({
      task_id: `board:${BOARD_ID_STRIP}`,
      fetched_at: Date.now(),
      raw_json: JSON.stringify([
        {
          id: PREFIXED_TASK_ID,
          title: 'Task A',
          status: '🗂️ Ready',
          type: '💻 Code',
          dependsOn: [DEP_PREFIXED],
          notionUrl: 'https://notion.so/x',
          priority: '',
        },
        {
          id: DEP_PREFIXED,
          title: 'Task B',
          status: '🗂️ Ready',
          type: '💻 Code',
          dependsOn: [],
          notionUrl: 'https://notion.so/y',
          priority: '',
        },
      ]),
    });

    const tasks = await client.fetchReadyTasks(BOARD_ID_STRIP);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(tasks[0].task.dependsOn).toEqual([DEP_RAW]);
    expect(tasks[0].task.dependsOn[0]).not.toContain('notion:');
  });

  it('leaves raw dependsOn entries unchanged when board cache has no prefix', async () => {
    const DEP_RAW = 'bbbb2222-cccc-3333-dddd-eeeeffffffff';
    vi.mocked(getCacheAge).mockReturnValue(0);
    vi.mocked(getTaskCache).mockReturnValue({
      task_id: `board:${BOARD_ID_STRIP}`,
      fetched_at: Date.now(),
      raw_json: JSON.stringify([
        {
          id: RAW_TASK_ID,
          title: 'Task A',
          status: '🗂️ Ready',
          type: '💻 Code',
          dependsOn: [DEP_RAW],
          notionUrl: 'https://notion.so/x',
          priority: '',
        },
      ]),
    });

    const tasks = await client.fetchReadyTasks(BOARD_ID_STRIP);

    expect(tasks[0].task.dependsOn).toEqual([DEP_RAW]);
  });
});

// ─── NotionClient.fetchBoardTasks — status-write reconciliation ──────────────

describe('NotionClient board fetch — createdAt', () => {
  const BOARD_ID = 'created-at-board-id';

  function page(id: string, created_time?: string) {
    return {
      id,
      url: `https://notion.so/${id}`,
      created_time,
      properties: {
        'Task Name': { type: 'title', title: [{ text: { content: id } }] },
        Status: { type: 'select', select: { name: '🗂️ Ready' } },
        Type: { type: 'select', select: { name: '💻 Code' } },
        'Depends On': { type: 'rich_text', rich_text: [] },
        Notes: { type: 'rich_text', rich_text: [] },
      },
    };
  }

  beforeEach(() => {
    vi.mocked(getCacheAge).mockReset();
    vi.mocked(getCacheAge).mockReturnValue(Infinity);
    vi.mocked(getTaskCache).mockReset();
    vi.mocked(getTaskCache).mockReturnValue(null);
  });

  it('maps page created_time to createdAt in epoch ms and leaves it undefined when absent', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          results: [
            page('with-time', '2024-05-01T12:00:00.000Z'),
            page('no-time'),
          ],
          has_more: false,
          next_cursor: null,
        }),
      }),
    );

    const tasks = await new NotionClient().fetchReadyTasks(BOARD_ID, true);
    const byId = Object.fromEntries(tasks.map((t) => [t.task.id, t.task]));

    expect(byId['with-time'].createdAt).toBe(Date.UTC(2024, 4, 1, 12));
    expect(byId['no-time'].createdAt).toBeUndefined();
  });

  it('parses a cached board row without createdAt and preserves one that has it', async () => {
    vi.mocked(getCacheAge).mockReturnValue(0);
    vi.mocked(getTaskCache).mockReturnValue({
      task_id: `board:${BOARD_ID}`,
      fetched_at: Date.now(),
      raw_json: JSON.stringify([
        {
          id: 'old-row',
          title: 'Old',
          status: '🗂️ Ready',
          type: '💻 Code',
          dependsOn: [],
          notionUrl: 'https://notion.so/old',
        },
        {
          id: 'new-row',
          title: 'New',
          status: '🗂️ Ready',
          type: '💻 Code',
          dependsOn: [],
          notionUrl: 'https://notion.so/new',
          createdAt: 1714564800000,
        },
      ]),
    });

    const tasks = await new NotionClient().fetchReadyTasks(BOARD_ID);
    const byId = Object.fromEntries(tasks.map((t) => [t.task.id, t.task]));

    expect(byId['old-row'].createdAt).toBeUndefined();
    expect(byId['new-row'].createdAt).toBe(1714564800000);
    expect(JSON.parse(JSON.stringify(byId['old-row']))).not.toHaveProperty(
      'createdAt',
    );
  });
});

describe('NotionClient.fetchBoardTasks — reconciles against a recent status write', () => {
  const BOARD_ID_RECONCILE = 'reconcile-test-board-id';
  const RAW_TASK_ID = 'cccc3333-dddd-4444-eeee-ffff00001111';

  let client: NotionClient;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.mocked(getCacheAge).mockReset();
    vi.mocked(getTaskCache).mockReset();
    vi.mocked(getRecentTaskStatusWrite).mockReset();
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    client = new NotionClient();
  });

  it('overrides a fresh cache-hit board snapshot with the more recent written status', async () => {
    // Board cache is fresh (within TTL) and still holds the pre-write
    // status — the exact race a bulk fetch that started before (or is
    // simply still caching) a status write can serve.
    vi.mocked(getCacheAge).mockReturnValue(0);
    vi.mocked(getTaskCache).mockReturnValue({
      task_id: `board:${BOARD_ID_RECONCILE}`,
      fetched_at: Date.now(),
      raw_json: JSON.stringify([
        {
          id: RAW_TASK_ID,
          title: 'Task A',
          status: '🔲 Backlog',
          type: '💻 Code',
          dependsOn: [],
          notionUrl: 'https://notion.so/x',
          priority: '',
        },
      ]),
    });
    // reconcileTaskStatuses looks up each task by its (already
    // prefix-stripped, per readBoardCache) raw id — the same raw id
    // production code would pass to the real getRecentTaskStatusWrite,
    // which normalizes it internally.
    vi.mocked(getRecentTaskStatusWrite).mockImplementation((taskId: string) =>
      taskId === RAW_TASK_ID ? '🗂️ Ready' : null,
    );

    const tasks = await client.fetchReadyTasks(BOARD_ID_RECONCILE);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(tasks).toHaveLength(1);
    expect(tasks[0].task.status).toBe('🗂️ Ready');
  });

  it('leaves the status unchanged when no recent write is recorded for the task', async () => {
    vi.mocked(getCacheAge).mockReturnValue(0);
    vi.mocked(getTaskCache).mockReturnValue({
      task_id: `board:${BOARD_ID_RECONCILE}`,
      fetched_at: Date.now(),
      raw_json: JSON.stringify([
        {
          id: RAW_TASK_ID,
          title: 'Task A',
          status: '🔲 Backlog',
          type: '💻 Code',
          dependsOn: [],
          notionUrl: 'https://notion.so/x',
          priority: '',
        },
      ]),
    });
    vi.mocked(getRecentTaskStatusWrite).mockReturnValue(null);

    const tasks = await client.fetchReadyTasks(BOARD_ID_RECONCILE);

    expect(tasks[0].task.status).toBe('🔲 Backlog');
  });
});

// ─── notionRequest — 429 retry with Retry-After backoff ─────────────────────

function jsonRes(body: unknown) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function rateLimitRes(retryAfter: string | null) {
  return {
    ok: false,
    status: 429,
    headers: {
      get: (name: string) => (name === 'Retry-After' ? retryAfter : null),
    },
    json: async () => ({}),
    text: async () => 'rate limited',
  };
}

function errorRes(status: number, text = 'error') {
  return {
    ok: false,
    status,
    headers: { get: () => null },
    json: async () => ({}),
    text: async () => text,
  };
}

const SUMMARY_PAGE = {
  id: 'abc',
  url: 'https://notion.so/abc',
  properties: {
    'Task Name': { type: 'title', title: [{ text: { content: 'Test' } }] },
    Status: { type: 'select', select: null },
    Type: { type: 'select', select: null },
    'Depends On': { type: 'rich_text', rich_text: [] },
    Notes: { type: 'rich_text', rich_text: [] },
  },
};

describe('notionRequest — 429 retry with Retry-After backoff', () => {
  let client: NotionClient;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    client = new NotionClient();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('retries a 429 carrying Retry-After after approximately that delay and returns the retried response', async () => {
    fetchSpy
      .mockResolvedValueOnce(rateLimitRes('9'))
      .mockResolvedValueOnce(jsonRes(SUMMARY_PAGE));

    const promise = client.fetchTaskSummary('notion:abc');
    // Flush the synchronous fetch + rejection handling so the retry's
    // setTimeout is registered before we advance virtual time toward it.
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(9_000);
    const result = await promise;

    expect(result).not.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('falls back to bounded exponential backoff when Retry-After is absent', async () => {
    fetchSpy
      .mockResolvedValueOnce(rateLimitRes(null))
      .mockResolvedValueOnce(jsonRes(SUMMARY_PAGE));

    const promise = client.fetchTaskSummary('notion:abc');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await promise;

    expect(result).not.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('falls back to bounded exponential backoff when Retry-After is unparseable', async () => {
    fetchSpy
      .mockResolvedValueOnce(rateLimitRes('not-a-number'))
      .mockResolvedValueOnce(jsonRes(SUMMARY_PAGE));

    const promise = client.fetchTaskSummary('notion:abc');
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await promise;

    expect(result).not.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('throws NotionApiError with status 429 after the retry budget is exhausted on continuous 429s', async () => {
    fetchSpy.mockResolvedValue(rateLimitRes('1'));

    const promise = client.fetchTaskSummary('notion:abc');
    // Drain expectation errors synchronously-ish; catch to inspect after timers advance.
    const assertion = expect(promise).rejects.toMatchObject({
      name: 'NotionApiError',
      statusCode: 429,
    });
    await vi.runAllTimersAsync();
    await assertion;

    // Bounded: a small, finite number of attempts, not an infinite loop.
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(1);
    expect(fetchSpy.mock.calls.length).toBeLessThan(10);
  });

  it('caps the honoured delay so an absurd Retry-After does not stall the request that long', async () => {
    fetchSpy
      .mockResolvedValueOnce(rateLimitRes('999999'))
      .mockResolvedValueOnce(jsonRes(SUMMARY_PAGE));

    const promise = client.fetchTaskSummary('notion:abc');
    await vi.advanceTimersByTimeAsync(0);
    // Advance well past any sane cap but far short of 999999s.
    await vi.advanceTimersByTimeAsync(60_000);
    const result = await promise;

    expect(result).not.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 404 — fetchTaskSummary converts it to null with a single request', async () => {
    fetchSpy.mockResolvedValueOnce(errorRes(404, 'not found'));

    const result = await client.fetchTaskSummary('notion:abc');

    expect(result).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('does not retry other non-2xx statuses (e.g. 400) and throws immediately', async () => {
    fetchSpy.mockResolvedValueOnce(errorRes(400, 'bad request'));

    await expect(client.fetchTaskSummary('notion:abc')).rejects.toMatchObject({
      name: 'NotionApiError',
      statusCode: 400,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('does not retry a 500 and throws immediately', async () => {
    fetchSpy.mockResolvedValueOnce(errorRes(500, 'server error'));

    await expect(client.fetchTaskSummary('notion:abc')).rejects.toMatchObject({
      name: 'NotionApiError',
      statusCode: 500,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('issues exactly one request on a successful first response (no added latency on the happy path)', async () => {
    fetchSpy.mockResolvedValueOnce(jsonRes(SUMMARY_PAGE));

    const result = await client.fetchTaskSummary('notion:abc');

    expect(result).not.toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
