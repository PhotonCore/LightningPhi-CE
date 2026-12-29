import { Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { Ide, NAV } from './fixtures';
import { CORE_DIR } from './env';

/**
 * Enumeration of the CE user-interface surface from a running application and from the stage registry.
 * Every item has a stable id ("view:simulation", "stage:sequencer", ...). surface.json is the committed result;
 * surface.spec.ts re-enumerates and fails on drift, coverage-guard.spec.ts requires every item to be named by a test's `covers(...)`.
 */
export interface SurfaceItem { id: string; kind: string; label: string }
export interface Surface { items: SurfaceItem[] }

const slug = (s: string) => s.trim().toLowerCase().replace(/[™®]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** Views of the left navigation bar (ViewRegistry plus the two Theia views kept in the bar). */
async function views(page: Page): Promise<SurfaceItem[]> {
    const tabs = await page.locator('.theia-app-left .lm-TabBar-tab').evaluateAll(els =>
        els.filter(e => e.id.startsWith('shell-tab-') && !e.id.endsWith('-hidden')).map(e => ({ id: e.id.replace('shell-tab-', ''), label: (e.querySelector('.lm-TabBar-tabLabel')?.textContent ?? '').trim() })));
    return tabs.map(t => ({ id: `view:${t.id.replace('lightningflow:', '').replace('-view-container', '')}`, kind: 'view', label: t.label }));
}

async function header(page: Page): Promise<SurfaceItem[]> {
    const names: Record<string, string> = { 'codicon-menu': 'menu', 'codicon-globe': 'language', 'codicon-color-mode': 'theme', 'codicon-question': 'manual', 'codicon-comment-discussion': 'chat' };
    const btns = await page.locator('.lf-header-button').evaluateAll(els => els.map(e => ({ icon: [...e.querySelectorAll('.codicon')].map(i => i.className).join(' '), title: (e as HTMLElement).title })));
    return btns.map(b => {
        const key = Object.keys(names).find(k => b.icon.includes(k));
        return { id: `header:${key ? names[key] : slug(b.title)}`, kind: 'header', label: b.title };
    });
}

/** Commands contributed by the CE extension: palette entries of the LightningPhi / LightningPDS categories and the view toggles. */
async function commands(ide: Ide, viewLabels: string[]): Promise<SurfaceItem[]> {
    const out = new Map<string, SurfaceItem>();
    for (const q of ['LightningPhi', 'LightningPDS']) {
        for (const l of await ide.paletteLabels(q)) {
            if (/^Lightning(Phi™|PDS):/.test(l)) {
                out.set(l, { id: `command:${slug(l)}`, kind: 'command', label: l });
            }
        }
    }
    for (const l of await ide.paletteLabels('View: Toggle')) {
        const m = /^View: Toggle (.+)$/.exec(l);
        if (m && viewLabels.includes(m[1])) {
            out.set(l, { id: `command:${slug(l)}`, kind: 'command', label: l });
        }
    }
    return [...out.values()];
}

/** Menu items of the hamburger menu that CE adds or curates: the view entries of View, the Surfer entry, the manual in Help. */
async function menus(page: Page, viewLabels: string[]): Promise<SurfaceItem[]> {
    const items: SurfaceItem[] = [];
    await page.locator('.lf-header-menu').click();
    const top = page.locator('.lm-Menu:visible').first();
    await top.waitFor();
    for (const [menu, wanted] of [['View', (l: string) => viewLabels.includes(l) || l === 'New Surfer Tab'], ['Help', (l: string) => l === 'Open User Manual']] as const) {
        await page.locator('.lm-Menu:visible .lm-Menu-item', { hasText: new RegExp(`^\\s*${menu}`) }).first().hover();
        await page.waitForTimeout(400);
        const labels = await page.locator('.lm-Menu:visible').last().locator('.lm-Menu-itemLabel').allInnerTexts();
        for (const l of labels.map(x => x.trim()).filter(wanted)) {
            items.push({ id: `menu:${slug(menu)}/${slug(l)}`, kind: 'menu', label: `${menu} > ${l}` });
        }
    }
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    return items;
}

/** Title-bar buttons of the sections of each of our views (visible on hover of the section header). */
async function toolbars(ide: Ide): Promise<SurfaceItem[]> {
    const { page } = ide;
    const items: SurfaceItem[] = [];
    for (const key of ['agent', 'pds', 'schematic', 'simulation', 'layout'] as const) {
        await ide.openView(key);
        const heads = page.locator('#theia-left-side-panel .theia-view-container-part-header');
        const n = await heads.count();
        for (let i = 0; i < n; i++) {
            const h = heads.nth(i);
            if (!await h.isVisible()) {
                continue;
            }
            const name = ((await h.locator('.label').first().textContent()) ?? '').trim();
            await h.hover();
            await page.waitForTimeout(150);
            const actions = await h.locator('xpath=..').locator('.theia-view-container-part-title .item .action-label').evaluateAll(els =>
                els.map(e => ({ id: e.id, title: (e as HTMLElement).title })));
            for (const a of actions) {
                items.push({ id: `toolbar:${key}/${slug(name)}/${a.id.replace('lightningflow.pane.', '')}`, kind: 'toolbar', label: `${name}: ${a.title}` });
            }
        }
    }
    return items;
}

/** Settings of the LightningPhi extension: every `lightningflow.*` preference the settings editor lists. */
async function preferences(ide: Ide): Promise<SurfaceItem[]> {
    const { page } = ide;
    await page.locator('.lf-header-workspace').click();
    await page.keyboard.press('Control+Comma');
    const search = page.locator('.settings-search-input');
    await search.waitFor();
    await search.fill('lightningflow');
    await page.waitForTimeout(1500);
    const ids = await page.locator('[data-pref-id]').evaluateAll(els => els.map(e => e.getAttribute('data-pref-id') ?? ''));
    return [...new Set(ids)].filter(id => id.startsWith('lightningflow.')).sort().map(id => ({ id: `pref:${id}`, kind: 'pref', label: id }));
}

/** Registry stages (core/scripts/common/flow-stages.json): the registry is the source of truth, the Simulation Run tab lists the same ids. */
export function stages(core = CORE_DIR): SurfaceItem[] {
    const reg = JSON.parse(fs.readFileSync(path.join(core, 'scripts', 'common', 'flow-stages.json'), 'utf8'));
    return reg.stages.map((s: { id: string }) => ({ id: `stage:${s.id}`, kind: 'stage', label: s.id }));
}

/** Cards of the Home page and the steps of its flow diagram. */
async function homeCards(page: Page): Promise<SurfaceItem[]> {
    await page.locator('.lf-home-grid').waitFor();
    const cards = await page.locator('.lf-home-card:not(.lf-home-examples)').evaluateAll(els => els.map(e => ({
        cls: e.className, testid: e.getAttribute('data-testid') ?? '', title: (e.querySelector('.lf-home-h')?.textContent ?? '').trim(),
    })));
    // The examples are one-line links in the examples panel under the create card (the panel itself is not an item), one item each
    const examples = await page.locator('.lf-home-example-row').evaluateAll(els => els.map(e => ({
        testid: e.getAttribute('data-testid') ?? '', title: (e.querySelector('.lf-home-example-link')?.textContent ?? '').trim(),
    })));
    const items: SurfaceItem[] = examples.map(c => ({ id: `home:${c.testid.replace('home-example-', 'example-')}`, kind: 'home', label: c.title }));
    items.push(...cards.map(c => ({
        id: c.testid ? `home:${c.testid.replace('home-example-', 'example-')}` : `home:${/lf-home-create/.test(c.cls) ? 'create' : /lf-home-recent/.test(c.cls) ? 'recent' : slug(c.title)}`,
        kind: 'home', label: c.title,
    })));
    const steps = await page.locator('.lf-home-dot').evaluateAll(els => els.map(e => (e as HTMLElement).title));
    steps.forEach(t => items.push({ id: `home:flow-${slug(t)}`, kind: 'home', label: `Flow step: ${t}` }));
    for (const t of ['Previous', 'Play', 'Pause', 'Next', 'Replay']) {
        if (await page.locator(`.lf-home-ctl[title="${t}"]`).count()) {
            items.push({ id: `home:flow-control-${slug(t === 'Pause' ? 'Play' : t)}`, kind: 'home', label: `Flow control: ${t === 'Pause' ? 'Play / Pause' : t}` });
        }
    }
    return items;
}

export async function enumerateSurface(ide: Ide): Promise<Surface> {
    const { page } = ide;
    const v = await views(page);
    const viewLabels = v.map(x => x.label);
    const items: SurfaceItem[] = [
        ...v, ...await header(page), ...await homeCards(page), ...stages(),
        ...await menus(page, viewLabels), ...await commands(ide, viewLabels), ...await toolbars(ide), ...await preferences(ide),
    ];
    const seen = new Map<string, SurfaceItem>();
    for (const i of items) {
        seen.set(i.id, i);
    }
    return { items: [...seen.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id)) };
}

export { NAV };
