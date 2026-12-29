import * as fs from 'fs';
import * as path from 'path';
import { FIXTURES } from '../support/env';
import { covers, expect, test, useSharedIde } from '../support/fixtures';

/** SPICE testbench runs, the other kinds in the launch dialog, and the empty sections of the Simulation view. */
test.describe('Simulation: SPICE testbench, launch dialog and sections', () => {
    const getIde = useSharedIde({ 'tb/rc_lowpass.cir': fs.readFileSync(path.join(FIXTURES, 'spice', 'rc_lowpass.cir')) });
    const section = (page: import('@playwright/test').Page, name: string) =>
        page.locator('#theia-left-side-panel .theia-view-container-part-header', { hasText: new RegExp(`^${name}`) }).first();

    test('sections: Testbenches lists the .cir with an analysis; Test Suites and Flow explain what is missing',
        { annotation: covers('toolbar:simulation/test-suites/refresh', 'view:simulation') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await ide.openView('simulation');
            await expect(ide.sidePanel()).toContainText('No simulation runs in out/runs/ yet');
            await expect(ide.sidePanel()).toContainText('No test suites in this workspace.');
            // The RTL-test wording belongs to the DSE edition: the CE never mentions RTL tests or test/RTL/ here
            await expect(ide.sidePanel()).not.toContainText(/RTL tests are not supported|test\/RTL/);
            for (const name of ['Testbenches', 'Flow']) {
                if (await section(page, name).locator('.theia-ExpansionToggle.theia-mod-collapsed').count()) {
                    await section(page, name).click();
                }
            }
            await expect(ide.sidePanel().locator('.lf-row-item:visible', { hasText: 'rc_lowpass.cir' }).first()).toContainText('no PDK');
            await expect(ide.sidePanel()).toContainText('No flow scripts');
        });

    test('toolchain section reports the photonics packages with their versions',
        { annotation: covers('toolbar:simulation/toolchain/refresh') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await ide.openView('simulation');
            if (await section(page, 'Toolchain').locator('.theia-ExpansionToggle.theia-mod-collapsed').count()) {
                await section(page, 'Toolchain').click();
            }
            // gdsfactory is the package the CE installs and it is reported with its version. The other photonics packages
            // (sax, simphony, femwell, piel) are listed too; a clean CE install does not have them and the row says why.
            const row = (pkg: string) => ide.sidePanel().locator('.lf-row-item:visible', { hasText: pkg }).first();
            await expect(row('gdsfactory')).toContainText(/9\.\d+\.\d+/, { timeout: 60_000 });
            for (const pkg of ['sax', 'simphony', 'femwell', 'piel']) {
                await expect(row(pkg)).toContainText(/\d+\.\d+|failed/, { timeout: 60_000 });
            }
        });

    test('launch dialog: no Network run (a DSE feature), Stage run needs a name, SPICE testbench lists the repository testbenches and the PDK it would use',
        { annotation: covers('command:lightningphi-run-simulation') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await ide.runCommand('LightningPhi™: Run Simulation…');
            const dlg = page.locator('.dialogBlock');
            // The three kinds of the CE; "Network (tiers 1–5)" runs design points of the DSE repository and is not offered
            await expect(dlg.locator('.lf-seg button')).toHaveText(['SPICE testbench', 'Stage run']);
            await expect(dlg.getByRole('button', { name: /Network/ })).toHaveCount(0);
            await expect(dlg).not.toContainText(/design points|tiers/);
            // It opens on the SPICE testbench kind, which has something to run here
            await expect(dlg.getByRole('button', { name: 'Run', exact: true })).toBeEnabled();
            await dlg.getByRole('button', { name: 'Stage run' }).click();
            await expect(dlg.locator('.lf-sim-launch-body input')).toBeVisible();
            await dlg.getByRole('button', { name: 'SPICE testbench' }).click();
            await expect(dlg.locator('select option')).toHaveText(['tb/rc_lowpass.cir']);
            await expect(dlg).toContainText('none: the testbench is not under a chip in chips.json, so no PDK models are loaded');
            await dlg.getByRole('button', { name: 'Cancel' }).click();
            await expect(dlg).toBeHidden();
        });

    test('SPICE testbench: run, summary, log, artifacts and waveform',
        { annotation: covers('toolbar:simulation/runs/create', 'toolbar:simulation/waveforms/newSurferTab', 'view:simulation') }, async () => {
            test.slow();
            const ide = getIde();
            const { page } = ide;
            await ide.openView('simulation');
            await section(page, 'Runs').hover();
            await section(page, 'Runs').locator('xpath=..').locator('[id="lightningflow.pane.create"]').click();
            const dlg = page.locator('.dialogBlock');
            await dlg.getByRole('button', { name: 'SPICE testbench' }).click();
            await dlg.getByRole('button', { name: 'Run', exact: true }).click();
            const tab = ide.mainTabs().filter({ hasText: 'Run: rc_lowpass' });
            await expect(tab).toBeVisible();
            const body = page.locator('#theia-main-content-panel');
            await expect(body).toContainText('done', { timeout: 60_000 });
            await expect(body).toContainText('tb/rc_lowpass.cir');
            await expect(body).toContainText('No .meas statements in the testbench.');
            await expect(body).toContainText(/ngspice took [\d.]+ s/);
            const runs = fs.readdirSync(path.join(ide.workspace, 'out', 'runs')).filter(n => n.endsWith('spice-rc-lowpass'));
            expect(runs).toHaveLength(1);
            const runDir = path.join(ide.workspace, 'out', 'runs', runs[0]);
            // Log tab shows the ngspice output, Artifacts tab lists the written files
            await body.getByText(/^log$/i).click();
            await expect(body.locator('.lf-sim-log-text')).toContainText(/ngspice|Circuit|AC/i);
            await body.getByText(/^artifacts$/i).click();
            for (const f of ['spice/ngspice.log', 'spice/tb.spice', 'spice/run.sp', 'spice/out.vcd', 'spice/out.raw']) {
                await expect(body.locator('table'), f).toContainText(f);
                expect(fs.existsSync(path.join(runDir, f)), f).toBe(true);
            }
            // Open waveform loads the result in Surfer
            await body.getByText(/^summary$/i).click();
            await body.getByRole('button', { name: 'Open waveform' }).click();
            await expect(ide.mainTabs().filter({ hasText: 'out.vcd' })).toBeVisible();
            await expect.poll(() => page.frames().some(f => f.url().includes('/lightningflow/surfer/'))).toBe(true);
            const surfer = page.frames().find(f => f.url().includes('/lightningflow/surfer/'))!;
            await expect(surfer.locator('canvas').first()).toBeVisible();
        });
});
