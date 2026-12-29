import * as fs from 'fs';
import * as path from 'path';
import { Page } from '@playwright/test';
import { FIXTURES } from '../support/env';
import { covers, expect, test, useSharedIde } from '../support/fixtures';

/**
 * LightningPDS "Chip frame" tab (photonic minimal floorplan). The frame size and the grating coupler pitch come from the PDK layout profile;
 * the placement checks run in the floorplan tool. This suite swaps in scripts-free stub (pic/common/floorplan.py in the workspace, same command line
 * and exit codes) so it does not need the SiEPIC library; the real tool is covered by the design repository tests.
 */
test.describe('LightningPDS: Chip frame', () => {
    const getIde = useSharedIde({ 'pic/common/floorplan.py': fs.readFileSync(path.join(FIXTURES, 'floorplan', 'floorplan_stub.py')) });
    const panel = (page: Page) => page.locator('#theia-main-content-panel .lf-pds-floorplan:visible');
    const row = (page: Page, i: number) => panel(page).locator(`tr[data-row="${i}"]`);
    const field = (page: Page, name: string) => panel(page).locator(`input[data-field="${name}"]`);

    test('frame and pitch come from the profile; place a device and a GC array, build, then a device outside the frame is reported and nothing is written',
        { annotation: covers('view:pds') }, async ({}, testInfo) => {
            const ide = getIde();
            const { page } = ide;
            await ide.openView('pds');
            await ide.mainTabs().filter({ hasText: 'Chip frame' }).click();
            await expect(panel(page)).toContainText('605 × 410 µm');
            await expect(panel(page)).toContainText('grating coupler pitch 127 µm');

            await panel(page).getByRole('button', { name: 'Add device' }).click();
            await field(page, 'devices[0].cell').fill('ebeam_y_1550');
            await field(page, 'devices[0].x_um').fill('200');
            await field(page, 'devices[0].y_um').fill('100');
            const build = panel(page).locator('[data-action="build"]');
            await build.click();
            const checks = panel(page).locator('[data-role="checks"]');
            await expect(checks).toHaveAttribute('data-ok', 'true');
            await expect(checks).toContainText('checks passed');
            await expect(panel(page).locator('[data-role="preview"] circle')).toHaveCount(2);
            const saved = path.join(ide.workspace, 'floorplan', 'chip1.json');
            expect(JSON.parse(fs.readFileSync(saved, 'utf8')).gc_array.positions_um).toEqual([[60, 40], [60, 167]]);

            // Editing marks the result stale until it is built again
            await field(page, 'devices[0].x_um').fill('230');
            await expect(panel(page).locator('[data-status="stale"]')).toBeVisible();

            // An off-grid value is flagged on the field and blocks the build
            await field(page, 'devices[0].x_um').fill('230.003');
            await expect(build).toBeDisabled();
            await expect(panel(page).locator('[data-role="hints"]')).toContainText('Not on the 0.005 µm grid');

            // Counter-example: outside the frame is reported by the tool, the saved floorplan stays as it was
            await field(page, 'devices[0].x_um').fill('800');
            await build.click();
            await expect(panel(page).locator('[data-role="checks"] li[data-code="out_of_frame"]')).toContainText('dev1 is outside the chip frame');
            expect(JSON.parse(fs.readFileSync(saved, 'utf8')).placements[0].x_um).toBe(200);
            await testInfo.attach('chip-frame', { body: await panel(page).screenshot(), contentType: 'image/png' });

            // Build anyway writes it, with the violation recorded
            await panel(page).locator('[data-action="build-anyway"]').click();
            await expect.poll(() => JSON.parse(fs.readFileSync(saved, 'utf8')).checks.ok).toBe(false);
            await expect(panel(page).locator('[data-action="open-layout"]')).toBeVisible();
        });

    test('the saved floorplan is restored when the tab is opened again',
        { annotation: covers('view:pds') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await ide.openView('pds');
            await ide.mainTabs().filter({ hasText: 'Chip frame' }).click();
            await expect(field(page, 'devices[0].x_um')).toHaveValue('800');
            await expect(row(page, 0).locator('select')).toHaveValue('0');
        });
});
