import * as fs from 'fs';
import * as path from 'path';
import { FIXTURES } from '../support/env';
import { covers, expect, test, useSharedIde } from '../support/fixtures';

/**
 * The English interface says everything in English. The text that comes from the workspace files (the labels of the registered stages,
 * the contents of the user's own files) is the user's or the repository's and is not checked here; the views that show only the
 * interface's own text are. The "中" of the language button is the one label that is meant to be Chinese.
 */
const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
const SESSION = { schema: 1, name: 'ring', items: [], open: [] };

test.describe('English interface: no Chinese in the interface text', () => {
    const getIde = useSharedIde({
        'requirements/ring.req.json': JSON.stringify(SESSION),
        'ana/amp.sch': fs.readFileSync(path.join(FIXTURES, 'schematic', 'amp.sch')),
    });

    for (const view of ['home', 'agent', 'pds', 'schematic', 'layout'] as const) {
        test(`${view}: side panel and main area`, { annotation: covers(`view:${view}`) }, async () => {
            const ide = getIde();
            await ide.openView(view);
            await ide.page.waitForTimeout(2_000);
            const text = [await ide.sidePanel().innerText().catch(() => ''), await ide.mainPanel().innerText().catch(() => '')].join('\n');
            expect(text.match(new RegExp(CJK.source, 'g')) ?? [], `${view}: Chinese characters in the interface text`).toEqual([]);
        });
    }

    test('the requirement key list carries no Chinese either', { annotation: covers('view:agent') }, async () => {
        const ide = getIde();
        await ide.openView('agent');
        await ide.mainPanel().locator('[data-req-add="photonic"]').click({ timeout: 30_000 });
        const picker = ide.mainPanel().locator('[data-req-picker="photonic"]');
        await expect(picker).toBeVisible();
        expect(await picker.innerText()).not.toMatch(CJK);
        await ide.page.keyboard.press('Escape');
    });
});
