import * as fs from 'fs';
import * as path from 'path';
import { startApp } from '../support/app';
import { SCRATCH, makeWorkspace } from '../support/env';
import { allowConsole, covers, expect, openIde, test } from '../support/fixtures';
import { minimalGds, pathWithFakeKlayout } from '../support/tools';

/**
 * A DRC that cannot produce a result must say why and must not leave the old result standing.
 * The KLayout here is a stand-in (it reports version 0.28.16, the Ubuntu 24.04 package, and fails every rule deck like the real one does on the IHP
 * deck: `undefined local variable or method absolute`), so the test needs neither a PDK download nor a particular KLayout on the machine.
 */
const EMPTY_REPORT = '<?xml version="1.0" encoding="utf-8"?>\n<report-database><description/><original-file/><generator/><top-cell/><tags/><categories/><cells/><items/></report-database>\n';
const CHIPS = { schema: 1, chips: [
    { name: 'afe', kind: 'analog', pdk: 'ihp-sg13g2', paths: ['ihp/**'] },
    { name: 'eic', kind: 'digital', pdk: 'sky130A', paths: ['sky/**'] },
] };

test.describe('Layout: a failed DRC reports the reason and drops the earlier result', () => {
    test.beforeEach(({}, testInfo) => allowConsole(testInfo, /Cannot convert undefined or null to object/, 'kweb viewer.js addAccordion (third party)'));

    test('IHP deck on KLayout 0.28.16: "too old" with both versions, the deck is not run; sky130A deck error: KLayout\'s own message; no ✓ DRC afterwards',
        { annotation: covers('view:layout') }, async ({ page }) => {
            test.slow();
            const ws = makeWorkspace(SCRATCH, 'drcfail');
            const pdkRoot = path.join(SCRATCH, 'drcfail-pdks');
            for (const [pdk, deck] of [['ihp-sg13g2', 'libs.tech/klayout/tech/drc/ihp-sg13g2.drc'], ['sky130A', 'libs.tech/klayout/macros/run_drc_full.lydrc']]) {
                fs.mkdirSync(path.dirname(path.join(pdkRoot, pdk, deck)), { recursive: true });
                fs.writeFileSync(path.join(pdkRoot, pdk, deck), '# stand-in deck\n');
            }
            fs.writeFileSync(path.join(ws, 'chips.json'), JSON.stringify(CHIPS, null, 2));
            for (const [dir, name] of [['ihp', 'afe'], ['sky', 'eic']]) {
                fs.mkdirSync(path.join(ws, dir), { recursive: true });
                fs.writeFileSync(path.join(ws, dir, `${name}.gds`), minimalGds());
                // A clean report from an earlier run: the row shows ✓ DRC until a new check replaces it
                fs.writeFileSync(path.join(ws, dir, `${name}.drc.lyrdb`), EMPTY_REPORT);
            }
            const klayout = pathWithFakeKlayout('drcfail', '0.28.16', "ERROR: In deck: undefined local variable or method `absolute' for DRCEngine");
            const app = await startApp({ name: 'drcfail', workspace: ws, env: { PATH: klayout.path, PDK_ROOT: pdkRoot } });
            try {
                const ide = await openIde(page, app, ws);
                await ide.openView('layout');
                const row = (name: string) => ide.sidePanel().locator('.lf-row-item:visible', { hasText: name }).first();
                const toasts = page.locator('.theia-notification-list-item');
                await expect(row('afe.gds')).toContainText('✓ DRC', { timeout: 60_000 });
                await expect(row('eic.gds')).toContainText('✓ DRC');

                // IHP: the installed KLayout is older than the deck needs
                await row('afe.gds').hover();
                await row('afe.gds').locator('[title="Run DRC (ihp-sg13g2)"]').click();
                const tooOld = toasts.filter({ hasText: 'is too old' }).first();
                await expect(tooOld).toBeVisible({ timeout: 60_000 });
                await expect(tooOld).toContainText('KLayout 0.28.16 is too old to run the DRC rules of ihp-sg13g2');
                await expect(tooOld).toContainText('0.30.5 or newer');
                await expect(row('afe.gds')).not.toContainText('✓ DRC');
                expect(fs.existsSync(path.join(ws, 'ihp', 'afe.drc.lyrdb')), 'the old report is gone').toBe(false);
                expect(klayout.calls().filter(c => /-r /.test(c)), 'the deck was not run').toEqual([]);

                // sky130A: the deck itself fails; the message is KLayout's, and the half-written report is not kept
                await row('eic.gds').hover();
                await row('eic.gds').locator('[title="Run DRC (sky130A)"]').click();
                const failed = toasts.filter({ hasText: 'KLayout DRC failed' }).first();
                await expect(failed).toBeVisible({ timeout: 60_000 });
                await expect(failed).toContainText("ERROR: In deck: undefined local variable or method `absolute'");
                await expect(failed).not.toContainText('is too old');
                await expect(row('eic.gds')).not.toContainText('✓ DRC');
                expect(fs.existsSync(path.join(ws, 'sky', 'eic.drc.lyrdb'))).toBe(false);
                expect(klayout.calls().filter(c => /-r /.test(c))).toHaveLength(1);
            } finally {
                await app.stop();
            }
        });
});
