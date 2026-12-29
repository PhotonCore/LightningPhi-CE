import * as fs from 'fs';
import * as path from 'path';
import { Locator, Page } from '@playwright/test';
import { FIXTURES } from '../support/env';
import { Ide, covers, expect, test, useSharedIde } from '../support/fixtures';

const fx = (n: string) => fs.readFileSync(path.join(FIXTURES, 'schematic', n));

test.describe('Schematic', () => {
    const getIde = useSharedIde({
        'ana/ota5t.cir': fx('ota5t.cir'), 'ana/vcvs.cir': fx('vcvs.cir'), 'ana/big201.cir': fx('big201.cir'), 'ana/amp.sch': fx('amp.sch'),
        'rtl/broken.sv': fx('broken.sv'),
    });
    const view = (page: Page) => page.locator('#theia-main-content-panel .lf-schematic-layout:visible');
    const crumbs = (page: Page) => view(page).locator('.lf-crumbs a');
    const open = async (ide: Ide, file: string) => {
        await ide.openView('schematic');
        await ide.sidePanel().locator('.lf-row-item:visible', { hasText: file }).first().click();
        await expect(view(ide.page)).toBeVisible();
    };
    const devices = (page: Page) => view(page).locator('[data-testid="schematic-device"]');
    const clusters = (page: Page, kind: string): Locator => view(page).locator(`[data-testid="schematic-cluster"][data-cluster-kind="${kind}"]`);

    test('the source list groups RTL sources, Xschem schematics and SPICE netlists and filters by name',
        { annotation: covers('view:schematic') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await ide.openView('schematic');
            for (const title of ['Sources', 'Xschem Schematics', 'SPICE Netlists']) {
                await expect(ide.sidePanel().locator('.lf-pane-section:visible', { hasText: new RegExp(`^${title}`, 'i') }).first(), title).toBeVisible();
            }
            await expect(ide.sidePanel().locator('.lf-row-item:visible', { hasText: 'stagger_seq.v' }).first()).toContainText('examples/sequencer');
            const filter = ide.sidePanel().locator('.lf-search input:visible');
            await filter.fill('tb_');
            await expect(ide.sidePanel().locator('.lf-row-item:visible', { hasText: 'stagger_seq.v' })).toHaveCount(0);
            await expect(ide.sidePanel().locator('.lf-row-item:visible', { hasText: 'tb_core.v' }).first()).toBeVisible();
            await filter.fill('zzz-nothing');
            await expect(ide.sidePanel()).toContainText('No match.');
            await filter.fill('');
            await expect(ide.sidePanel().locator('.lf-row-item:visible', { hasText: 'stagger_seq.v' }).first()).toBeVisible();
        });

    test('RTL: stagger_seq.v is drawn as a block diagram with ports, blocks and links; sibling modules are pulled in from the workspace',
        { annotation: covers('view:schematic') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await open(ide, 'stagger_seq.v');
            const canvas = view(page).locator('svg.lf-schematic-canvas');
            await expect(canvas).toBeVisible({ timeout: 90_000 });
            await expect(view(page)).toContainText('Added 4 workspace files for missing modules');
            await expect(view(page).locator('.lf-schematic-error')).toHaveCount(0);
            expect(await canvas.locator('g.lf-sch-node').count()).toBeGreaterThanOrEqual(5);
            expect(await canvas.locator('path.lf-sch-edge').count()).toBeGreaterThan(10);
            await expect(crumbs(page)).toHaveText(['stagger_seq']);
            for (const inst of ['u_bk', 'u_core', 'u_sync_ctl', 'u_sync_mask']) {
                await expect(canvas.locator('g.lf-sch-node', { hasText: inst }).first(), inst).toBeVisible();
            }
        });

    test('RTL: double-click drills into a block, the breadcrumb shows the path and returns; Hide clock / reset and Fit work',
        { annotation: covers('view:schematic') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await open(ide, 'stagger_seq.v');
            await expect(view(page).locator('svg.lf-schematic-canvas')).toBeVisible({ timeout: 90_000 });
            const edgesBefore = await view(page).locator('path.lf-sch-edge').count();
            const hide = view(page).locator('label.lf-check', { hasText: 'Hide clock / reset' }).locator('input');
            const was = await hide.isChecked();
            await hide.setChecked(!was);
            await expect.poll(() => view(page).locator('path.lf-sch-edge').count()).not.toBe(edgesBefore);
            const flipped = await view(page).locator('path.lf-sch-edge').count();
            expect(was ? flipped > edgesBefore : flipped < edgesBefore, 'hiding clock/reset removes links, showing adds them').toBe(true);
            await hide.setChecked(was);
            await expect.poll(() => view(page).locator('path.lf-sch-edge').count()).toBe(edgesBefore);
            await view(page).getByRole('button', { name: 'Fit' }).click();
            await view(page).locator('g.lf-sch-node', { hasText: 'u_core' }).first().dblclick();
            await expect(crumbs(page).last()).toHaveText('u_core : stagger_core');
            expect(await view(page).locator('g.lf-sch-node').count()).toBeGreaterThan(0);
            await crumbs(page).first().click();
            await expect(crumbs(page)).toHaveCount(1);
            await expect(crumbs(page).first()).toHaveText('stagger_seq');
        });

    test('RTL: a syntax error is reported in the view instead of an empty canvas', { annotation: covers('view:schematic') }, async () => {
        const ide = getIde();
        const { page } = ide;
        await open(ide, 'broken.sv');
        await expect(view(page).locator('.lf-schematic-error, .lf-pane-error').first()).toBeVisible({ timeout: 90_000 });
        await expect(view(page).locator('svg.lf-schematic-canvas g.lf-sch-node')).toHaveCount(0);
    });

    test('SPICE: the 5T OTA is drawn with device symbols; the differential pair and the current mirror are recognised and symmetric',
        { annotation: covers('view:schematic') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await open(ide, 'ota5t.cir');
            await expect(devices(page)).toHaveCount(7);
            const symbols = await devices(page).evaluateAll(els => els.map(e => e.getAttribute('data-symbol')).sort());
            expect(symbols).toEqual(['cap', 'nmos', 'nmos', 'nmos', 'pmos', 'pmos', 'res']);
            await expect(clusters(page, 'mirror')).toHaveCount(1);
            await expect(clusters(page, 'diffpair')).toHaveCount(1);
            await expect(clusters(page, 'diffpair').locator('[data-inst="XMt"]')).toHaveCount(1);
            const box = (inst: string) => view(page).locator(`[data-testid="schematic-device"][data-inst="${inst}"] .lf-sch-part-hit`).evaluate(e => {
                const r = e.getBoundingClientRect();
                return { x: r.x, y: r.y, w: r.width, h: r.height };
            });
            for (const [l, r] of [['XM3', 'XM4'], ['XM1', 'XM2']]) {
                const [a, b] = [await box(l), await box(r)];
                expect(Math.abs(a.y - b.y), `${l}/${r} same height`).toBeLessThan(1);
                expect(a.x, `${l} left of ${r}`).toBeLessThan(b.x);
            }
            const ys = (kind: string) => view(page).locator(`[data-testid="schematic-supply"][data-kind="${kind}"]`).evaluateAll(els => els.map(e => e.getBoundingClientRect().y));
            expect(Math.max(...await ys('power')), 'supplies above grounds').toBeLessThan(Math.min(...await ys('ground')));
        });

    test('SPICE: clicking a device shows its name, symbol type and structure; the source link points at the netlist line',
        { annotation: covers('view:schematic') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await open(ide, 'ota5t.cir');
            await view(page).locator('[data-testid="schematic-device"][data-inst="XM1"] .lf-sch-part-hit').click({ position: { x: 4, y: 4 } });
            const info = view(page).locator('[data-testid="schematic-info"]');
            await expect(info).toContainText('XM1');
            await expect(info.locator('.lf-tag')).toHaveText(['nmos', 'diff pair']);
            await expect(info.locator('a.lf-link')).toContainText('ota5t.cir:3');
        });

    test('SPICE: more than 200 devices fall back to a ports-only diagram with a notice; an element without a symbol falls back to blocks',
        { annotation: covers('view:schematic') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await open(ide, 'big201.cir');
            const notice = view(page).locator('[data-testid="schematic-notice"]');
            await expect(notice).toHaveAttribute('data-reason', 'too-many');
            await expect(notice).toHaveText('201 devices (limit 200): only ports are shown. Open the netlist to read them.');
            await expect(devices(page)).toHaveCount(0);
            await open(ide, 'vcvs.cir');
            await expect(view(page).locator('[data-testid="schematic-notice"]')).toHaveAttribute('data-reason', 'unmapped');
            await expect(view(page).locator('[data-testid="schematic-notice"]')).toContainText('No symbol, drawn as blocks: E1');
        });
});
