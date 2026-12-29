import * as fs from 'fs';
import * as path from 'path';
import { startApp } from '../support/app';
import { SCRATCH, makeWorkspace } from '../support/env';
import { covers, expect, openIde, test } from '../support/fixtures';
import { runSequencer, workspaceFiles } from '../support/pnr';
import { accept, createStageRun, expectStageState, field, stageRow, stageRun } from '../support/sim';

/**
 * Changing the PDK of the digital chip through "Choose Chips and PDK…" makes the pnr result stale (Simulation stage row, Timing section, Layout file list);
 * "Run again" starts the stage in a NEW run directory with the last parameters (editable) and leaves the old run alone.
 * Everything is the interface path: the PDK is chosen in the dialog (not written into chips.json by the test), the new parameter is typed into the Run again form.
 * The stage command is scripts/e2e_pnr_stub.py, which reads chips.json like the real stage (the process of the digital chip decides the PDK of the result).
 */
const CHIP = { name: 'top', kind: 'digital', pdk: 'sky130A', paths: ['top/**'] };
const readJson = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8'));
const stale = (page: import('@playwright/test').Page, where: string) => page.locator(`[data-testid="process-stale"][data-where="${where}"]:visible`);

test.describe('Changing the PDK: stale marks and Run again', () => {
    test('a PDK change marks the pnr result stale in the stage row, Timing and Layout; Run again makes a new run for the new PDK with a new clock period',
        { annotation: covers('view:simulation', 'view:layout', 'command:lightningphi-choose-chips-and-pdk') }, async ({ page }) => {
            test.slow();
            const ws = makeWorkspace(SCRATCH, 'procstale');
            const pdkRoot = path.join(SCRATCH, 'procstale-pdks');
            for (const id of ['ihp-sg13g2', 'sky130A']) {
                fs.mkdirSync(path.join(pdkRoot, id), { recursive: true });
            }
            for (const [rel, content] of Object.entries(workspaceFiles('local-container', 'ok'))) {
                fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
                fs.writeFileSync(path.join(ws, rel), content);
            }
            fs.mkdirSync(path.join(ws, 'top'), { recursive: true });
            fs.writeFileSync(path.join(ws, 'chips.json'), JSON.stringify({ schema: 1, chips: [CHIP] }, null, 2));
            const app = await startApp({ name: 'procstale', workspace: ws, env: { PDK_ROOT: pdkRoot }, settings: { 'lightningflow.layout.largeFileMb': 1 } });
            try {
                const ide = await openIde(page, app, ws);
                const run = await createStageRun(ide, 'stale1');
                await runSequencer(page);
                await stageRun(page, 'pnr').click();
                await field(page, 'clock_period_ns').locator('input').fill('10');
                await accept(page).click();
                await expectStageState(page, 'pnr', 'ready');
                const pnrDir = path.join(ws, 'out', 'runs', run, 'pnr');
                expect(readJson(path.join(pnrDir, 'pnr.json')).pdk).toBe('sky130hd');
                // Nothing changed yet: no mark anywhere, and the stage offers Run again
                await expect(stale(page, 'stage')).toHaveCount(0);
                await expect(stale(page, 'timing')).toHaveCount(0);
                await expect(stageRow(page, 'pnr').getByTestId('stage-run-again')).toBeVisible();

                // The PDK is changed in the dialog
                await ide.runCommand('LightningPhi™: Choose Chips and PDK…');
                const dialog = page.locator('.dialogBlock');
                const row = dialog.locator('[data-pdk-chip="top"]');
                await row.locator('[data-pdk-select="top"]').selectOption('ihp-sg13g2');
                await dialog.getByRole('button', { name: 'Apply' }).click();
                await expect(row.locator('[data-pdk-done]')).toBeVisible({ timeout: 30_000 });
                await dialog.locator('.closeButton').click();

                // The same text in the stage row and the Timing section, with the reason; the old result files are untouched
                for (const where of ['stage', 'timing']) {
                    await expect(stale(page, where), where).toContainText('Process changed — result is stale');
                    await expect(stale(page, where), where).toContainText('PDK sky130A → ihp-sg13g2');
                }
                expect(readJson(path.join(pnrDir, 'pnr.json')).pdk).toBe('sky130hd');
                await ide.openView('layout');
                await expect(stale(page, 'layout')).toContainText('Process changed — result is stale');
                await ide.openView('simulation');
                // Opening the Layout view must not leave another tab (a waveform) in front of the Run tab
                await ide.mainTabs().filter({ hasText: /^Run: .*stale1$/ }).click();

                // Run again: the form carries the last parameters; a new clock period; a new run directory
                await stageRow(page, 'pnr').getByTestId('stage-run-again').click();
                await expect(field(page, 'clock_period_ns').locator('input')).toHaveValue('10');
                await field(page, 'clock_period_ns').locator('input').fill('6');
                await accept(page).click();
                const again = (await ide.mainTabs().filter({ hasText: /^Run: .*stale1-again$/ }).innerText()).trim().replace(/^Run:\s*/, '');
                expect(again).not.toBe(run);
                await expectStageState(page, 'pnr', 'ready');
                const newDir = path.join(ws, 'out', 'runs', again, 'pnr');
                const fresh = readJson(path.join(newDir, 'pnr.json'));
                expect(fresh.pdk, 'the new result is for the new PDK').toBe('ihp-sg13g2');
                expect(fresh.period_ns).toBe(6);
                expect(readJson(path.join(newDir, 'sta.json')).pdk).toBe('ihp-sg13g2');
                // The sequencer result was carried over, the old run is exactly as it was
                expect(fs.existsSync(path.join(ws, 'out', 'runs', again, 'sequencer', 'stage.json'))).toBe(true);
                const old = readJson(path.join(pnrDir, 'pnr.json'));
                expect([old.pdk, old.period_ns]).toEqual(['sky130hd', 10]);
                // The mark is gone for the new result and the Timing follows the new period
                await expect(stale(page, 'stage')).toHaveCount(0);
                await expect(stale(page, 'timing')).toHaveCount(0);
                await expect(page.locator('[data-testid="timing-panel"]:visible').getByTestId('timing-params')).toContainText('Clock period: 6 ns');
                await expect(page.locator('[data-testid="timing-panel"]:visible').getByTestId('timing-params')).toContainText('PDK: ihp-sg13g2');
            } finally {
                await app.stop();
            }
        });
});
