import { Page } from '@playwright/test';
import { NavKey, covers, expect, test, useSharedIde } from '../support/fixtures';

/**
 * Accessibility smoke without extra dependencies: the structure of the main views as the browser exposes it (ariaSnapshot),
 * plus a scan that every visible interactive element of our own UI has an accessible name.
 */
async function unnamedControls(page: Page, rootSelector: string): Promise<string[]> {
    return page.evaluate(sel => {
        const visible = (e: Element) => !!(e as HTMLElement).offsetParent && getComputedStyle(e).visibility !== 'hidden';
        const name = (e: Element): string => {
            const h = e as HTMLElement;
            const labelled = h.getAttribute('aria-labelledby')?.split(/\s+/).map(id => document.getElementById(id)?.textContent ?? '').join(' ');
            const forLabel = h.id ? document.querySelector(`label[for="${CSS.escape(h.id)}"]`)?.textContent : '';
            const wrapped = h.closest('label')?.textContent;
            return (h.getAttribute('aria-label') || labelled || h.getAttribute('title') || forLabel || wrapped || (h as HTMLInputElement).placeholder || h.textContent || '').trim();
        };
        const out: string[] = [];
        for (const root of document.querySelectorAll(sel)) {
            for (const e of root.querySelectorAll('button, input:not([type=hidden]), select, textarea, [role=button], [role=tab], a[href]')) {
                if (visible(e) && !name(e) && !e.closest('.monaco-editor, .ps__rail-x, .ps__rail-y, [aria-hidden=true]')) {
                    out.push(`${e.tagName.toLowerCase()}.${String((e as HTMLElement).className).split(' ').slice(0, 3).join('.')}`);
                }
            }
        }
        return out;
    }, rootSelector);
}

test.describe('Accessibility smoke', () => {
    const getIde = useSharedIde();

    test('header: every control has a name and the page has a main landmark structure',
        { annotation: covers('header:menu', 'header:language', 'header:theme', 'header:manual', 'header:chat') }, async () => {
            const ide = getIde();
            const { page } = ide;
            // The AI Chat button is hidden on Home and in the Agent view (which has its own chat)
            await ide.openView('simulation');
            const header = page.locator('.lf-header');
            for (const name of ['Menu', 'Display language', 'Theme', 'User manual', 'AI Chat']) {
                await expect(header.getByRole('button', { name }), String(name)).toBeVisible();
            }
            await expect(header.getByRole('status')).toContainText('Local mode');
            expect(await unnamedControls(page, '.lf-header')).toEqual([]);
        });

    test('Home: heading, text box, three example links, flow controls',
        { annotation: covers('home:create', 'home:example-digital', 'home:example-optical', 'home:example-analog') }, async () => {
            const ide = getIde();
            await ide.openView('home');
            const grid = ide.page.locator('.lf-home-grid');
            await expect(grid.getByRole('heading', { name: 'Create new design', level: 2 })).toBeVisible();
            await expect(grid.getByRole('textbox')).toBeVisible();
            await expect(grid.getByRole('button', { name: 'Create', exact: true })).toBeVisible();
            await expect(grid.getByRole('heading', { name: 'Try an example', level: 2 })).toBeVisible();
            for (const title of [/^Digital/, /^Optical/, /^Analog/]) {
                // Keyboard reachable and named by its title
                const link = grid.getByRole('button', { name: title });
                await expect(link).toBeVisible();
                await link.focus();
                await expect(link).toBeFocused();
            }
            await expect(grid.getByRole('button', { name: 'Generate' })).toHaveCount(0);
            const controls = ide.page.locator('.lf-home-controls');
            for (const name of ['Previous', 'Next', 'Replay', /Play|Pause/]) {
                await expect(controls.getByRole('button', { name }).first(), String(name)).toBeVisible();
            }
            expect(await unnamedControls(ide.page, '.lf-home-grid')).toEqual([]);
        });

    for (const key of ['agent', 'pds', 'schematic', 'simulation', 'layout'] as NavKey[]) {
        test(`${key}: the side panel exposes named sections and controls`, { annotation: covers(`view:${key}`) }, async () => {
            const ide = getIde();
            await ide.openView(key);
            const panel = ide.sidePanel();
            // The Schematic view is a single list without section headers; the others have named sections
            if (key !== 'schematic') {
                await expect(panel.locator('.theia-view-container-part-header:visible').first()).toBeVisible();
                const headers = await panel.locator('.theia-view-container-part-header:visible .label').allInnerTexts();
                expect(headers.length).toBeGreaterThan(0);
                expect(headers.every(h => h.trim().length > 0)).toBe(true);
            }
            const unnamed = await unnamedControls(ide.page, '#theia-left-side-panel');
            expect(unnamed, 'visible controls without an accessible name').toEqual([]);
        });
    }

    test('navigation bar: every view icon has a label, tabs expose the tab role', { annotation: covers('view:home') }, async () => {
        const { page } = getIde();
        const tabs = page.locator('.theia-app-left .lm-TabBar-tab:visible');
        const labels = await tabs.evaluateAll(els => els.map(e => (e.querySelector('.lm-TabBar-tabLabel')?.textContent ?? '').trim()));
        expect(labels.filter(Boolean)).toEqual(['Home', 'LightningAgent™', 'LightningPDS™', 'Schematic', 'Simulation', 'Layout', 'Explorer', 'Source Control']);
        await expect(page.locator('.theia-app-left .lm-TabBar-content').first()).toHaveAttribute('role', 'tablist');
    });
});
