import { defineConfig, devices } from '@playwright/test';
import * as os from 'os';
import * as path from 'path';

const OUT = path.join(__dirname, '..', '..');

// Parallelism: every worker owns one CE backend, so cap it by CPU count; override with E2E_WORKERS.
const workers = Number(process.env.E2E_WORKERS ?? Math.max(1, Math.min(4, Math.floor(os.cpus().length / 2) || 1)));

export default defineConfig({
    testDir: path.join(__dirname, 'specs'),
    outputDir: path.join(OUT, 'test-results', 'ce'),
    globalSetup: require.resolve('./support/global-setup'),
    globalTeardown: require.resolve('./support/global-teardown'),
    timeout: 90_000,
    expect: { timeout: 15_000, toHaveScreenshot: { maxDiffPixelRatio: 0.02 } },
    fullyParallel: true,
    workers,
    retries: 0,
    forbidOnly: !!process.env.CI,
    reporter: [
        ['list'],
        ['./support/summary-reporter.ts'],
        ['html', { open: 'never', outputFolder: path.join(OUT, 'playwright-report', 'ce') }],
        ['junit', { outputFile: path.join(OUT, 'test-results', 'ce', 'junit.xml') }],
    ],
    snapshotPathTemplate: '{testDir}/../screenshots/{testFileName}/{arg}{ext}',
    use: {
        headless: true,
        viewport: { width: 1440, height: 900 },
        locale: 'en-US',
        // Artifacts only for failures.
        trace: 'retain-on-failure',
        screenshot: 'only-on-failure',
        video: 'retain-on-failure',
    },
    projects: [{
        name: 'chromium',
        use: {
            ...devices['Desktop Chrome'],
            viewport: { width: 1440, height: 900 },
            // The default UA says Windows, which makes the frontend build Windows paths against a Linux backend.
            userAgent: devices['Desktop Chrome'].userAgent.replace('Windows NT 10.0; Win64; x64', 'X11; Linux x86_64'),
        },
    }],
});
