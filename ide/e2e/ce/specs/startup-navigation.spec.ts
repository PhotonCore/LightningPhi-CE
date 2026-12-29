import * as fs from 'fs';
import * as path from 'path';
import { IDE_ROOT } from '../support/env';
import { NAV, NavKey, allowConsole, covers, expect, test, useSharedIde } from '../support/fixtures';

/** Views of the CE build and what the main area shows when each is current. */
const VIEWS: Array<{ key: NavKey; scope: string; mainTabs: string[]; label: string }> = [
    { key: 'home', scope: 'home', mainTabs: ['Home'], label: 'Home' },
    { key: 'agent', scope: 'agent', mainTabs: ['LightningAgent™'], label: 'LightningAgent™' },
    { key: 'pds', scope: 'pds', mainTabs: ['Design Region', 'Structure', 'Chip frame'], label: 'LightningPDS™' },
    { key: 'schematic', scope: 'schematic', mainTabs: [], label: 'Schematic' },
    { key: 'simulation', scope: 'simulation', mainTabs: ['Waveform'], label: 'Simulation' },
    { key: 'layout', scope: 'layout', mainTabs: [], label: 'Layout' },
    { key: 'explorer', scope: 'code', mainTabs: [], label: 'Explorer' },
    { key: 'scm', scope: 'code', mainTabs: [], label: 'Source Control' },
];

test.describe('Start-up and navigation (shared page)', () => {
    const getIde = useSharedIde();

    test('first open: Home in the main area, side panel collapsed, header and status bar present', { annotation: covers('view:home', 'header:menu') }, async () => {
            const ide = getIde(); const { page } = ide;
        await expect.poll(() => ide.scope()).toBe('home');
        await expect(ide.sidePanel()).toBeHidden();
        await expect(ide.mainTabs()).toHaveText(['Home']);
        await expect(page.locator('.lf-brand-name')).toContainText('LightningPhi');
        await expect(page.locator('.lf-isolation-badge')).toContainText('NOT isolated');
        // The community edition shows its own release (the extension's package version); a full source tree carries the Pro binding and shows that release
        const ext = path.join(IDE_ROOT, 'lightningphi-ext');
        const release = fs.existsSync(path.join(ext, 'src', 'browser', 'lightningphi-pro-frontend-module.ts'))
            ? 'v1.0-xz' : `v${JSON.parse(fs.readFileSync(path.join(ext, 'package.json'), 'utf8')).version}`;
        await expect(page.locator('.lf-header-release')).toHaveText(release);
        await expect(page).toHaveTitle(/LightningPhi/);
    });

    test('the left navigation holds exactly the CE views, in order, and no commercial or generic Theia ones', { annotation: covers('view:home', 'view:agent', 'view:pds', 'view:schematic', 'view:simulation', 'view:layout', 'view:explorer', 'view:scm') }, async () => {
            const ide = getIde(); const { page } = ide;
        const tabs = await page.locator('.theia-app-left .lm-TabBar-tab').evaluateAll(els =>
            els.filter(e => e.id.startsWith('shell-tab-') && !e.id.endsWith('-hidden')).map(e => ({ id: e.id, label: e.querySelector('.lm-TabBar-tabLabel')?.textContent?.trim() })));
        expect(tabs.map(t => t.id)).toEqual(NAV.map(n => n.tab));
        expect(tabs.map(t => t.label)).toEqual(VIEWS.map(v => v.label));
        for (const gone of ['architect', 'model-design', 'model-train', 'co-verification', 'search-view-container', 'vsx-extensions-view-container', 'debug', 'test']) {
            await expect(page.locator(`[id^="shell-tab-"][id*="${gone}"]`)).toHaveCount(0);
        }
        await expect(ide.tab('home')).toBeVisible();
    });

    for (const v of VIEWS) {
        test(`${v.key}: opens, owns the main area, and closes when its icon is clicked again`, { annotation: covers(`view:${v.key}`) }, async () => {
            const ide = getIde();
            await ide.openView(v.key);
            await expect.poll(() => ide.scope()).toBe(v.scope);
            await expect(ide.mainTabs()).toHaveText(v.mainTabs);
            if (v.key !== 'home') {
                await expect(ide.sidePanel()).toBeVisible();
                await ide.tab(v.key).click();
                await expect(ide.sidePanel()).toBeHidden();
                await ide.tab(v.key).click();
                await expect(ide.sidePanel()).toBeVisible();
            }
        });
    }

    test('only the current view keeps its tabs in the main area; switching back restores them', { annotation: covers('view:simulation', 'view:agent') }, async () => {
            const ide = getIde();
        await ide.openView('simulation');
        await expect(ide.mainTabs()).toHaveText(['Waveform']);
        await ide.openView('agent');
        await expect(ide.mainTabs()).toHaveText(['LightningAgent™']);
        await ide.openView('simulation');
        await expect(ide.mainTabs()).toHaveText(['Waveform']);
    });

    test('refresh buttons of the section headers keep the view usable', { annotation: covers('toolbar:simulation/runs/refresh', 'toolbar:simulation/waveforms/refresh', 'toolbar:simulation/toolchain/refresh', 'toolbar:simulation/test-suites/refresh', 'toolbar:layout/gds/refresh', 'toolbar:pds/pic-spec/refresh', 'toolbar:agent/sessions/refresh', 'toolbar:agent/connected/refresh') }, async () => {
            const ide = getIde(); const { page } = ide;
        const sections: Array<[Parameters<typeof ide.openView>[0], string]> = [
            ['simulation', 'Runs'], ['simulation', 'Waveforms'], ['simulation', 'Toolchain'], ['simulation', 'Test Suites'],
            ['layout', 'GDS'], ['pds', 'PIC Spec'], ['agent', 'Sessions'], ['agent', 'Connected'],
        ];
        for (const [view, section] of sections) {
            await ide.openView(view);
            const head = page.locator('#theia-left-side-panel .theia-view-container-part-header', { hasText: new RegExp(`^${section}`) }).first();
            if (await head.locator('.theia-ExpansionToggle.theia-mod-collapsed').count()) {
                await head.click();
            }
            await head.hover();
            const refresh = head.locator('xpath=..').locator('.theia-view-container-part-title [id="lightningflow.pane.refresh"]');
            await expect(refresh).toBeVisible();
            await refresh.click();
            await expect(head).toBeVisible();
        }
    });

});

test.describe('Start-up and navigation (own page)', () => {
    test('layout persists across a reload: a file opened in the editor is restored', { annotation: covers('view:explorer') }, async ({ ide, page }, testInfo) => {
        // Upstream Theia: the plugin host's tabs API throws "INVALID tab" when a restored editor tab updates before its group exists.
        allowConsole(testInfo, /INVALID tab/, 'Theia plugin-ext tab-group bug when restoring editors after a reload (third party)');
        await ide.openView('explorer');
        await page.locator('.theia-TreeNode', { hasText: /^scripts$/ }).first().click();
        await page.locator('.theia-TreeNode', { hasText: /^flow\.py$/ }).first().dblclick();
        await expect(ide.mainTabs().filter({ hasText: 'flow.py' })).toBeVisible();
        // Theia stores the layout when the page unloads.
        await page.reload();
        await page.waitForSelector('#theia-app-shell');
        await expect(page.locator('.lf-header-workspace')).toBeVisible({ timeout: 60_000 });
        await ide.openView('explorer');
        await expect(ide.mainTabs().filter({ hasText: 'flow.py' })).toBeVisible({ timeout: 30_000 });
    });

    test('Reset Workbench Layout brings back the first-open state', { annotation: covers('view:home') }, async ({ ide, page }) => {
        await ide.openView('layout');
        await ide.runCommand('View: Reset Workbench Layout');
        await page.waitForSelector('#theia-app-shell');
        await expect.poll(() => ide.scope(), { timeout: 30_000 }).toBe('home');
    });
});
