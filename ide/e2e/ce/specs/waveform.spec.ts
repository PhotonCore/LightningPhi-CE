import * as fs from 'fs';
import * as path from 'path';
import { startApp } from '../support/app';
import { SCRATCH, makeWorkspace } from '../support/env';
import { covers, expect, openIde, test, useSharedIde } from '../support/fixtures';
import { generate, runIdOf, tid } from '../support/home';

test.describe('Waveform (Surfer plugin installed)', () => {
    const getIde = useSharedIde();
    const surferFrame = (page: import('@playwright/test').Page) => page.frames().find(f => f.url().includes('/lightningflow/surfer/'));

    test('the Waveform tab of Simulation is the Surfer start page; New Surfer Tab opens another one',
        { annotation: covers('view:simulation', 'toolbar:simulation/waveforms/newSurferTab') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await ide.openView('simulation');
            await expect(ide.mainTabs()).toHaveText(['Waveform']);
            await expect.poll(() => !!surferFrame(page)).toBe(true);
            await expect(surferFrame(page)!.locator('canvas').first()).toBeVisible({ timeout: 30_000 });
            await expect(ide.sidePanel()).toContainText('No .vcd / .fst / .ghw files in the workspace yet.');
            await ide.sidePanel().getByRole('button', { name: 'New Surfer Tab' }).click();
            await expect(ide.mainTabs()).toHaveCount(2);
        });

    test('a sequencer run writes its VCD; the Waveforms section lists it and opening it loads it into Surfer',
        { annotation: covers('stage:sequencer', 'home:example-digital') }, async () => {
            test.slow();
            const ide = getIde();
            const { page } = ide;
            await ide.openView('home');
            expect(await generate(page, 'digital')).toBe('ok');
            const run = await runIdOf(page, 'digital');
            const vcd = path.join(ide.workspace, 'out', 'runs', run, 'sequencer', 'rtl', 'stagger_seq.vcd');
            expect(fs.statSync(vcd).size).toBeGreaterThan(1000);
            expect(fs.readFileSync(vcd, 'utf8')).toMatch(/\$var /);
            // Home offers Open waveform and it is enabled with Surfer installed
            await ide.openView('home');
            await expect(tid(page, 'home-example-digital-waveform')).toBeEnabled();
            await expect(tid(page, 'home-example-digital-nosurfer')).toHaveCount(0);
            await tid(page, 'home-example-digital-waveform').click();
            await expect(ide.mainTabs().filter({ hasText: 'stagger_seq.vcd' })).toBeVisible({ timeout: 30_000 });
            await expect(surferFrame(page)!.locator('canvas').first()).toBeVisible();
            // The Waveforms section lists the file with its run path and size
            await ide.openView('simulation');
            const head = ide.sidePanel().locator('.theia-view-container-part-header', { hasText: /^Waveforms/ }).first();
            await head.hover();
            await head.locator('xpath=..').locator('[id="lightningflow.pane.refresh"]').click();
            const row = ide.sidePanel().locator('.lf-row-item:visible', { hasText: 'stagger_seq.vcd' }).first();
            await expect(row).toContainText(run);
            await ide.mainTabs().filter({ hasText: 'stagger_seq.vcd' }).locator('.lm-TabBar-tabCloseIcon').click();
            await row.click();
            await expect(ide.mainTabs().filter({ hasText: 'stagger_seq.vcd' })).toBeVisible();
            await expect.poll(() => !!surferFrame(page)).toBe(true);
        });
});

test('Surfer not installed: Home greys out Open waveform and says how to install it, and nothing else breaks',
    { annotation: covers('home:example-digital', 'stage:sequencer') }, async ({ page }) => {
        test.slow();
        const ws = makeWorkspace(SCRATCH, 'nosurfer');
        // The backend finds Surfer in plugins/surfer-project.surfer; LF_SURFER_DIR points it at a directory that does not exist
        const app = await startApp({ name: 'nosurfer', workspace: ws, env: { LF_SURFER_DIR: path.join(SCRATCH, 'no-such-surfer') } });
        try {
            const ide = await openIde(page, app, ws);
            expect(await generate(page, 'digital')).toBe('ok');
            await expect(tid(page, 'home-example-digital-waveform')).toBeDisabled();
            await expect(tid(page, 'home-example-digital-nosurfer')).toContainText('npm run plugins');
            await expect(ide.mainTabs().filter({ hasText: 'core.sv' })).toBeVisible();
        } finally {
            await app.stop();
        }
    });
