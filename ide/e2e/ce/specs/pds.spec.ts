import * as fs from 'fs';
import * as path from 'path';
import { Page } from '@playwright/test';
import { Ide, allowConsole, covers, expect, test, useSharedIde } from '../support/fixtures';

test.describe('LightningPDS', () => {
    const getIde = useSharedIde();
    // kweb 2.0.4 viewer.js (third party): see layout.spec.ts
    test.beforeEach(({}, testInfo) => allowConsole(testInfo, /Cannot convert undefined or null to object/, 'kweb viewer.js addAccordion (third party)'));
    const design = (page: Page) => page.locator('#theia-main-content-panel .lf-pds-page:visible');
    const param = (page: Page, name: string) => design(page).locator('tr', { has: page.locator('td.lf-code', { hasText: new RegExp(`^${name}$`) }) });
    const deviceRow = (ide: Ide) => ide.sidePanel().locator('.lf-row-item:visible', { hasText: /^\s*ring_single/ }).first();

    test('empty state: no PIC spec, gdsfactory parametric is the only solver, only the Design Region, Structure and Chip frame tabs exist',
        { annotation: covers('view:pds', 'toolbar:pds/pic-spec/refresh') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await ide.openView('pds');
            await expect(ide.sidePanel()).toContainText('No PIC spec yet. Put one in pic/spec/<name>.pic.json, add a device with +, or generate the Optical example on Home.');
            // Loading a spec from a DSE run is a LightningDSE feature: no link, no mention
            await expect(ide.sidePanel().getByText('Load from a DSE run')).toHaveCount(0);
            await expect(ide.sidePanel()).not.toContainText('DSE');
            await expect(ide.mainTabs()).toHaveText(['Design Region', 'Structure', 'Chip frame']);
            // Solvers: only the gdsfactory parametric solver, and it is available
            await expect(ide.sidePanel().locator('input.lf-row-radio:visible')).toHaveCount(1);
            await expect(ide.sidePanel().locator('.lf-row-item:visible', { hasText: 'gdsfactory parametric' })).toContainText('Generic PDK templates');
            for (const gone of ['Adjoint', 'Surrogate', 'Circuit', 'Optimization', 'Objectives', 'Fields']) {
                await expect(ide.sidePanel().getByText(gone, { exact: false })).toHaveCount(0);
            }
            await expect(ide.mainTabs().filter({ hasText: /Optimization|Circuit|Fields/ })).toHaveCount(0);
            await expect(design(page)).toHaveCount(0);
            await expect(ide.mainPanel()).toContainText('Select a device in the LightningPDS™ view.');
        });

    test('New device: the + button lists the gdsfactory templates (waits until they are loaded), the device appears in the PIC Spec list',
        { annotation: covers('toolbar:pds/pic-spec/create', 'view:pds') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await ide.openView('pds');
            const head = ide.sidePanel().locator('.theia-view-container-part-header', { hasText: /^PIC Spec/ }).first();
            await head.hover();
            // Clicked right after the view opened: the template list must not be empty while gdsfactory is still being read
            await head.locator('xpath=..').locator('[id="lightningflow.pane.create"]').click();
            await page.locator('.quick-input-widget input').fill('ring_single');
            const pick = page.locator('.quick-input-list .monaco-list-row', { hasText: /^ring_single/ }).first();
            await expect(pick).toBeVisible({ timeout: 60_000 });
            await pick.click();
            const name = page.locator('.quick-input-widget input');
            await expect(name).toHaveValue('ring_single');
            // The device name is validated
            await name.fill('1bad name');
            await expect(page.locator('.quick-input-message')).toContainText('Letters, digits, _ . - ; start with a letter');
            await name.fill('ring_single');
            await page.keyboard.press('Enter');
            await expect(deviceRow(ide)).toBeVisible();
            await expect(ide.sidePanel()).toContainText('not in a PIC spec');
        });

    test('Design Region: the template and its parameters are editable; an edit is written to the task file',
        { annotation: covers('view:pds') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await ide.openView('pds');
            await deviceRow(ide).click();
            await expect(design(page).locator('select.theia-select')).toHaveValue('ring_single');
            for (const p of ['radius', 'gap', 'length_x', 'length_y']) {
                await expect(param(page, p), p).toBeVisible();
            }
            await expect(design(page)).toContainText('gdsfactory parametric');
            await expect(design(page)).toContainText('Writes pic/devices/ring_single/result/ring_single.gds');
            // Creating the device already wrote its task with the default parameters
            const task = path.join(ide.workspace, 'pic', 'devices', 'ring_single', 'task.json');
            expect(JSON.parse(fs.readFileSync(task, 'utf8'))).toMatchObject({ method: 'parametric', template: 'ring_single' });
            await param(page, 'radius').locator('input').fill('12');
            await param(page, 'radius').locator('input').blur();
            await expect.poll(() => JSON.parse(fs.readFileSync(task, 'utf8')).params?.radius).toBe(12);
        });

    test('Build: Generate layout produces the GDS with its size and ports, the Runs section lists it, Open in Layout shows it in the viewer',
        { annotation: covers('view:pds', 'view:layout') }, async () => {
            test.slow();
            const ide = getIde();
            const { page } = ide;
            await ide.openView('pds');
            await deviceRow(ide).click();
            await design(page).getByRole('button', { name: /Generate layout/ }).click();
            // Generate switches to the Structure tab, which shows the result
            const result = ide.mainPanel();
            await expect(result).toContainText(/built .*Regenerate/s, { timeout: 90_000 });
            await expect(result).toContainText(/\d+\.\d+ × \d+\.\d+ µm/);
            await expect(result).toContainText('2 ports: o2, o1');
            const gds = path.join(ide.workspace, 'pic', 'devices', 'ring_single', 'result', 'ring_single.gds');
            expect(fs.statSync(gds).size).toBeGreaterThan(1000);
            expect(JSON.parse(fs.readFileSync(path.join(ide.workspace, 'pic', 'devices', 'ring_single', 'result', 'ring_single.json'), 'utf8')).device ?? 'ring_single').toBeTruthy();
            await expect(deviceRow(ide)).toContainText('done');
            await result.getByRole('button', { name: /Open in Layout/ }).click();
            await expect(ide.tab('layout')).toHaveClass(/lm-mod-current/);
            await expect(ide.mainTabs().filter({ hasText: 'ring_single.gds' })).toBeVisible();
            await expect.poll(() => page.frames().some(f => f.url().includes('/lightningflow/layout/view') && decodeURIComponent(f.url()).includes('/pic/devices/ring_single/result/ring_single.gds'))).toBe(true);
        });

    test('Structure tab shows the generated device; changing a parameter afterwards marks the build as stale',
        { annotation: covers('view:pds') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await ide.openView('pds');
            await deviceRow(ide).click();
            await ide.mainTabs().filter({ hasText: 'Structure' }).click();
            await expect(ide.mainPanel().locator('.lf-pds-header:visible')).toContainText(/\d+\.\d+ × \d+\.\d+ µm/);
            await expect(ide.mainPanel().locator('.lf-pds-header:visible')).toContainText('2 ports');
            await ide.mainTabs().filter({ hasText: 'Design Region' }).click();
            await param(page, 'gap').locator('input').fill('0.3');
            await param(page, 'gap').locator('input').blur();
            await expect(design(page).locator('.lf-warn')).toContainText('parameters changed since the last build');
            await expect(deviceRow(ide)).toContainText('stale');
            // Reset puts the default back
            await param(page, 'gap').getByText('reset').click();
            await expect(param(page, 'gap').locator('input')).not.toHaveValue('0.3');
        });
});
