import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { Page } from '@playwright/test';
import { FIXTURES } from '../support/env';
import { covers, expect, test, useSharedIde } from '../support/fixtures';

const fx = (n: string) => fs.readFileSync(path.join(FIXTURES, 'schematic', n));

/**
 * Xschem schematics with the devices that come with Xschem itself (`devices/res.sym`, `devices/ipin.sym`, …).
 * The Ubuntu package of Xschem 3.4.4 puts only `share/xschem/xschem_library/devices` on the symbol path, so `devices/res.sym` was not found
 * and every device came out as MISSING SYMBOL; and that version has no `get_sch_from_sym`, which dropped every instance record (header: 0 instances).
 * Both must work on whatever Xschem the machine has.
 */
test.describe('Schematic: Xschem viewer with the symbols of the Xschem installation', () => {
    // This suite needs the real tools; fail with a clear message instead of a confusing timeout (Ubuntu 24.04: `sudo apt-get install -y xschem xvfb`).
    test.beforeAll(() => {
        const missing = ['xschem'].filter(t => spawnSync('sh', ['-c', `command -v ${t}`]).status !== 0);
        if (missing.length) {
            throw new Error(`Required tool not installed: ${missing.join(', ')}. The Xschem e2e specs need the real Xschem; install it with: sudo apt-get install -y xschem xvfb`);
        }
    });
    const getIde = useSharedIde({ 'ana/devices.sch': fx('devices.sch'), 'ana/nolib.sch': fx('nolib.sch') });
    const view = (page: Page) => page.locator('#theia-main-content-panel .lf-schematic-layout:visible');
    const open = async (file: string) => {
        const ide = getIde();
        await ide.openView('schematic');
        await ide.sidePanel().locator('.lf-row-item:visible', { hasText: file }).first().click();
        await expect(view(ide.page)).toBeVisible();
        return ide;
    };

    test('devices/*.sym are found: no missing-symbol notice, the header counts the instances, an instance can be selected',
        { annotation: covers('view:schematic') }, async () => {
            const ide = await open('devices.sch');
            const v = view(ide.page);
            await expect(v.locator('.lf-schematic-stats')).toContainText('3 instances', { timeout: 90_000 });
            await expect(v.locator('.lf-schematic-stats')).not.toContainText('0 instances');
            await expect(v.locator('.lf-schematic-missing')).toHaveCount(0);
            await expect(v.locator('.lf-schematic-error')).toHaveCount(0);
            // The drawing itself has no MISSING SYMBOL boxes
            const img = v.locator('img').first();
            await expect(img).toBeVisible();
            const svg = await img.evaluate(async (el: HTMLImageElement) => (await fetch(el.src)).text());
            expect(svg).toContain('<svg');
            expect(svg).not.toContain('MISSING SYMBOL');
            // xschem logged no "Symbol not found" and no errors. The log may hold the one-time notice of a first run ("Created ~/.xschem dir with
            // template xschemrc", printed on a clean machine), so the log is read when there is one (the log button is only enabled then).
            const logButton = v.locator('button[title="xschem log"]');
            if (await logButton.isEnabled()) {
                await logButton.click();
                const log = await v.locator('pre.lf-schematic-log').innerText();
                expect(log).not.toMatch(/Symbol not found|error/i);
            }
        });

    test('a symbol that really is missing is named, with what to do about it',
        { annotation: covers('view:schematic') }, async () => {
            const ide = await open('nolib.sch');
            const v = view(ide.page);
            const note = v.locator('.lf-schematic-missing');
            await expect(note).toBeVisible({ timeout: 90_000 });
            await expect(note).toContainText('xschem cannot find 1 symbol(s): nolib/nothing.sym');
            await expect(note).toContainText('XSCHEM_LIBRARY_PATH');
            await expect(note).toContainText('xschemrc next to this schematic');
        });
});
