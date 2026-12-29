import * as fs from 'fs';
import * as path from 'path';
import { Page } from '@playwright/test';
import { covers, expect, test, useSharedIde } from '../support/fixtures';
import { runSequencer, workspaceFiles } from '../support/pnr';
import { accept, createStageRun, expectStageState, field, stageRun } from '../support/sim';

/**
 * The Timing section of a Run tab (sta.json of a stage): summary, critical-path tables, "Show in Layout".
 * The stage runs through the real Run dialog with scripts/e2e_pnr_stub.py as its command; the stub writes an sta.json of the real shape
 * (sta_json.py, schema 1) whose numbers follow the clock period. Every number on screen is compared with the file the stage wrote.
 * The real STA run is covered by the design repository's tests (test/Netlist/sta_json.py, local_backend_e2e.py).
 */

const timing = (page: Page) => page.locator('[data-testid="timing-panel"]:visible, [data-testid="timing-unavailable"]:visible').first();
const kweb = (page: Page, file: string) => page.frames().find(f => f.url().includes('/lightningflow/layout/view') && decodeURIComponent(f.url()).includes(`/${file}`));
const readSta = (ws: string, run: string) => JSON.parse(fs.readFileSync(path.join(ws, 'out', 'runs', run, 'pnr', 'sta.json'), 'utf8'));
const readPnr = (ws: string, run: string) => JSON.parse(fs.readFileSync(path.join(ws, 'out', 'runs', run, 'pnr', 'pnr.json'), 'utf8'));
const ns = (v: number) => v.toFixed(3);

async function runPnr(page: Page, period: string | undefined, corner?: string): Promise<void> {
    await runSequencer(page);
    await stageRun(page, 'pnr').click();
    if (period) {
        await field(page, 'clock_period_ns').locator('input').fill(period);
    }
    if (corner) {
        // the process corner is picked in the Run dialog, like a user does
        await field(page, 'corner').locator('select').selectOption(corner);
    }
    await accept(page).click();
    await expectStageState(page, 'pnr', 'ready');
}

test.describe('Timing: sta.json of the pnr stage', () => {
    const getIde = useSharedIde(workspaceFiles('local-container', 'ok'));

    test('the process corner chosen in the Run dialog is the one sta.json records and the Timing summary shows',
        { annotation: covers('view:simulation') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const dflt = await createStageRun(ide, 'tmgcdef');
            await runPnr(page, '10');
            expect(readSta(ide.workspace, dflt).corner, 'no corner chosen -> the default').toBe('tt');
            await expect(page.locator('[data-testid="timing-panel"]:visible').getByTestId('timing-params')).toContainText('Corner: tt (25 °C, 1.8 V)');
            const run = await createStageRun(ide, 'tmgcff');
            await runPnr(page, '10', 'ff');
            const sta = readSta(ide.workspace, run);
            expect(sta.corner).toBe('ff');
            expect(sta.params.corner).toBe('ff');
            await expect(page.locator('[data-testid="timing-panel"]:visible').getByTestId('timing-params')).toContainText('Corner: ff (-40 °C, 1.95 V)');
        });

    test('summary, setup and hold path tables show the numbers of sta.json; a path opens stage by stage',
        { annotation: covers('view:simulation') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'tmgok');
            await runPnr(page, '10');
            const sta = readSta(ide.workspace, run);
            const panel = page.locator('[data-testid="timing-panel"]:visible');
            await expect(panel).toBeVisible();
            await expect(panel.getByTestId('timing-setup-wns')).toHaveText(ns(sta.setup.wns_ns));
            await expect(panel.getByTestId('timing-setup-slack')).toHaveText(ns(sta.setup.worst_slack_ns));
            await expect(panel.getByTestId('timing-hold-slack')).toHaveText(ns(sta.hold.worst_slack_ns));
            await expect(panel.getByTestId('timing-fmax')).toHaveText(sta.setup.fmax_mhz.toFixed(1));
            await expect(panel.getByTestId('timing-setup-verdict')).toHaveText('met');
            // pnr.json (the stage's own summary) and sta.json tell the same story as the screen
            const pnr = readPnr(ide.workspace, run);
            expect(ns(pnr.setup_ws_ns)).toBe(ns(sta.setup.worst_slack_ns));
            expect(pnr.verdict.timing_met).toBe(true);
            await expect(panel.getByTestId('timing-setup-tns')).toHaveText(ns(sta.setup.tns_ns));
            await expect(panel.getByTestId('timing-hold-wns')).toHaveText(ns(sta.hold.wns_ns));
            await expect(panel.getByTestId('timing-hold-verdict')).toHaveText('met');
            await expect(panel.getByTestId('timing-params')).toContainText('Clock period: 10 ns');
            await expect(panel.getByTestId('timing-params')).toContainText('Corner: tt');
            const rows = panel.getByTestId('timing-setup-paths').getByTestId('timing-path');
            await expect(rows).toHaveCount(sta.paths.setup.length);
            for (const [i, p] of sta.paths.setup.entries()) {
                await expect(rows.nth(i)).toContainText(p.startpoint);
                await expect(rows.nth(i)).toContainText(p.endpoint);
                await expect(rows.nth(i)).toContainText(ns(p.slack_ns));
                await expect(rows.nth(i)).toContainText(ns(p.delay_ns));
            }
            await expect(panel.getByTestId('timing-hold-paths').getByTestId('timing-path')).toHaveCount(sta.paths.hold.length);
            await rows.first().click();
            const stages = panel.getByTestId('timing-path-stages').locator('tbody tr');
            await expect(stages).toHaveCount(sta.paths.setup[0].stages.length);
            await expect(stages.nth(1)).toContainText(sta.paths.setup[0].stages[1].pin);
            await expect(stages.nth(1)).toContainText(ns(sta.paths.setup[0].stages[1].delay_ns));
        });

    test('a shorter clock period gives less slack; a period the paths cannot meet shows "not met" with negative WNS',
        { annotation: covers('view:simulation') }, async () => {
            const ide = getIde();
            const { page } = ide;
            // Each run is its own Run tab: everything about one run is checked while its tab is in front
            const timingOf = async (period: string, name: string) => {
                const run = await createStageRun(ide, name);
                await runPnr(page, period);
                const panel = page.locator('[data-testid="timing-panel"]:visible');
                await expect(panel.getByTestId('timing-params')).toContainText(`Clock period: ${period} ns`);
                const sta = readSta(ide.workspace, run);
                await expect(panel.getByTestId('timing-setup-slack')).toHaveText(ns(sta.setup.worst_slack_ns));
                await expect(panel.getByTestId('timing-setup-wns')).toHaveText(ns(sta.setup.wns_ns));
                const pnr = readPnr(ide.workspace, run);
                expect(ns(pnr.setup_ws_ns), 'pnr.json and sta.json agree on the worst slack').toBe(ns(sta.setup.worst_slack_ns));
                await expect(panel.getByTestId('timing-setup-tns')).toHaveText(ns(sta.setup.tns_ns));
                return { sta, pnr, verdict: await panel.getByTestId('timing-setup-verdict').innerText(), violated: await panel.locator('[data-testid="timing-path"][data-met="false"]').count() };
            };
            const long = await timingOf('10', 'tmgp10');
            const short = await timingOf('4', 'tmgp4');
            expect(short.sta.setup.worst_slack_ns).toBeLessThan(long.sta.setup.worst_slack_ns);
            expect([long.verdict, short.verdict, long.violated, short.violated]).toEqual(['met', 'met', 0, 0]);
            const bad = await timingOf('2', 'tmgp2');
            expect(bad.sta.setup.wns_ns).toBeLessThan(0);
            expect(bad.verdict).toBe('not met');
            expect(bad.pnr.verdict.timing_met).toBe(false);
            expect(bad.sta.setup.tns_ns).toBeLessThan(0);
            expect(bad.violated).toBeGreaterThan(0);
        });

    test('Show in Layout writes the path as a .lyrdb next to the GDS and opens the layout with it',
        { annotation: covers('view:simulation', 'view:layout') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'tmgshow');
            await runPnr(page, '10');
            const panel = page.locator('[data-testid="timing-panel"]:visible');
            await panel.getByTestId('timing-setup-paths').getByTestId('timing-show-layout').first().click();
            const rdb = path.join(ide.workspace, 'out', 'runs', run, 'pnr', 'sta_setup_1.lyrdb');
            await expect.poll(() => fs.existsSync(rdb)).toBe(true);
            const sta = readSta(ide.workspace, run);
            const xml = fs.readFileSync(rdb, 'utf8');
            expect(xml).toContain('<top-cell>seq_top</top-cell>');
            expect(xml).toContain(`<category>setup_1</category>`);
            for (const s of sta.paths.setup[0].stages) {
                expect(xml).toContain(s.instance);
            }
            await expect(ide.mainTabs().filter({ hasText: '6_final.gds' }).last()).toBeVisible({ timeout: 60_000 });
            const file = `${run}/pnr/6_final.gds`;
            await expect.poll(() => !!kweb(page, file), { timeout: 60_000 }).toBe(true);
            expect(decodeURIComponent(kweb(page, file)!.url())).toContain(`${run}/pnr/sta_setup_1.lyrdb`);
            // The RDB page is in front with the category and all of its entries selected, so the markers are drawn without any click
            const frame = kweb(page, file)!;
            await expect(frame.locator('#rdb-tab-pane')).toBeVisible({ timeout: 60_000 });
            await expect(frame.locator('#rdbCategory')).toHaveValue('setup_1');
            // One marker per instance with coordinates (consecutive pins of one instance share it), plus the line through them
            const points = sta.paths.setup[0].stages.filter((s: { x_um?: number }) => typeof s.x_um === 'number')
                .map((s: { instance?: string; pin: string }) => s.instance ?? s.pin)
                .filter((name: string, i: number, all: string[]) => name !== all[i - 1]);
            const entries = frame.locator('#rdbItems option');
            await expect(entries).toHaveCount(points.length + (points.length > 1 ? 1 : 0), { timeout: 60_000 });
            await expect.poll(() => frame.locator('#rdbItems').evaluate(el => (el as HTMLSelectElement).selectedOptions.length)).toBe(await entries.count());
            // Entries are named after the instance they mark, not "<no tags>"
            await expect(entries.first()).toContainText(points[0]);
            await expect(frame.locator('#rdbItems')).not.toContainText('<no tags>');
        });
});

test.describe('Timing: no timing result', () => {
    const getIde = useSharedIde(workspaceFiles('local-container', 'unavailable'));

    test('an unavailable sta.json says there is no timing result and why, and shows no number',
        { annotation: covers('view:simulation') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await createStageRun(ide, 'tmgnone');
            await runPnr(page, undefined);
            const panel = page.locator('[data-testid="timing-unavailable"]:visible');
            await expect(panel).toContainText('No timing result: no clock constraint found in the design (no port named clk)');
            await expect(page.getByTestId('timing-summary')).toHaveCount(0);
            await expect(page.getByTestId('timing-fmax')).toHaveCount(0);
            await expect(timing(page)).toBeVisible();
        });
});

for (const [staCase, text] of [['missing', /No timing result: the stage did not write sta\.json\./], ['corrupt', /Cannot read sta\.json: /]] as const) {
    test.describe(`Timing: sta.json ${staCase}`, () => {
        const getIde = useSharedIde(workspaceFiles('local-container', staCase));

        test(`a stage that finished with a ${staCase} sta.json says so and shows no number`,
            { annotation: covers('view:simulation') }, async () => {
                const ide = getIde();
                const { page } = ide;
                await createStageRun(ide, `tmg${staCase}`);
                await runPnr(page, undefined);
                await expect(page.locator('[data-testid="timing-unavailable"]:visible')).toContainText(text);
                await expect(page.getByTestId('timing-summary')).toHaveCount(0);
                await expect(page.getByTestId('timing-fmax')).toHaveCount(0);
                await expect(page.getByTestId('timing-setup-wns')).toHaveCount(0);
            });
    });
}
