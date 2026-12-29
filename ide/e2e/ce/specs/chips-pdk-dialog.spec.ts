import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { startApp } from '../support/app';
import { SCRATCH, makeWorkspace } from '../support/env';
import { covers, expect, openIde, test } from '../support/fixtures';

/**
 * What the "Chips and PDK" dialog writes into chips.json in the CE: no parameter names of the DSE edition (`drv_variant` / `tia_variant` under
 * `process.allow`) and no personal data (`process.confirmed.by` is the neutral "user", not the Git user name of whoever happens to be signed in).
 */
test.describe('Chips and PDK dialog: what chips.json gets', () => {
    test('choosing IHP SG13G2 with a variant writes process.allow = {} and confirmed.by = "user", even when Git knows a user name',
        { annotation: covers('command:lightningphi-choose-chips-and-pdk') }, async ({ page }) => {
            test.slow();
            const ws = makeWorkspace(SCRATCH, 'pdkdialog');
            const pdkRoot = path.join(SCRATCH, 'pdkdialog-pdks');
            for (const id of ['ihp-sg13g2', 'sky130A']) {
                fs.mkdirSync(path.join(pdkRoot, id), { recursive: true });
            }
            fs.mkdirSync(path.join(ws, 'afe'), { recursive: true });
            fs.writeFileSync(path.join(ws, 'chips.json'), JSON.stringify({ schema: 1, chips: [{ name: 'afe', kind: 'analog', pdk: 'sky130A', paths: ['afe/**'] }] }, null, 2));
            // A Git identity that must not end up in chips.json
            execFileSync('git', ['init', '-q'], { cwd: ws });
            execFileSync('git', ['config', 'user.name', 'Alice Example'], { cwd: ws });
            execFileSync('git', ['config', 'user.email', 'alice@example.org'], { cwd: ws });
            const app = await startApp({ name: 'pdkdialog', workspace: ws, env: { PDK_ROOT: pdkRoot } });
            try {
                const ide = await openIde(page, app, ws);
                await ide.runCommand('LightningPhi™: Choose Chips and PDK…');
                const dialog = page.locator('.dialogBlock');
                const row = dialog.locator('[data-pdk-chip="afe"]');
                await expect(row).toBeVisible();
                await row.locator('[data-pdk-select="afe"]').selectOption('ihp-sg13g2');
                await row.locator('[data-pdk-variant="afe"]').selectOption('bicmos');
                await dialog.getByRole('button', { name: 'Apply' }).click();
                await expect(row.locator('[data-pdk-done]')).toBeVisible({ timeout: 30_000 });
                const text = fs.readFileSync(path.join(ws, 'chips.json'), 'utf8');
                const process = JSON.parse(text).chips[0].process;
                expect(process).toMatchObject({ pdk: 'ihp-sg13g2', variant: 'bicmos', allow: {}, confirmed: { by: 'user', rev: 0 } });
                expect(text).not.toMatch(/drv_variant|tia_variant/);
                expect(text).not.toContain('Alice Example');
                expect(text).not.toContain('alice@example.org');
                await dialog.locator('.closeButton').click();
            } finally {
                await app.stop();
            }
        });
});
