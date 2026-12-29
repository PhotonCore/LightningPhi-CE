import * as fs from 'fs';
import * as path from 'path';
import { Page } from '@playwright/test';
import { CORE_DIR } from '../support/env';
import { readLyp, summarizeGds } from '../support/gds';
import { allowConsole, covers, expect, test, useSharedIde } from '../support/fixtures';
import { runSequencer } from '../support/pnr';
import { accept, createStageRun, expectStageState, field, stageRow, stageRun } from '../support/sim';

/**
 * The pnr stage with the real tool: sequencer example -> pnr (OpenROAD flow, container or sidecar backend) -> Open in Layout.
 * What the viewer shows is checked against the GDS and .lyp the stage wrote (read here, not assumed): top cell, drawn layers, layer names.
 *
 * The real runs need a P&R backend and the ORFS image, which a developer machine usually lacks: they run when E2E_PNR_REAL=1
 * (the clean-container run sets it and starts the P&R service). E2E_PNR_ICS55=1 adds ICS55 (needs the registered data and a local container runtime).
 * E2E_PNR_BACKEND=<name> additionally checks that the stage ran on that backend (`slurm` = in place in the tool image, or on a remote Slurm target).
 * Without a backend the stage must say so and offer nothing: that test uses the real scripts/Netlist/pnr.py and always runs.
 * The PDK is chosen the way a user does it: it is the PDK of the digital chip in chips.json (“Choose Chips and PDK…”); the registry is not touched.
 */

const REAL = process.env.E2E_PNR_REAL === '1';
const HINT = 'P&R is not available in this deployment. Run CE locally with Docker or Podman, or ask the operator to enable the P&R service.';
const RUN_TIMEOUT = 900_000;
const readRegistry = () => JSON.parse(fs.readFileSync(path.join(CORE_DIR, 'scripts', 'common', 'flow-stages.json'), 'utf8'));
/** The CE export lists the pnr stage once the export list carries it (oss-export `flow_stages_keep`); until then there is nothing to drive */
const HAS_PNR = readRegistry().stages.some((s: { id: string }) => s.id === 'pnr');

/** The core registry with the pnr backend forced off */
function registryWithoutBackend(): string {
    const reg = readRegistry();
    const pnr = reg.stages.find((s: { id: string }) => s.id === 'pnr');
    if (pnr) {
        pnr.command = `env PNR_BACKEND=none ${pnr.command}`;
    }
    return JSON.stringify(reg, null, 1);
}

/** chips.json as “Choose Chips and PDK…” leaves it: one digital chip on this PDK */
const chipsOn = (pdk: string): string => JSON.stringify({ schema: 2, chips: [{ name: 'eic', kind: 'digital', pdk, paths: ['src/**'] }] }, null, 2);

/** What pnr.json calls the flow of a chip PDK */
const FLOW_OF: Record<string, string> = { sky130A: 'sky130hd', gf180mcuD: 'gf180mcuD', 'ihp-sg13g2': 'ihp-sg13g2', ics55: 'ics55-rvt' };

const kweb = (page: Page, file: string) => page.frames().find(f => f.url().includes('/lightningflow/layout/view') && decodeURIComponent(f.url()).includes(`/${file}`));
const openLayout = (page: Page) => stageRow(page, 'pnr').locator('[data-testid="stage-open-layout"]');

async function runPnr(page: Page, corner?: string): Promise<void> {
    await stageRun(page, 'pnr').click();
    if (corner) {
        await field(page, 'corner').locator('select').selectOption(corner);
    }
    await accept(page).click();
    // A failed stage ends the wait at once; the second line then reports it
    await expect(stageRow(page, 'pnr').locator('.lf-run-stage-badge .lf-run-stage-text')).toHaveText(/^(ready|failed)$/, { timeout: RUN_TIMEOUT });
    await expectStageState(page, 'pnr', 'ready', 1000);
}

const ns = (v: number) => v.toFixed(3);
const timingPanel = (page: Page) => page.locator('[data-testid="timing-panel"]:visible');

/** The Timing section of the Run tab against the sta.json OpenSTA wrote for this run: summary, both path tables, the stages of the worst path */
async function expectTimingOf(page: Page, dir: string): Promise<any> {
    const sta = JSON.parse(fs.readFileSync(path.join(dir, 'sta.json'), 'utf8'));
    const pnr = JSON.parse(fs.readFileSync(path.join(dir, 'pnr.json'), 'utf8'));
    expect(sta.status, sta.reason).toBe('ok');
    expect(ns(pnr.setup_ws_ns)).toBe(ns(sta.setup.worst_slack_ns));
    const panel = timingPanel(page);
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId('timing-setup-wns')).toHaveText(ns(sta.setup.wns_ns));
    await expect(panel.getByTestId('timing-setup-tns')).toHaveText(ns(sta.setup.tns_ns));
    await expect(panel.getByTestId('timing-setup-slack')).toHaveText(ns(sta.setup.worst_slack_ns));
    await expect(panel.getByTestId('timing-hold-slack')).toHaveText(ns(sta.hold.worst_slack_ns));
    await expect(panel.getByTestId('timing-fmax')).toHaveText(sta.setup.fmax_mhz.toFixed(1));
    await expect(panel.getByTestId('timing-setup-verdict')).toHaveText(sta.setup.worst_slack_ns >= 0 ? 'met' : 'not met');
    await expect(panel.getByTestId('timing-params')).toContainText(`Clock period: ${sta.params.clock_period_ns} ns`);
    await expect(panel.getByTestId('timing-params')).toContainText(`Corner: ${sta.corner}`);
    for (const kind of ['setup', 'hold'] as const) {
        const rows = panel.getByTestId(`timing-${kind}-paths`).getByTestId('timing-path');
        expect(sta.paths[kind].length, `${kind} paths`).toBeGreaterThan(0);
        await expect(rows).toHaveCount(sta.paths[kind].length);
        for (const [i, p] of sta.paths[kind].entries()) {
            await expect(rows.nth(i)).toContainText(p.startpoint);
            await expect(rows.nth(i)).toContainText(p.endpoint);
            await expect(rows.nth(i)).toContainText(ns(p.slack_ns));
        }
    }
    await panel.getByTestId('timing-setup-paths').getByTestId('timing-path').first().click();
    await expect(panel.getByTestId('timing-path-stages').locator('tbody tr')).toHaveCount(sta.paths.setup[0].stages.length);
    return sta;
}

/** Real run for one PDK, then Open in Layout; checks the file the stage wrote and what the viewer shows of it */
function pdkSuite(title: string, pdk: string, enabled: boolean): void {
    test.describe(title, () => {
        test.skip(!enabled || !HAS_PNR, 'needs E2E_PNR_REAL=1 (a P&R backend and the ORFS image) and the pnr stage in the core registry');
        const getIde = useSharedIde({
            'chips.json': chipsOn(pdk),
            '.ide/settings.json': JSON.stringify({ 'lightningflow.layout.largeFileMb': 500 }),
        });
        test.beforeEach(({}, testInfo) => allowConsole(testInfo, /Cannot convert undefined or null to object/, 'kweb viewer.js addAccordion: typeof null === "object" on cell meta info (third party)'));

        test(`pnr (chip on ${pdk}) finishes on the sequencer RTL; Open in Layout shows its top cell and its named layers`,
            { annotation: covers('stage:pnr', 'stage:sequencer', 'view:simulation', 'view:layout') }, async () => {
                test.setTimeout(RUN_TIMEOUT + 300_000);
                const ide = getIde();
                const { page } = ide;
                const run = await createStageRun(ide, `pnr${pdk.toLowerCase().replace(/[^a-z0-9]/g, '')}`);
                await runSequencer(page);
                await expect(openLayout(page)).toHaveCount(0);
                await runPnr(page);

                const dir = path.join(ide.workspace, 'out', 'runs', run, 'pnr');
                const gdsFile = path.join(dir, '6_final.gds');
                expect(fs.existsSync(gdsFile)).toBe(true);
                expect(fs.existsSync(path.join(dir, '6_final.lyp')), '.lyp next to the GDS').toBe(true);
                const pnrJson = JSON.parse(fs.readFileSync(path.join(dir, 'pnr.json'), 'utf8'));
                expect(pnrJson.pdk, 'the flow of the chip PDK').toBe(FLOW_OF[pdk]);
                // Which P&R backend ran the stage (local-container / sidecar / slurm): E2E_PNR_BACKEND names the one this environment is meant to exercise
                if (process.env.E2E_PNR_BACKEND) {
                    expect(JSON.parse(fs.readFileSync(path.join(dir, 'stage.json'), 'utf8')).metrics?.backend, 'the P&R backend of the run').toBe(process.env.E2E_PNR_BACKEND);
                }
                expect(pnrJson.drc_errors).toBe(0);
                expect(pnrJson.setup_ws_ns).not.toBeNull();
                // The Timing section shows the numbers of the real OpenSTA output
                await expectTimingOf(page, dir);

                // What is in the file
                const gds = summarizeGds(fs.readFileSync(gdsFile));
                const top = pnrJson.top ?? JSON.parse(fs.readFileSync(path.join(dir, 'stage.json'), 'utf8')).metrics?.top;
                expect(typeof top).toBe('string');
                expect(gds.top, 'one top cell').toEqual([top]);
                expect(gds.layers.length, 'drawn layers').toBeGreaterThanOrEqual(5);
                const lyp = readLyp(fs.readFileSync(path.join(dir, '6_final.lyp'), 'utf8'));
                const named = new Map(lyp.map(l => [`${l.layer}/${l.datatype}`, l.name]));
                const unnamed = gds.layers.filter(([l, d]) => !named.has(`${l}/${d}`)).map(([l, d]) => `${l}/${d}`);
                // Every metal / via / poly layer of the layout has a name; only technology bookkeeping layers (boundary, labels) may lack one
                expect(gds.layers.length - unnamed.length, 'layers with a name in the .lyp').toBeGreaterThanOrEqual(5);
                const drawn = gds.layers.map(([l, d]) => named.get(`${l}/${d}`)).filter((n): n is string => !!n);

                // What the viewer shows
                await expect(openLayout(page)).toHaveText('Open in Layout');
                await openLayout(page).click();
                await expect(page.locator('.dialogBlock')).toHaveCount(0);
                const rel = `${run}/pnr/6_final.gds`;
                await expect(ide.mainTabs().filter({ hasText: '6_final.gds' }).first()).toBeVisible({ timeout: 60_000 });
                await expect.poll(() => !!kweb(page, rel), { timeout: 60_000 }).toBe(true);
                expect(decodeURIComponent(kweb(page, rel)!.url())).toContain(`${run}/pnr/6_final.lyp`);
                const frame = kweb(page, rel)!;
                for (const name of [drawn[0], drawn[Math.floor(drawn.length / 2)], drawn[drawn.length - 1]]) {
                    await expect(frame.getByText(name, { exact: false }).first(), `layer ${name}`).toBeVisible({ timeout: 120_000 });
                }
                await frame.getByText('Cells', { exact: true }).first().click();
                await expect(frame.getByText(top).first()).toBeVisible({ timeout: 60_000 });
            });
    });
}

pdkSuite('Layout: pnr on the sequencer, sky130hd (real tool)', 'sky130A', REAL);
pdkSuite('Layout: pnr on the sequencer, gf180mcuD (real tool)', 'gf180mcuD', REAL);
test.describe('Timing: process corner of gf180mcuD chosen in the Run dialog (real tool)', () => {
    test.skip(!REAL || !HAS_PNR, 'needs E2E_PNR_REAL=1 (a P&R backend and the ORFS image) and the pnr stage in the core registry');
    const getIde = useSharedIde({ 'chips.json': chipsOn('gf180mcuD') });
    test.beforeEach(({}, testInfo) => allowConsole(testInfo, /Cannot convert undefined or null to object/, 'kweb viewer.js addAccordion: typeof null === "object" on cell meta info (third party)'));

    test('the default is tt; ff picked in the dialog is what sta.json records and the summary shows; tt is the more conservative',
        { annotation: covers('stage:pnr', 'view:simulation') }, async () => {
            test.setTimeout(2 * RUN_TIMEOUT + 300_000);
            const ide = getIde();
            const { page } = ide;
            const out: Record<string, any> = {};
            for (const [tag, corner] of [['tt', undefined], ['ff', 'ff']] as const) {
                const run = await createStageRun(ide, `pnrgfc${tag}`);
                await runSequencer(page);
                await runPnr(page, corner);
                out[tag] = await expectTimingOf(page, path.join(ide.workspace, 'out', 'runs', run, 'pnr'));
            }
            expect(out.tt.corner).toBe('tt');
            expect(out.ff.corner).toBe('ff');
            await expect(timingPanel(page).getByTestId('timing-params')).toContainText('Corner: ff (-40 °C, 5.5 V)');
            expect(out.tt.corner_info).toMatchObject({ temp_c: 25, vdd: 5 });
            expect(out.tt.setup.worst_slack_ns, 'tt slack differs from ff').not.toBe(out.ff.setup.worst_slack_ns);
            expect(out.tt.setup.worst_slack_ns, 'tt is the more conservative corner').toBeLessThan(out.ff.setup.worst_slack_ns);
            expect(out.tt.setup.fmax_mhz).toBeLessThan(out.ff.setup.fmax_mhz);
        });
});

pdkSuite('Layout: pnr on the sequencer, ihp-sg13g2 (real tool)', 'ihp-sg13g2', REAL);
pdkSuite('Layout: pnr on the sequencer, ICS55 (real tool)', 'ics55', REAL && process.env.E2E_PNR_ICS55 === '1');

test.describe('Timing: a clock period the real design cannot meet (real tool, sky130hd)', () => {
    test.skip(!REAL || !HAS_PNR, 'needs E2E_PNR_REAL=1 (a P&R backend and the ORFS image) and the pnr stage in the core registry');
    const getIde = useSharedIde({ 'chips.json': chipsOn('sky130A') });
    test.beforeEach(({}, testInfo) => allowConsole(testInfo, /Cannot convert undefined or null to object/, 'kweb viewer.js addAccordion: typeof null === "object" on cell meta info (third party)'));

    test('0.2 ns shows "not met" with the negative WNS of sta.json; Show in Layout marks the path in the real layout',
        { annotation: covers('stage:pnr', 'view:simulation', 'view:layout') }, async () => {
            test.setTimeout(RUN_TIMEOUT + 300_000);
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'pnrfast');
            await runSequencer(page);
            await stageRun(page, 'pnr').click();
            await field(page, 'clock_period_ns').locator('input').fill('0.2');
            await accept(page).click();
            await expect(stageRow(page, 'pnr').locator('.lf-run-stage-badge .lf-run-stage-text')).toHaveText(/^(ready|failed)$/, { timeout: RUN_TIMEOUT });
            await expectStageState(page, 'pnr', 'ready', 1000);
            const dir = path.join(ide.workspace, 'out', 'runs', run, 'pnr');
            const sta = await expectTimingOf(page, dir);
            expect(sta.params.clock_period_ns).toBe(0.2);
            expect(sta.setup.wns_ns).toBeLessThan(0);
            await expect(timingPanel(page).getByTestId('timing-setup-verdict')).toHaveText('not met');
            await timingPanel(page).getByTestId('timing-setup-paths').getByTestId('timing-show-layout').first().click();
            await expect.poll(() => !!kweb(page, `${run}/pnr/6_final.gds`), { timeout: 60_000 }).toBe(true);
            expect(decodeURIComponent(kweb(page, `${run}/pnr/6_final.gds`)!.url())).toContain('sta_setup_1.lyrdb');
            expect(fs.readFileSync(path.join(dir, 'sta_setup_1.lyrdb'), 'utf8')).toContain('<report-database>');
        });
});

test.describe('Layout: a large pnr result asks before it is opened (real tool, size setting 0.2 MB)', () => {
    test.skip(!REAL || !HAS_PNR, 'needs E2E_PNR_REAL=1 (a P&R backend and the ORFS image) and the pnr stage in the core registry');
    const getIde = useSharedIde({
        'chips.json': chipsOn('sky130A'),
        '.ide/settings.json': JSON.stringify({ 'lightningflow.layout.largeFileMb': 0.2 }),
    });
    test.beforeEach(({}, testInfo) => allowConsole(testInfo, /Cannot convert undefined or null to object/, 'kweb viewer.js addAccordion: typeof null === "object" on cell meta info (third party)'));

    test('the prompt names the size; Cancel opens nothing; Open anyway opens the real layout',
        { annotation: covers('stage:pnr', 'view:simulation', 'view:layout') }, async () => {
            test.setTimeout(RUN_TIMEOUT + 300_000);
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'pnrbig');
            await runSequencer(page);
            await runPnr(page);
            const gds = path.join(ide.workspace, 'out', 'runs', run, 'pnr', '6_final.gds');
            expect(fs.statSync(gds).size).toBeGreaterThan(0.2 * 1024 * 1024);
            const file = `${run}/pnr/6_final.gds`;
            expect(kweb(page, file)).toBeUndefined();
            await openLayout(page).click();
            const ask = page.locator('.dialogBlock').filter({ hasText: 'Large layout' });
            await expect(ask).toBeVisible();
            await expect(ask).toContainText('loading may take a while');
            await ask.getByRole('button', { name: 'Cancel' }).click();
            await expect(ask).toBeHidden();
            await page.waitForTimeout(1000);
            expect(kweb(page, file), 'Cancel opens nothing').toBeUndefined();
            await expect(openLayout(page)).toBeVisible();
            await openLayout(page).click();
            await ask.getByRole('button', { name: 'Open anyway' }).click();
            await expect.poll(() => !!kweb(page, file), { timeout: 60_000 }).toBe(true);
        });
});

test.describe('Layout: the real pnr command without a P&R backend (PNR_BACKEND = none)', () => {
    test.skip(!HAS_PNR, 'the pnr stage is not in the core registry of this tree');
    const getIde = useSharedIde({ 'scripts/common/flow-stages.json': registryWithoutBackend() });

    test('Run shows the English hint, the stage fails and writes no layout; Layout offers no pnr result',
        { annotation: covers('stage:pnr', 'view:simulation', 'view:layout') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'pnrnone');
            await runSequencer(page);
            await stageRun(page, 'pnr').click();
            await accept(page).click();
            await expect(stageRow(page, 'pnr')).toContainText(HINT, { timeout: 120_000 });
            await expect(stageRow(page, 'pnr').locator('.lf-run-stage-text')).toHaveText('failed');
            await expect(openLayout(page)).toHaveCount(0);
            expect(fs.existsSync(path.join(ide.workspace, 'out', 'runs', run, 'pnr', '6_final.gds'))).toBe(false);
            await ide.openView('layout');
            await expect(ide.sidePanel()).toContainText('GDS');
            await expect(ide.sidePanel()).not.toContainText(`${run}/pnr`);
        });
});
