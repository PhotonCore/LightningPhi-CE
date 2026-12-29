import * as fs from 'fs';
import * as path from 'path';
import { covers, expect, test } from '../support/fixtures';
import { ExampleId, card, generate, runFile, runFileExists, runIdOf, tid } from '../support/home';

test.describe('Home: examples', () => {
    test('Home shows the create card, three one-line examples, the recent workspaces and the flow diagram',
        { annotation: covers('home:create', 'home:example-digital', 'home:example-optical', 'home:example-analog', 'home:recent', 'home:flow-lightningagent', 'home:flow-lightningpds', 'home:flow-pic-downstream', 'home:flow-eic-simulation', 'home:flow-eic-implementation') },
        async ({ ide, page }) => {
            await expect(page.locator('.lf-home-create .lf-home-h')).toHaveText('Create new design');
            for (const id of ['digital', 'optical', 'analog'] as ExampleId[]) {
                await expect(card(page, id)).toBeVisible();
                await expect(tid(page, `home-example-${id}-generate`)).toBeEnabled();
                // A plain one-line link inside the examples panel (same `.lf-home-card` as the other two panels), no Generate button
                await expect(card(page, id).locator('xpath=ancestor::*[contains(@class,"lf-home-card")]')).toHaveClass(/lf-home-examples/);
            }
            await expect(page.getByRole('button', { name: 'Generate', exact: true })).toHaveCount(0);
            await expect(page.getByRole('button', { name: 'Digital · stagger sequencer' })).toBeVisible();
            await expect(page.getByRole('button', { name: 'Optical · microring resonator' })).toBeVisible();
            await expect(page.getByRole('button', { name: 'Analog · amplifier' })).toBeVisible();
            await expect(page.locator('.lf-home-examples .lf-home-h')).toHaveText('Try an example');
            // The examples sit directly under the create card, before the recent workspaces
            const order = await page.locator('.lf-home-left > section').evaluateAll(els => els.map(e => e.className.split(' ').find(c => /^lf-home-(create|examples|recent)$/.test(c))));
            expect(order).toEqual(['lf-home-create', 'lf-home-examples', 'lf-home-recent']);
            // What the example generates and its parameters are in the hover text
            await expect(tid(page, 'home-example-optical-generate')).toHaveAttribute('title', /r_um = 10, g_um = 0\.2/);
            await expect(card(page, 'digital')).toContainText('stagger sequencer');
            await expect(card(page, 'optical')).toContainText('microring resonator');
            await expect(card(page, 'analog')).toContainText('amplifier');
            await expect(page.locator('.lf-home-recent-item.lf-current')).toContainText('current');
            await expect(page.locator('.lf-home-dot')).toHaveCount(5);
        });

    test('Home flow diagram controls step through the five modules',
        { annotation: covers('home:flow-control-next', 'home:flow-control-previous', 'home:flow-control-play', 'home:flow-control-replay') },
        async ({ ide, page }) => {
            const step = page.locator('.lf-home-desc-step').first();
            const on = page.locator('.lf-home-dot.lf-on');
            const button = (name: string) => page.getByRole('button', { name, exact: true });
            // The diagram plays by itself: Pause stops it, Play resumes it
            await button('Pause').click();
            await expect(button('Play')).toBeVisible();
            // Replay starts from the first module and plays again; pause it so the steps below do not move on their own
            await button('Replay').click();
            await button('Pause').click();
            await expect(on).toHaveAttribute('title', 'LightningAgent™');
            await button('Next').click();
            await expect(on).toHaveAttribute('title', 'LightningPDS™');
            await button('Next').click();
            await expect(on).toHaveAttribute('title', 'PIC Downstream');
            await button('Previous').click();
            await expect(on).toHaveAttribute('title', 'LightningPDS™');
            await expect(step).toContainText('/ 5');
            await button('Play').click();
            await expect(button('Pause')).toBeVisible();
        });

    test('Digital: the example runs the sequencer, writes its files and draws the block diagram in Schematic',
        { annotation: covers('stage:sequencer', 'view:schematic') },
        async ({ ide, page }) => {
            test.slow();
            const generating = generate(page, 'digital');
            await expect(tid(page, 'home-example-digital-status')).toContainText(/Preparing|Running stage sequencer/);
            expect(await generating).toBe('ok');
            const run = await runIdOf(page, 'digital');
            for (const f of ['sequencer/export/core.sv', 'sequencer/report/report.json', 'sequencer/stage.json', 'sequencer/rtl/stagger_seq.vcd']) {
                expect(runFileExists(ide.workspace, run, f), f).toBe(true);
            }
            await expect(tid(page, 'home-example-digital-summary')).toContainText('constraints_met: true');
            await expect(ide.mainTabs().filter({ hasText: 'core.sv' })).toBeVisible();
            const canvas = page.locator('.lf-schematic-layout:visible svg.lf-schematic-canvas');
            await expect(canvas).toBeVisible({ timeout: 60_000 });
            await expect.poll(() => canvas.locator('path.lf-sch-edge').count()).toBeGreaterThan(0);
            await expect(page.locator('.lf-schematic-layout:visible .lf-schematic-error')).toHaveCount(0);
            const stage = JSON.parse(fs.readFileSync(runFile(ide.workspace, run, 'sequencer/stage.json'), 'utf8'));
            expect(stage.status).toBe('ok');
        });

    test('Optical: clicking the example writes ring.gds and opens it in Layout; Verify and simulate runs the four siepic stages',
        { annotation: covers('stage:example_ring', 'stage:siepic_drc', 'stage:siepic_verify', 'stage:siepic_netlist', 'stage:siepic_sim', 'view:layout') },
        async ({ ide, page }) => {
            test.slow();
            expect(await generate(page, 'optical')).toBe('ok');
            const run = await runIdOf(page, 'optical');
            expect(runFileExists(ide.workspace, run, 'example_ring/ring.gds')).toBe(true);
            await expect(ide.mainTabs().filter({ hasText: 'ring.gds' })).toBeVisible({ timeout: 60_000 });
            // LightningPDS has something to show for the example: a ring_single device with the example's radius and gap, not the empty state
            const task = path.join(ide.workspace, 'pic', 'devices', 'example_ring', 'task.json');
            await expect.poll(() => fs.existsSync(task)).toBe(true);
            expect(JSON.parse(fs.readFileSync(task, 'utf8'))).toMatchObject({ method: 'parametric', template: 'ring_single', params: { radius: 10, gap: 0.2 } });
            await ide.openView('pds');
            await expect(ide.sidePanel().locator('.lf-row-item:visible', { hasText: /^\s*example_ring/ }).first()).toBeVisible();
            await expect(ide.sidePanel()).not.toContainText('No PIC spec yet');
            await ide.sidePanel().locator('.lf-row-item:visible', { hasText: /^\s*example_ring/ }).first().click();
            const radius = page.locator('#theia-main-content-panel .lf-pds-page:visible tr', { has: page.locator('td.lf-code', { hasText: /^radius$/ }) });
            await expect(radius.locator('input')).toHaveValue('10');
            await ide.openView('home');
            await tid(page, 'home-example-optical-verify').click();
            await expect(tid(page, 'home-example-optical-verify-steps')).toBeAttached();
            await tid(page, 'home-example-optical-verify-done').or(tid(page, 'home-example-optical-verify-error')).waitFor({ state: 'attached', timeout: 360_000 });
            await expect(tid(page, 'home-example-optical-verify-error')).toHaveCount(0);
            for (const f of ['siepic_drc/drc.json', 'siepic_verify/verify.json', 'siepic_netlist/netlist.spi', 'siepic_netlist/netlist.json', 'siepic_sim/sparams.json']) {
                expect(runFileExists(ide.workspace, run, f), f).toBe(true);
            }
            await expect(ide.mainTabs().filter({ hasText: /^Run/ })).toBeVisible({ timeout: 30_000 });
        });

    test('Analog: the example simulates the amplifier with ngspice and shows verdict, gain and bandwidth',
        { annotation: covers('stage:amplifier') },
        async ({ ide, page }) => {
            test.slow();
            expect(await generate(page, 'analog')).toBe('ok');
            const run = await runIdOf(page, 'analog');
            for (const f of ['amplifier/amp.cir', 'amplifier/report.json', 'amplifier/sim.log', 'amplifier/ac.dat', 'amplifier/stage.json']) {
                expect(runFileExists(ide.workspace, run, f), f).toBe(true);
            }
            await expect(tid(page, 'home-example-analog-summary')).toHaveText(/verdict: \w+ · gain: [\d.-]+ dB · bandwidth: [\d.]+ MHz/);
            await expect(ide.mainTabs().filter({ hasText: 'amp.cir' })).toBeVisible({ timeout: 60_000 });
        });
});
