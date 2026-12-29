import * as fs from 'fs';
import * as path from 'path';
import { Page } from '@playwright/test';
import { runSequencer, workspaceFiles } from '../support/pnr';
import { covers, expect, test, useSharedIde } from '../support/fixtures';
import { accept, createStageRun, dialog, field } from '../support/sim';

/**
 * Layout view, Floorplan section (digital): run the pnr parameter form only up to the floorplan, read the die / core numbers from floorplan.json,
 * and see the place & route result go out of date when the floorplan changes. The real tool needs a container runtime and the ORFS image, so the stage
 * command is swapped for scripts/e2e_pnr_stub.py (same command line, same files); the interface path (parameter form from the registry schema,
 * stage start, file reading) is the real one. The real run is covered by the design repository tests of `pnr --until floorplan`.
 */
const tid = (page: Page, id: string) => page.locator(`[data-testid="${id}"]:visible`);

/** The JSON of a file another process writes; undefined while it is missing, empty or incomplete, so that a poll asks again */
function readJson(file: string): any {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return undefined;
    }
}

const mtime = (file: string): number => fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;

/** Run floorplan with a utilization; returns the floorplan.json written by this run */
async function floorplanWith(page: Page, ws: string, run: string, utilization: number, previous?: string): Promise<{ die: { x1: number; y1: number }; floorplan_digest: string }> {
    const file = path.join(ws, 'out', 'runs', run, 'floorplan', 'floorplan.json');
    const before = mtime(file);
    await tid(page, 'floorplan-run-button').click();
    await field(page, 'utilization').locator('input').fill(String(utilization));
    await accept(page).click();
    await expect(dialog(page)).toBeHidden();
    // Written again (not the file of the previous run, which may hold the same parameters), and the panel is done with it
    await expect.poll(() => mtime(file) !== before && readJson(file)?.params.utilization, { timeout: 60_000 }).toBe(utilization);
    await expect(tid(page, 'floorplan-run-button')).toBeEnabled();
    if (previous) {
        await expect(tid(page, 'floorplan-result')).not.toHaveAttribute('data-digest', previous);
    }
    return readJson(file);
}

test.describe('Layout: Floorplan section (pnr --until floorplan)', () => {
    const getIde = useSharedIde(workspaceFiles('local-container'));

    test('utilization 40% → 30%: the die gets larger, the panel shows the numbers of floorplan.json, the same parameters give the same digest, the pnr result goes stale',
        { annotation: covers('view:layout', 'view:simulation') }, async ({}, testInfo) => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'fp');
            await runSequencer(page);

            await ide.openView('layout');
            await ide.sidePanel().locator('.theia-view-container-part-header', { hasText: /^Floorplan/ }).first().click();
            await tid(page, 'floorplan-run').selectOption(run);
            await expect(ide.sidePanel()).toContainText('No floorplan for this run yet');

            // The form is the pnr one (registry schema): its own labels and its own rules
            await tid(page, 'floorplan-run-button').click();
            await expect(field(page, 'utilization')).toContainText('Core utilization (%)');
            await expect(field(page, 'clock_period_ns')).toBeVisible();
            await field(page, 'utilization').locator('input').fill('40');
            await accept(page).click();
            await expect(dialog(page)).toBeHidden();
            const file = path.join(ide.workspace, 'out', 'runs', run, 'floorplan', 'floorplan.json');
            await expect.poll(() => readJson(file), { timeout: 60_000 }).toBeDefined();
            const at40 = readJson(file);
            // The panel shows the numbers of the file, not numbers of its own
            await expect(tid(page, 'floorplan-die')).toContainText(`${at40.die.x1} × ${at40.die.y1} µm`);
            await expect(tid(page, 'floorplan-util')).toHaveText('40%');
            await expect(tid(page, 'floorplan-sketch')).toBeVisible();
            // Only up to the floorplan: nothing of the full pnr exists
            expect(fs.existsSync(path.join(ide.workspace, 'out', 'runs', run, 'pnr', '6_final.gds'))).toBe(false);

            const at30 = await floorplanWith(page, ide.workspace, run, 30, at40.floorplan_digest);
            expect(at30.die.x1 * at30.die.y1).toBeGreaterThan(at40.die.x1 * at40.die.y1);
            await expect(tid(page, 'floorplan-die')).toContainText(`${at30.die.x1} × ${at30.die.y1} µm`);
            await expect(tid(page, 'floorplan-util')).toHaveText('30%');
            await testInfo.attach('floorplan-30', { body: await ide.sidePanel().screenshot(), contentType: 'image/png' });

            // Reproducible: the same parameters give the same file digest
            const again = await floorplanWith(page, ide.workspace, run, 30);
            expect(again.floorplan_digest).toBe(at30.floorplan_digest);

            // Continue to place → GDS: the full pnr stage runs from this floorplan and its result is current
            await tid(page, 'floorplan-continue').click();
            await expect(tid(page, 'floorplan-pnr-current')).toBeVisible({ timeout: 120_000 });
            await expect(tid(page, 'floorplan-open-gds')).toBeVisible();
            const pnrStage = JSON.parse(fs.readFileSync(path.join(ide.workspace, 'out', 'runs', run, 'pnr', 'stage.json'), 'utf8'));
            expect(pnrStage.metrics.floorplan_digest).toBe(at30.floorplan_digest);

            // A new floorplan (utilization 50) makes the pnr result out of date
            const at50 = await floorplanWith(page, ide.workspace, run, 50, at30.floorplan_digest);
            expect(at50.floorplan_digest).not.toBe(pnrStage.metrics.floorplan_digest);
            await expect(tid(page, 'floorplan-pnr-stale')).toContainText('out of date');
        });

    test('invalid parameters never start the tool: die area together with utilization is rejected in the form',
        { annotation: covers('view:layout') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await ide.openView('layout');
            await tid(page, 'floorplan-run-button').click();
            await field(page, 'utilization').locator('input').fill('50');
            await field(page, 'die_area').locator('input').fill('0 0 100 100');
            await field(page, 'core_area').locator('input').fill('5 5 95 95');
            await expect(accept(page)).toBeDisabled();
            await page.locator('.dialogControl .theia-button.secondary').click();
            await expect(dialog(page)).toBeHidden();
        });
});

test.describe('Layout: Floorplan section under the sidecar backend (no preview there)', () => {
    const getIde = useSharedIde(workspaceFiles('sidecar'));

    test('Run floorplan shows the reason the stage gave, not just the exit code',
        { annotation: covers('view:layout') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'fpside');
            await runSequencer(page);
            await ide.openView('layout');
            await ide.sidePanel().locator('.theia-view-container-part-header', { hasText: /^Floorplan/ }).first().click();
            await tid(page, 'floorplan-run').selectOption(run);
            await tid(page, 'floorplan-run-button').click();
            await accept(page).click();
            await expect(tid(page, 'floorplan-error')).toHaveText('--until needs the local-container backend (the sidecar does not keep the work tree between runs)', { timeout: 60_000 });
        });
});
