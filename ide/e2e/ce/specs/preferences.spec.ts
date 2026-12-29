import { covers, expect, test, useSharedIde } from '../support/fixtures';

/** The LightningPhi settings in the Settings editor: exactly the CE set, each with a title and a description. */
const PREFS = [
    'lightningflow.agent.knowledge', 'lightningflow.ai.defaultModel', 'lightningflow.ai.endpoints', 'lightningflow.git.identity', 'lightningflow.layout.largeFileMb',
];
/** Registered but hidden in the CE: the session workspaces need an accel-dse repository (scripts/common/session.py), which the CE does not have. */
const HIDDEN_PREFS = ['lightningflow.session.continueInNewWorkspace', 'lightningflow.session.defaultTarget'];

test.describe('Preferences', () => {
    const getIde = useSharedIde();

    test('the Settings editor lists exactly the CE lightningflow.* settings, each with a title and a description',
        { annotation: covers(...PREFS.map(p => `pref:${p}`)) }, async () => {
            const { page } = getIde();
            await page.locator('.lf-header-workspace').click();
            await page.keyboard.press('Control+Comma');
            const search = page.locator('.settings-search-input');
            await expect(search).toBeVisible();
            await search.fill('lightningflow');
            await expect(page.locator('[data-pref-id="lightningflow.ai.endpoints"]')).toBeVisible();
            const ids = (await page.locator('[data-pref-id]').evaluateAll(els => els.map(e => e.getAttribute('data-pref-id') ?? '')))
                .filter(id => id.startsWith('lightningflow.'));
            expect([...new Set(ids)].sort()).toEqual(PREFS);
            // Internal state kept in a preference (the not-yet-saved git identity) is not offered for editing
            expect(ids).not.toContain('lightningflow.git.pendingIdentity');
            // The session-workspace settings (with their internal target domains such as epda) are not offered
            for (const id of HIDDEN_PREFS) {
                expect(ids, id).not.toContain(id);
            }
            for (const id of PREFS) {
                const node = page.locator(`[data-pref-id="${id}"]`).first();
                // A title line ("Lightningflow › Ai: Endpoints") and a non-empty description under it
                const text = (await node.innerText()).trim();
                expect(text.split('\n').filter(Boolean).length, id).toBeGreaterThanOrEqual(2);
                expect(text, id).toMatch(/^Lightningflow/i);
            }
            // The user / workspace scope tabs are there; AI settings are user-scoped
            await expect(page.getByText('Workspace', { exact: true }).first()).toBeVisible();
        });
});
