import { covers, expect, test, useSharedIde } from '../support/fixtures';

/**
 * The requirements table and the Connected section of the CE agent view: nothing from the DSE edition (the workload field, the built-in
 * knowledge sources of the DSE repository) and nothing that is not in the language of the interface (the requirement key list carries
 * Chinese names for searching, which an English interface must not show).
 */
const SESSION = { schema: 1, name: 'ring', items: [], open: [] };

test.describe('LightningAgent: requirements table and connections without DSE leftovers', () => {
    const getIde = useSharedIde({ 'requirements/ring.req.json': JSON.stringify(SESSION) });

    test('the requirements page has no workload field; the key list of a group shows English names only and still finds keys by id',
        { annotation: covers('view:agent') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await ide.openView('agent');
            const header = ide.mainPanel().locator('.lf-req-header');
            // The only session is selected when the view opens; select it explicitly when it is not
            if (!await header.isVisible({ timeout: 10_000 }).catch(() => false)) {
                await ide.sidePanel().locator('.lf-row-item:visible', { hasText: 'ring' }).first().click({ force: true });
            }
            await expect(header).toBeVisible({ timeout: 30_000 });
            // The "workload" box is a field of the digital-accelerator exploration spec (LightningDSE)
            await expect(header.locator('.lf-req-workload')).toHaveCount(0);
            await expect(ide.mainPanel().locator('.lf-req-footer')).toHaveCount(0);
            // Photonic group: open the key list
            await ide.mainPanel().locator('[data-req-add="photonic"]').click();
            const picker = ide.mainPanel().locator('[data-req-picker="photonic"]');
            await expect(picker).toBeVisible();
            await expect(picker.locator('[data-req-key-option="wavelength_nm"]')).toBeVisible();
            const text = await picker.innerText();
            expect(text, 'the key list is in English').not.toMatch(/[\u3400-\u9fff]/);
            // The placeholder no longer promises Chinese names; searching by id works
            await expect(picker.locator('[data-req-picker-search]')).toHaveAttribute('placeholder', 'Search keys by name or id');
            await picker.locator('[data-req-picker-search]').fill('wavelength_nm');
            await expect(picker.locator('[data-req-key-option="wavelength_nm"]')).toBeVisible();
            await page.keyboard.press('Escape');
        });

    test('Connected: no built-in knowledge sources of the DSE repository; the setting starts empty',
        { annotation: covers('view:agent', 'pref:lightningflow.agent.knowledge') }, async () => {
            const ide = getIde();
            await ide.openView('agent');
            await expect(ide.sidePanel().locator('.theia-view-container-part-header', { hasText: /^Connected/ }).first()).toBeVisible();
            const side = await ide.sidePanel().innerText();
            for (const gone of ['dse-docs', 'workload-notes', 'DSE repository design documents', 'Workload READMEs']) {
                expect(side, gone).not.toContain(gone);
            }
        });
});
