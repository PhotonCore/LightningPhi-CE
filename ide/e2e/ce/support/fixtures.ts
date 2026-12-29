import { test as base, expect, Locator, Page, TestInfo } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { App, startApp } from './app';
import { GLOBAL_CONSOLE_ALLOW } from './console-allow';
import { CORE_DIR, SCRATCH, copyTree, makeWorkspace } from './env';

/** Declare which surface items a test covers (see surface.json and coverage-guard.spec.ts): `{ annotation: covers('view:simulation') }`. */
export const covers = (...items: string[]) => items.map(description => ({ type: 'covers', description }));

/** Tolerate a console error in one test; the reason is part of the test report. */
export function allowConsole(testInfo: TestInfo, pattern: RegExp, reason: string): void {
    testInfo.annotations.push({ type: 'console-allow', description: `${pattern.source} :: ${reason}` });
}

/** Views in the left navigation bar of the CE build, in UI order. `key` is the ViewRegistry scope. */
export const NAV = [
    { key: 'home', title: 'Home', tab: 'shell-tab-lightningflow:home' },
    { key: 'agent', title: 'LightningAgent', tab: 'shell-tab-lightningflow:agent' },
    { key: 'pds', title: 'LightningPDS', tab: 'shell-tab-lightningflow:pds' },
    { key: 'schematic', title: 'Schematic', tab: 'shell-tab-lightningflow:schematic' },
    { key: 'simulation', title: 'Simulation', tab: 'shell-tab-lightningflow:simulation' },
    { key: 'layout', title: 'Layout', tab: 'shell-tab-lightningflow:layout' },
    { key: 'explorer', title: 'Explorer', tab: 'shell-tab-explorer-view-container' },
    { key: 'scm', title: 'Source Control', tab: 'shell-tab-scm-view-container' },
] as const;
export type NavKey = typeof NAV[number]['key'];

export class Ide {
    constructor(readonly page: Page, readonly workspace: string, readonly app: App) { }

    tab(key: NavKey): Locator {
        return this.page.locator(`[id="${NAV.find(n => n.key === key)!.tab}"]`);
    }

    sidePanel(): Locator {
        return this.page.locator('#theia-left-side-panel');
    }

    mainPanel(): Locator {
        return this.page.locator('#theia-main-content-panel');
    }

    /** Visible tab titles of the main area. */
    mainTabs(): Locator {
        return this.page.locator('#theia-main-content-panel .lm-TabBar-tab:visible');
    }

    /** Click a navigation icon and wait until it is the current view. Home has no side panel, so wait for its page. */
    async openView(key: NavKey): Promise<void> {
        const tab = this.tab(key);
        const isCurrent = async () => /lm-mod-current/.test(await tab.getAttribute('class') ?? '') && await this.sidePanel().isVisible();
        if (key === 'home' || !await isCurrent()) {
            await tab.click();
        }
        if (key === 'home') {
            await expect(this.page.locator('.lf-home-grid')).toBeVisible();
            await expect(this.sidePanel()).toBeHidden();
        } else {
            await expect(tab).toHaveClass(/lm-mod-current/);
        }
    }

    scope(): Promise<string | null> {
        return this.page.evaluate(() => document.body.getAttribute('data-lf-scope'));
    }

    /** Give keyboard focus back to the application window (after a popup closed or an input held it). */
    async focusApp(): Promise<void> {
        await this.page.bringToFront();
        await this.page.locator('.lf-header-workspace').click();
    }

    /** Open the command palette, run the command whose label matches, wait for the palette to close. */
    async runCommand(label: string | RegExp, opts: { opensQuickPick?: boolean } = {}): Promise<void> {
        await this.focusApp();
        await this.page.keyboard.press('F1');
        const input = this.page.locator('.quick-input-widget input');
        await input.waitFor();
        await input.fill('>' + (typeof label === 'string' ? label : ''));
        const row = this.page.locator('.quick-input-list .monaco-list-row').filter({ hasText: label }).first();
        await row.waitFor();
        await row.click();
        if (!opts.opensQuickPick) {
            await expect(this.page.locator('.quick-input-widget')).toBeHidden();
        }
    }

    /** Command palette labels matching a query (">" prefix is added). The list is virtualised, so scroll to collect all rows. */
    async paletteLabels(query: string): Promise<string[]> {
        await this.focusApp();
        await this.page.keyboard.press('F1');
        const input = this.page.locator('.quick-input-widget input');
        await input.waitFor();
        await input.fill('>' + query);
        await this.page.waitForTimeout(700);
        const rows = this.page.locator('.quick-input-list .monaco-list-row');
        const seen = new Set<string>();
        let stable = 0;
        while (stable < 2) {
            const before = seen.size;
            for (const l of await rows.evaluateAll(els => els.map(e => (e.getAttribute('aria-label') ?? e.textContent ?? '').trim()))) {
                // aria-labels carry the group: "<label>, recently used" / "<label>, other commands"
                seen.add(l.replace(/, (recently used|other commands)$/, ''));
            }
            stable = seen.size === before ? stable + 1 : 0;
            await this.page.keyboard.press('PageDown');
            await this.page.waitForTimeout(100);
        }
        await this.page.keyboard.press('Escape');
        return [...seen];
    }
}

/** Open the IDE on `workspace`: trust dialog accepted, header shows the workspace name. */
export async function openIde(page: Page, app: App, workspace: string): Promise<Ide> {
    await page.goto(`${app.url}/#${workspace}`);
    await page.waitForSelector('#theia-app-shell', { timeout: 90_000 });
    const trust = page.getByRole('button', { name: 'Yes, I trust the authors' });
    await trust.click({ timeout: 60_000 }).catch(() => { /* already trusted */ });
    await expect(page.locator('.lf-header-workspace')).toHaveText(path.basename(workspace), { timeout: 60_000 });
    await expect(page.locator('.lf-home-grid')).toBeVisible({ timeout: 60_000 });
    return new Ide(page, workspace, app);
}

interface TestFixtures {
    /** A fresh copy of `core/` for this test. */
    workspace: string;
    /** The IDE opened on `workspace`. */
    ide: Ide;
    consoleErrors: string[];
}
interface WorkerFixtures {
    app: App;
}

const SETUP_TIMEOUT = 180_000;

export const test = base.extend<TestFixtures, WorkerFixtures>({
    app: [async ({}, use, workerInfo) => {
        const dir = path.join(SCRATCH, `w${workerInfo.workerIndex}`);
        const workspace = path.join(dir, 'base-ws');
        copyTree(CORE_DIR, workspace);
        const app = await startApp({ name: `w${workerInfo.workerIndex}`, workspace });
        await use(app);
        await app.stop();
    }, { scope: 'worker', timeout: SETUP_TIMEOUT }],

    workspace: async ({ app }, use) => {
        const ws = makeWorkspace(path.dirname(app.workspace), 'ws');
        await use(ws);
        // The backend may still be writing into the workspace (index, run output); a leftover scratch directory is not a test failure.
        try {
            fs.rmSync(ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
        } catch (e) {
            console.warn(`scratch workspace not removed: ${e}`);
        }
    },

    // Console guard: every test fails on a console error or uncaught page error that is not allow-listed.
    consoleErrors: [async ({ page }, use, testInfo) => {
        const errors: string[] = [];
        page.on('console', m => { if (m.type() === 'error') { errors.push(m.text()); } });
        page.on('pageerror', e => errors.push(`pageerror: ${e.message}\n${(e.stack ?? '').split('\n').slice(1, 6).join('\n')}`));
        await use(errors);
        const allow = [
            ...GLOBAL_CONSOLE_ALLOW.map(a => a.pattern),
            ...testInfo.annotations.filter(a => a.type === 'console-allow').map(a => new RegExp((a.description ?? '').split(' :: ')[0])),
        ];
        const unexpected = errors.filter(e => !allow.some(re => re.test(e)));
        expect(unexpected, 'unexpected console errors').toEqual([]);
    }, { auto: true }],

    ide: async ({ page, app, workspace }, use, testInfo) => {
        // Cold start of the first page can be slow under load: the open does not eat the test budget.
        const budget = testInfo.timeout;
        const started = Date.now();
        testInfo.setTimeout(budget + SETUP_TIMEOUT);
        let ide: Ide;
        try {
            ide = await openIde(page, app, workspace);
        } finally {
            testInfo.setTimeout(budget + (Date.now() - started));
        }
        await use(ide);
    },
});

/**
 * Opening Theia costs 10-20 s. Read-mostly specs share one page per file: the tests of the enclosing describe run serially
 * on one IDE opened in beforeAll. Every test still gets the console-error guard (errors since the previous test).
 * Tests that change state the others rely on, or need a clean workspace, use the `ide` fixture instead.
 */
export function useSharedIde(files: Record<string, string | Buffer> = {}): () => Ide {
    let shared: { ide: Ide; page: Page; errors: string[]; ws: string } | undefined;
    test.describe.configure({ mode: 'serial' });
    test.beforeAll(async ({ browser, app }, testInfo) => {
        testInfo.setTimeout(SETUP_TIMEOUT);
        const ws = makeWorkspace(path.dirname(app.workspace), 'shared');
        for (const [rel, content] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
            fs.writeFileSync(path.join(ws, rel), content);
        }
        const context = await browser.newContext(testInfo.project.use);
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('console', m => { if (m.type() === 'error') { errors.push(m.text()); } });
        page.on('pageerror', e => errors.push(`pageerror: ${e.message}\n${(e.stack ?? '').split('\n').slice(1, 6).join('\n')}`));
        shared = { ide: await openIde(page, app, ws), page, errors, ws };
    });
    test.afterEach(async ({}, testInfo) => {
        if (!shared) {
            return;
        }
        const allow = [...GLOBAL_CONSOLE_ALLOW.map(a => a.pattern), ...testInfo.annotations.filter(a => a.type === 'console-allow').map(a => new RegExp((a.description ?? '').split(' :: ')[0]))];
        const unexpected = shared.errors.splice(0).filter(e => !allow.some(re => re.test(e)));
        if (testInfo.status !== testInfo.expectedStatus) {
            await testInfo.attach('screenshot', { body: await shared.page.screenshot(), contentType: 'image/png' });
        }
        expect(unexpected, 'unexpected console errors').toEqual([]);
    });
    test.afterAll(async () => {
        await shared?.page.context().close();
        if (shared) {
            fs.rmSync(shared.ws, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
        }
    });
    return () => shared!.ide;
}

export { expect };
