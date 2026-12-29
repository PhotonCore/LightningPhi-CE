import * as fs from 'fs';
import * as path from 'path';
import { Page } from '@playwright/test';
import { Ide, allowConsole, covers, expect, test, useSharedIde } from '../support/fixtures';
import { generate, runIdOf, tid } from '../support/home';

const CHIPS = { schema: 1, chips: [
    { name: 'afe', kind: 'analog', pdk: 'sky130A', paths: ['out/layout/**'] },
    { name: 'pic', kind: 'photonic', pdk: 'siepic-ebeam', paths: ['out/runs/**'] },
] };

test.describe('Layout', () => {
    const getIde = useSharedIde({ 'chips.json': JSON.stringify(CHIPS, null, 2) });
    // kweb 2.0.4 (third party, not forked): viewer.js addAccordion() calls Object.entries(null) for cell meta info with null values
    test.beforeEach(({}, testInfo) => allowConsole(testInfo, /Cannot convert undefined or null to object/, 'kweb viewer.js addAccordion: typeof null === "object" on cell meta info (third party)'));
    const kweb = (page: Page, file = '') => page.frames().find(f => f.url().includes('/lightningflow/layout/view') && decodeURIComponent(f.url()).includes(`/${file}`));
    const sidebar = (ide: Ide) => ide.sidePanel().locator('.lf-pane:visible');
    const gdsRow = (ide: Ide, name: string) => ide.sidePanel().locator('.lf-row-item:visible', { hasText: name }).first();

    test('empty state: no layouts yet, the library offers the gdsfactory generic PDK', { annotation: covers('view:layout', 'toolbar:layout/gds/refresh') }, async () => {
        const ide = getIde();
        await ide.openView('layout');
        await expect(ide.sidePanel()).toContainText('No .gds / .oas files in the workspace yet. Generate one from the Library below.');
        await expect(ide.sidePanel().locator('select.theia-select:visible')).toContainText('gdsfactory generic PDK (photonics)');
        await expect(ide.sidePanel().locator('.lf-row-item:visible', { hasText: 'ring_single' }).first()).toBeVisible({ timeout: 60_000 });
    });

    test('library: search filters the components, a component shows editable parameters, Generate writes a GDS and opens it in the viewer',
        { annotation: covers('view:layout') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await ide.openView('layout');
            const search = ide.sidePanel().locator('.lf-search input:visible').last();
            await search.fill('zzz-no-such-component');
            await expect(ide.sidePanel()).toContainText('No match.');
            await search.fill('ring_single');
            await ide.sidePanel().locator('.lf-row-item:visible', { hasText: /^ring_single$/ }).first().click();
            for (const p of ['gap', 'radius', 'length_x', 'length_y']) {
                await expect(ide.sidePanel().getByText(p, { exact: true }).first(), p).toBeVisible();
            }
            await ide.sidePanel().getByRole('button', { name: 'Generate' }).click();
            await expect(ide.mainTabs().filter({ hasText: 'ring_single.gds' })).toBeVisible({ timeout: 60_000 });
            expect(fs.statSync(path.join(ide.workspace, 'out', 'layout', 'gdsfactory', 'ring_single.gds')).size).toBeGreaterThan(1000);
            await expect.poll(() => !!kweb(page)).toBe(true);
            await expect(gdsRow(ide, 'ring_single.gds')).toContainText('out/layout/gdsfactory');
        });

    test('viewer: the KLayout web viewer loads the GDS, offers select / move / ruler, Zoom Fit, Reload, a layer list and a cell list',
        { annotation: covers('view:layout') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await ide.openView('layout');
            await gdsRow(ide, 'ring_single.gds').click();
            await expect.poll(() => !!kweb(page, 'ring_single.gds')).toBe(true);
            const frame = kweb(page, 'ring_single.gds')!;
            await expect(frame.getByText('Zoom Fit')).toBeVisible({ timeout: 60_000 });
            for (const label of ['select', 'move', 'ruler', 'Clear Rulers', 'Reload', 'Layers', 'Cells']) {
                await expect(frame.getByText(label, { exact: true }).first(), label).toBeVisible();
            }
            await expect(frame.locator('canvas').first()).toBeVisible();
            // Layer list has entries (layer/datatype@view) once the layout is loaded
            await expect(frame.getByText(/\d+\/\d+@\d+/).first()).toBeVisible({ timeout: 30_000 });
            await frame.getByText('Zoom Fit').click();
            await frame.getByText('ruler', { exact: true }).first().click();
            await frame.getByText('select', { exact: true }).first().click();
            await frame.getByText('Cells', { exact: true }).first().click();
            await expect(frame.getByText(/ring_single/).first()).toBeVisible();
            await frame.getByText('Reload').click();
            await expect(frame.locator('canvas').first()).toBeVisible();
        });

    /** Pixel statistics of the viewer canvas: the share of pixels that differ from the background (the most common colour) and the number of pixels close to a colour */
    const canvasStats = (frame: NonNullable<ReturnType<typeof kweb>>, near: [number, number, number]) => frame.locator('canvas').first().evaluate((c, want) => {
        const cv = c as HTMLCanvasElement;
        const d = cv.getContext('2d')!.getImageData(0, 0, cv.width, cv.height).data;
        const count = new Map<number, number>();
        for (let i = 0; i < d.length; i += 4) {
            const k = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
            count.set(k, (count.get(k) ?? 0) + 1);
        }
        const bg = [...count.entries()].sort((a, b) => b[1] - a[1])[0][0];
        const far = (a: number, b: number, tol: number) => Math.abs(((a >> 16) & 255) - ((b >> 16) & 255)) > tol || Math.abs(((a >> 8) & 255) - ((b >> 8) & 255)) > tol || Math.abs((a & 255) - (b & 255)) > tol;
        const target = (want[0] << 16) | (want[1] << 8) | want[2];
        let painted = 0, close = 0;
        for (let i = 0; i < d.length; i += 4) {
            const k = (d[i] << 16) | (d[i + 1] << 8) | d[i + 2];
            if (far(k, bg, 40)) { painted++; }
            if (!far(k, target, 40)) { close++; }
        }
        return { painted: painted / (cv.width * cv.height), close };
    }, near);

    test('example_ring from Home: the generated ring.gds opens in Layout with the EBeam layer list',
        { annotation: covers('view:layout', 'stage:example_ring', 'home:example-optical') }, async () => {
            test.slow();
            const ide = getIde();
            const { page } = ide;
            await ide.openView('home');
            expect(await generate(page, 'optical')).toBe('ok');
            const run = await runIdOf(page, 'optical');
            await expect(ide.mainTabs().filter({ hasText: 'ring.gds' })).toBeVisible({ timeout: 60_000 });
            expect(fs.existsSync(path.join(ide.workspace, 'out', 'runs', run, 'example_ring', 'ring.gds'))).toBe(true);
            await expect.poll(() => !!kweb(page, 'ring.gds')).toBe(true);
            await expect(kweb(page, 'ring.gds')!.getByText(/\d+\/\d+@\d+/).first()).toBeVisible({ timeout: 60_000 });
            // The layer properties written next to the layout: auxiliary layers start hidden, the floorplan frame is a thin outline
            const lyp = fs.readFileSync(path.join(ide.workspace, 'out', 'runs', run, 'example_ring', 'ring.lyp'), 'utf8');
            const leaves = [...lyp.matchAll(/<group-members>([\s\S]*?)<\/group-members>/g)].map(m => ({
                name: /<name>(.*?)<\/name>/.exec(m[1])?.[1], visible: /<visible>(.*?)<\/visible>/.exec(m[1])?.[1] === 'true', width: /<width>(.*?)<\/width>/.exec(m[1])?.[1],
            }));
            const view = (name: string) => leaves.filter(l => l.name === name);
            for (const hidden of ['DevRec', 'PinRec', 'PinRecM']) {
                expect(view(hidden).map(l => l.visible), `${hidden} starts hidden`).toEqual([false]);
            }
            for (const shown of ['Si', 'Waveguide', 'FloorPlan']) {
                expect(view(shown).some(l => l.visible), `${shown} starts visible`).toBe(true);
            }
            expect(view('FloorPlan').map(l => l.width), 'FloorPlan is a 2 px outline').toEqual(['2']);
            // The viewer got that file: layers carry the EBeam names, not only layer numbers
            const frame = kweb(page, 'ring.gds')!;
            for (const name of ['FloorPlan', 'DevRec', 'PinRec', 'Waveguide']) {
                await expect(frame.getByText(name, { exact: true }).first(), name).toBeVisible({ timeout: 30_000 });
            }
            // Default view: no hatched fill over the whole picture (before the fix the 99/0 frame filled it), and the ring's waveguide colour (#ff80a8) is drawn
            await expect.poll(async () => (await canvasStats(frame, [0xff, 0x80, 0xa8])).close, { timeout: 30_000, message: 'waveguide pixels on the canvas' }).toBeGreaterThan(30);
            expect((await canvasStats(frame, [0xff, 0x80, 0xa8])).painted, 'share of painted pixels').toBeLessThan(0.05);
            await ide.openView('layout');
            const refresh = ide.sidePanel().locator('.theia-view-container-part-header', { hasText: /^GDS/ }).first();
            await refresh.hover();
            await refresh.locator('xpath=..').locator('[id="lightningflow.pane.refresh"]').click();
            await expect(gdsRow(ide, 'ring.gds')).toContainText('example_ring');
            await expect(gdsRow(ide, 'ring.gds')).toHaveAttribute('title', /layer properties: ring\.lyp/);
            // before the siepic_drc stage ran, the row says so (it never shows 0 violations for a layout nobody checked)
            await expect(gdsRow(ide, 'ring.gds').locator('.lf-siepic-drc')).toContainText('EBeam rule check: not run');
        });

    test('after Verify and simulate, the ring.gds row shows the EBeam rule check result',
        { annotation: covers('stage:siepic_drc', 'home:example-optical') }, async () => {
            test.slow();
            const ide = getIde();
            const { page } = ide;
            await ide.openView('home');
            await tid(page, 'home-example-optical-verify').click();
            await tid(page, 'home-example-optical-verify-done').or(tid(page, 'home-example-optical-verify-error')).waitFor({ state: 'attached', timeout: 360_000 });
            await expect(tid(page, 'home-example-optical-verify-error')).toHaveCount(0);
            await ide.openView('layout');
            const head = ide.sidePanel().locator('.theia-view-container-part-header', { hasText: /^GDS/ }).first();
            await head.hover();
            await head.locator('xpath=..').locator('[id="lightningflow.pane.refresh"]').click();
            await expect(gdsRow(ide, 'ring.gds').locator('.lf-siepic-drc')).toContainText('✓ EBeam rule check', { timeout: 30_000 });
        });

    test('DRC on a chip whose open PDK is not installed: the Run DRC action fails with a message that names the layout and the PDK',
        { annotation: covers('view:layout') }, async () => {
            const ide = getIde();
            const { page } = ide;
            // A plain GDS (no ring_flow record next to it) inside the sky130A chip
            fs.mkdirSync(path.join(ide.workspace, 'out', 'layout', 'plain'), { recursive: true });
            fs.copyFileSync(path.join(ide.workspace, 'out', 'layout', 'gdsfactory', 'ring_single.gds'), path.join(ide.workspace, 'out', 'layout', 'plain', 'plain_ring.gds'));
            await ide.openView('layout');
            const head = ide.sidePanel().locator('.theia-view-container-part-header', { hasText: /^GDS/ }).first();
            await head.hover();
            await head.locator('xpath=..').locator('[id="lightningflow.pane.refresh"]').click();
            const row = gdsRow(ide, 'plain_ring.gds');
            await expect(row).toBeVisible();
            await row.hover();
            const run = row.locator('.codicon-checklist');
            await expect(run).toHaveAttribute('title', 'Run DRC (sky130A)');
            await run.click();
            const toast = page.locator('.theia-notification-list-item').filter({ hasText: 'DRC of plain_ring.gds' });
            await expect(toast.first()).toBeVisible({ timeout: 60_000 });
            await expect(toast.first()).toContainText('No KLayout DRC deck for PDK sky130A under the PDK root');
        });
});
