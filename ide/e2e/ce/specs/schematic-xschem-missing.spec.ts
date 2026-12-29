import * as fs from 'fs';
import * as path from 'path';
import { startApp } from '../support/app';
import { FIXTURES, SCRATCH, makeWorkspace } from '../support/env';
import { covers, expect, openIde, test } from '../support/fixtures';
import { pathWithout } from '../support/tools';

/**
 * Xschem schematics (.sch) are drawn by the xschem program, which the CE install does not include. The backend here runs with a PATH
 * that lacks xschem (whatever the machine has), and the view must say what is missing instead of staying blank.
 */
test('Xschem: a .sch opens in the Xschem viewer; without xschem installed the view says what is missing',
    { annotation: covers('view:schematic') }, async ({ page }) => {
        const ws = makeWorkspace(SCRATCH, 'noxschem');
        fs.mkdirSync(path.join(ws, 'ana'), { recursive: true });
        fs.copyFileSync(path.join(FIXTURES, 'schematic', 'amp.sch'), path.join(ws, 'ana', 'amp.sch'));
        const app = await startApp({ name: 'noxschem', workspace: ws, env: { PATH: pathWithout('xschem') } });
        try {
            const ide = await openIde(page, app, ws);
            await ide.openView('schematic');
            await expect(ide.sidePanel().locator('.lf-pane-section:visible', { hasText: /^Xschem Schematics/i }).first()).toBeVisible();
            await ide.sidePanel().locator('.lf-row-item:visible', { hasText: 'amp.sch' }).first().click();
            await expect(ide.mainTabs().filter({ hasText: 'amp.sch' })).toBeVisible();
            await expect(ide.mainPanel()).toContainText('Cannot run xschem on this machine: missing xschem (executable not found on PATH).', { timeout: 60_000 });
            await expect(ide.mainPanel().getByRole('button', { name: 'Fit' })).toBeVisible();
        } finally {
            await app.stop();
        }
    });
