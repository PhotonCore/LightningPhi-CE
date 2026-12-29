import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { Page } from '@playwright/test';
import { CORE_DIR, SIEPIC_PYTHON } from '../support/env';
import { covers, expect, test, useSharedIde } from '../support/fixtures';

/**
 * LightningPDS "Chip frame" with the real floorplan tool (pic/common/floorplan.py, gdsfactory + the SiEPIC EBeam library): the frame and the grating
 * coupler pitch of the written GDS are re-read from the file by the tool's own `check` command (independent of floorplan/<chip>.json), and a device
 * outside the frame is refused by the tool itself. The stub suite (pds-chip-frame.spec.ts) covers the form; this one proves the numbers.
 * Runs when the core tree carries the tool (the CE export does) and the EBeam library is mounted (EPDA_SIEPIC_PDK_DIR, default /pdk/siepic-ebeam, installed by the
 * user: it is never part of the export); otherwise it skips.
 */
const TOOL = path.join(CORE_DIR, 'pic', 'common', 'floorplan.py');
const EBEAM = process.env.EPDA_SIEPIC_PDK_DIR ?? '/pdk/siepic-ebeam';

test.describe('LightningPDS: Chip frame with the real floorplan tool', () => {
    test.skip(!fs.existsSync(TOOL) || !fs.existsSync(path.join(EBEAM, 'gds')), 'needs pic/common/floorplan.py in the core tree and the SiEPIC EBeam library (EPDA_SIEPIC_PDK_DIR)');
    const getIde = useSharedIde({});
    const panel = (page: Page) => page.locator('#theia-main-content-panel .lf-pds-floorplan:visible');
    const field = (page: Page, name: string) => panel(page).locator(`input[data-field="${name}"]`);

    test('placement + GC array: the written GDS holds a 605 × 410 µm frame and GCs at the profile pitch (re-read from the file); a device outside the frame is refused',
        { annotation: covers('view:pds') }, async ({}, testInfo) => {
            test.setTimeout(240_000);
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
            await expect(checks).toHaveAttribute('data-ok', 'true', { timeout: 180_000 });
            await expect(checks).toContainText('checks passed');

            const saved = path.join(ide.workspace, 'floorplan', 'chip1.json');
            const doc = JSON.parse(fs.readFileSync(saved, 'utf8'));
            expect(doc.frame.size_um).toEqual([605, 410]);
            expect(doc.gc_array.pitch_um).toBe(127);
            const ys = doc.gc_array.positions_um.map((p: number[]) => p[1]);
            expect(ys.length).toBeGreaterThanOrEqual(2);
            expect(ys[1] - ys[0]).toBe(127);
            // The GDS itself, not the json: the tool's check command reads the frame layer and the GC instances back from the file
            const gds = path.join(ide.workspace, 'floorplan', 'chip1.gds');
            const read = spawnSync(SIEPIC_PYTHON, [TOOL, 'check', gds, '--pdk', 'siepic-ebeam'], { encoding: 'utf8' });
            expect(read.status, read.stderr).toBe(0);
            expect(JSON.parse(read.stdout)).toMatchObject({ ok: true, violations: [] });

            // Counter-example: outside the frame; the tool refuses and the saved floorplan is untouched
            const before = fs.readFileSync(saved, 'utf8');
            await field(page, 'devices[0].x_um').fill('800');
            await build.click();
            await expect(checks).toHaveAttribute('data-ok', 'false', { timeout: 180_000 });
            await expect(checks.locator('li').first()).toBeVisible();
            expect(fs.readFileSync(saved, 'utf8')).toBe(before);
            await testInfo.attach('chip-frame-real', { body: await panel(page).screenshot(), contentType: 'image/png' });
        });
});
