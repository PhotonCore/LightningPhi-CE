import * as fs from 'fs';
import * as path from 'path';
import { Page } from '@playwright/test';
import { workspaceFiles, runSequencer } from '../support/pnr';
import { allowConsole, covers, expect, test, useSharedIde } from '../support/fixtures';
import { accept, createStageRun, dialog, expectStageState, field, stageRow, stageRun } from '../support/sim';

/**
 * Layout view and the Simulation stage list for the `pnr` stage (physical implementation, RTL -> final GDS).
 * The real stage needs a container runtime and the ORFS image, so this suite swaps in scripts/e2e_pnr_stub.py for its command;
 * everything else is the real interface path: the stage entry is the registry's own (parameter schema included), the stage runs through
 * the Run dialog, and the GDS / .lyp are opened by the Layout viewer (kweb). The real tool run is covered by the design-repository tests of the stage.
 */

const HINT = 'P&R is not available in this deployment. Run CE locally with Docker or Podman, or ask the operator to enable the P&R service.';
const kweb = (page: Page, file: string) => page.frames().find(f => f.url().includes('/lightningflow/layout/view') && decodeURIComponent(f.url()).includes(`/${file}`));
const openLayout = (page: Page) => stageRow(page, 'pnr').locator('[data-testid="stage-open-layout"]');

test.describe('Layout: the pnr stage with a P&R backend', () => {
    const getIde = useSharedIde(workspaceFiles('local-container'));
    test.beforeEach(({}, testInfo) => allowConsole(testInfo, /Cannot convert undefined or null to object/, 'kweb viewer.js addAccordion: typeof null === "object" on cell meta info (third party)'));

    test('the pnr entry lists its parameters from the registry schema, with English labels and descriptions',
        { annotation: covers('view:simulation') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'pnrform');
            // A new run starts with the photonic / analog stages; pnr (digital) follows the sequencer, so it is not listed before that
            await expect(stageRow(page, 'pnr')).toHaveCount(0);
            await runSequencer(page);
            await expect(stageRow(page, 'pnr')).toBeVisible();
            await expect(openLayout(page)).toHaveCount(0);
            await stageRun(page, 'pnr').click();
            for (const [p, label] of [['utilization', 'Core utilization (%)'], ['aspect_ratio', 'Aspect ratio'], ['core_margin_um', 'Core margin'], ['die_area', 'Die area'],
                ['core_area', 'Core area'], ['io_placement', 'IO placement'], ['clock_period_ns', 'Clock period (ns)'], ['clock_ports', 'Clock ports'], ['top', 'Top module']] as const) {
                await expect(field(page, p), p).toContainText(label);
            }
            // The description is the tooltip of the info icon next to the label
            await expect(field(page, 'utilization').locator('.lf-info-tip')).toHaveAttribute('title', /Target standard-cell utilization of the core area/);
            await expect(field(page, 'die_area').locator('.lf-info-tip')).toHaveAttribute('title', /Explicit die rectangle 'x0 y0 x1 y1' in µm/);
            // The registry's own rule: an explicit die and a utilization cannot be combined
            await field(page, 'utilization').locator('input').fill('50');
            await field(page, 'die_area').locator('input').fill('0 0 100 100');
            await field(page, 'core_area').locator('input').fill('5 5 95 95');
            await expect(dialog(page).locator('[data-testid="stage-params-error"]').first()).toBeVisible();
            await expect(accept(page)).toBeDisabled();
            await page.locator('.dialogControl .theia-button.secondary').click();
            await expect(dialog(page)).toBeHidden();
            expect(fs.existsSync(path.join(ide.workspace, 'out', 'runs', run, 'pnr'))).toBe(false);
        });

    test('after pnr finishes, Open in Layout opens its GDS with the .lyp next to it: layers have names and colours; a small file opens without a prompt',
        { annotation: covers('view:simulation', 'view:layout') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'pnrsmall');
            await runSequencer(page);
            await stageRun(page, 'pnr').click();
            await accept(page).click();
            await expectStageState(page, 'pnr', 'ready');
            const dir = path.join(ide.workspace, 'out', 'runs', run, 'pnr');
            expect(fs.existsSync(path.join(dir, '6_final.lyp'))).toBe(true);
            await expect(openLayout(page)).toHaveCount(1);
            await expect(openLayout(page)).toHaveText('Open in Layout');
            await openLayout(page).click();
            await expect(page.locator('.dialogBlock')).toHaveCount(0);
            await expect(ide.mainTabs().filter({ hasText: '6_final.gds' })).toBeVisible({ timeout: 60_000 });
            await expect.poll(() => !!kweb(page, `${run}/pnr/6_final.gds`)).toBe(true);
            // The file being viewed is in the GDS list on the left
            await expect(ide.sidePanel().locator('[id="lightningflow:layout-gds"]')).toContainText('6_final.gds');
            await expect(ide.sidePanel()).not.toContainText('No .gds');
            // The viewer was given the .lyp of the same name, and shows its layer names
            expect(decodeURIComponent(kweb(page, `${run}/pnr/6_final.gds`)!.url())).toContain(`${run}/pnr/6_final.lyp`);
            const frame = kweb(page, `${run}/pnr/6_final.gds`)!;
            for (const name of ['met1.drawing', 'li1.drawing']) {
                await expect(frame.getByText(new RegExp(name.replace('.', '\\.'))).first(), name).toBeVisible({ timeout: 60_000 });
            }
            await frame.getByText('Cells', { exact: true }).first().click();
            await expect(frame.getByText(/seq_top/).first()).toBeVisible();
        });

    test('a layout above the size setting asks first ("large layout, loading may take a while"); Cancel opens nothing, Open anyway opens it',
        { annotation: covers('view:simulation', 'view:layout') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'pnrbig');
            await runSequencer(page);
            await stageRun(page, 'pnr').click();
            await field(page, 'top').locator('input').fill('big_top');
            await accept(page).click();
            await expectStageState(page, 'pnr', 'ready');
            expect(fs.statSync(path.join(ide.workspace, 'out', 'runs', run, 'pnr', '6_final.gds')).size).toBeGreaterThan(1024 * 1024);
            // Other tests of this workspace left their own 6_final.gds tabs; this run's file is told apart by its path in the viewer frame
            const file = `${run}/pnr/6_final.gds`;
            expect(kweb(page, file)).toBeUndefined();
            await openLayout(page).click();
            const ask = page.locator('.dialogBlock').filter({ hasText: 'Large layout' });
            await expect(ask).toBeVisible();
            await expect(ask).toContainText('loading may take a while');
            await ask.getByRole('button', { name: 'Cancel' }).click();
            await expect(ask).toBeHidden();
            await page.waitForTimeout(1000);
            expect(kweb(page, file), 'Cancel opens nothing').toBeUndefined();
            // ... and does not switch the view either: the Run tab with the stage list is still in front
            await expect(openLayout(page)).toBeVisible();
            await openLayout(page).click();
            await ask.getByRole('button', { name: 'Open anyway' }).click();
            await expect.poll(() => !!kweb(page, file), { timeout: 60_000 }).toBe(true);
        });
});

test.describe('Layout: the pnr stage without a P&R backend (PNR_BACKEND = none)', () => {
    // env=slurm as in the real registry entry
    const getIde = useSharedIde(workspaceFiles('none', undefined, 'slurm'));

    test('Run shows the preflight hint as it is; the stage list and Layout offer no pnr result',
        { annotation: covers('view:simulation', 'view:layout') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'pnrnone');
            await runSequencer(page);
            await stageRun(page, 'pnr').click();
            await accept(page).click();
            await expect(stageRow(page, 'pnr')).toContainText(HINT, { timeout: 60_000 });
            await expect(stageRow(page, 'pnr').locator('.lf-run-stage-text')).toHaveText('failed');
            // "slurm" in the registry only means a batch backend can run it; nothing here runs on Slurm
            await expect(stageRow(page, 'pnr').locator('.lf-run-stage-label')).toHaveText('batch');
            // The whole reason is readable in a 1400 px wide window: it wraps instead of running off the right edge
            const size = page.viewportSize()!;
            await page.setViewportSize({ width: 1400, height: 900 });
            const reason = stageRow(page, 'pnr').locator('.lf-run-stage-reason');
            await expect.poll(() => reason.evaluate(el => {
                const body = el.closest('.lf-pds-body, .lf-simulation, .lf-sim-run') ?? document.documentElement;
                return Math.round(el.getBoundingClientRect().right - body.getBoundingClientRect().right);
            })).toBeLessThanOrEqual(0);
            await page.setViewportSize(size);
            await expect(openLayout(page)).toHaveCount(0);
            expect(fs.existsSync(path.join(ide.workspace, 'out', 'runs', run, 'pnr', '6_final.gds'))).toBe(false);
            await ide.openView('layout');
            await expect(ide.sidePanel()).toContainText('GDS');
            await expect(ide.sidePanel()).not.toContainText(`${run}/pnr`);
        });
});
