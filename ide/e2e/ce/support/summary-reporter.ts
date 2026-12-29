import type { FullResult, Reporter, TestCase, TestResult } from '@playwright/test/reporter';
import * as path from 'path';

/** Prints wall time per spec file and the slowest tests at the end of a run. */
export default class SummaryReporter implements Reporter {
    private readonly perFile = new Map<string, { ms: number; tests: number; failed: number }>();
    private readonly tests: Array<{ title: string; ms: number }> = [];
    private started = Date.now();

    onTestEnd(test: TestCase, result: TestResult): void {
        const file = path.basename(test.location.file);
        const e = this.perFile.get(file) ?? { ms: 0, tests: 0, failed: 0 };
        e.ms += result.duration;
        e.tests += 1;
        if (result.status !== 'passed' && result.status !== 'skipped') { e.failed += 1; }
        this.perFile.set(file, e);
        this.tests.push({ title: `${file} > ${test.title}`, ms: result.duration });
    }

    onEnd(result: FullResult): void {
        const rows = [...this.perFile.entries()].sort((a, b) => b[1].ms - a[1].ms);
        const pad = (s: string, n: number) => s.padEnd(n);
        console.log('\nCE e2e timing per spec file (sum of test times; workers run in parallel)');
        for (const [f, e] of rows) {
            console.log(`  ${pad(f, 38)} ${String(e.tests).padStart(3)} tests ${(e.ms / 1000).toFixed(1).padStart(7)} s${e.failed ? `  FAILED ${e.failed}` : ''}`);
        }
        console.log(`  wall clock: ${((Date.now() - this.started) / 1000).toFixed(0)} s, status: ${result.status}`);
    }
}
