import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { SURFACE_FILE } from '../support/env';
import { expect, test } from '@playwright/test';

/**
 * Coverage guard: every item of surface.json (view, command, menu entry, toolbar button, setting, stage, Home card, header button)
 * must be named by the `covers(...)` annotation of at least one test, and every covered id must exist in surface.json.
 * The test list comes from `playwright test --list`, so it sees all specs regardless of sharding or --grep of the current run.
 */
interface Item { id: string; kind: string; label: string }
interface ListedTest { annotations?: Array<{ type: string; description?: string }> }
interface ListedSuite { file?: string; suites?: ListedSuite[]; specs?: Array<{ title: string; file: string; tests: ListedTest[] }> }

function listTests(): Array<{ file: string; title: string; covers: string[] }> {
    const cli = require.resolve('@playwright/test/cli');
    const out = execFileSync(process.execPath, [cli, 'test', '--list', '--reporter=json', '-c', path.join(__dirname, '..', 'playwright.config.ts')],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PW_TEST_REPORTER: '' } });
    const report = JSON.parse(out.slice(out.indexOf('{'))) as { suites: ListedSuite[] };
    const found: Array<{ file: string; title: string; covers: string[] }> = [];
    const walk = (s: ListedSuite) => {
        for (const spec of s.specs ?? []) {
            const covers = spec.tests.flatMap(t => (t.annotations ?? []).filter(a => a.type === 'covers').map(a => a.description ?? ''));
            found.push({ file: path.basename(spec.file), title: spec.title, covers });
        }
        (s.suites ?? []).forEach(walk);
    };
    report.suites.forEach(walk);
    return found;
}

test('every surface item is covered by at least one spec, and every covers() names a real item', async ({}, testInfo) => {
    const items = (JSON.parse(fs.readFileSync(SURFACE_FILE, 'utf8')) as { items: Item[] }).items;
    const tests = listTests().filter(t => !/^(coverage-guard|surface|surface\.gen)\.spec\.ts$/.test(t.file));
    const byItem = new Map<string, string[]>();
    for (const t of tests) {
        for (const id of t.covers) {
            byItem.set(id, [...byItem.get(id) ?? [], `${t.file}: ${t.title}`]);
        }
    }
    const ids = new Set(items.map(i => i.id));
    const uncovered = items.filter(i => !byItem.has(i.id));
    const unknown = [...byItem.keys()].filter(id => !ids.has(id));
    const pct = ((items.length - uncovered.length) / items.length * 100).toFixed(1);
    const perKind = new Map<string, { total: number; covered: number }>();
    for (const i of items) {
        const k = perKind.get(i.kind) ?? { total: 0, covered: 0 };
        k.total++;
        if (byItem.has(i.id)) { k.covered++; }
        perKind.set(i.kind, k);
    }
    const summary = [`UI surface coverage: ${items.length - uncovered.length}/${items.length} items (${pct} %), ${tests.length} tests`,
        ...[...perKind.entries()].map(([k, v]) => `  ${k.padEnd(8)} ${v.covered}/${v.total}`)].join('\n');
    console.log(summary);
    await testInfo.attach('coverage.txt', { body: summary, contentType: 'text/plain' });
    expect(unknown, 'covers() names that are not in surface.json (typo, or the item was removed: regenerate surface.json)').toEqual([]);
    expect(uncovered.map(i => `${i.id}  (${i.label})`), `surface items no spec covers (${pct} % covered): add a spec with covers('<id>')`).toEqual([]);
});
