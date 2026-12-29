import * as fs from 'fs';
import * as path from 'path';
import { CORE_DIR } from '../support/env';
import { covers, expect, test, useSharedIde } from '../support/fixtures';
import { stages } from '../support/surface';
import { accept, createStageRun, dialog, expectStageState, field, stageRow, stageRun } from '../support/sim';

const runDir = (ws: string, run: string, ...rest: string[]) => path.join(ws, 'out', 'runs', run, ...rest);
const errorsOf = (page: import('@playwright/test').Page, p: string) => field(page, p).locator('[data-testid="stage-params-error"]');
const fill = (page: import('@playwright/test').Page, p: string, v: string) => field(page, p).locator('input').fill(v);

test.describe('Simulation: stage runs from the Run tab', () => {
    const getIde = useSharedIde();

    test('a new stage run lists every stage of the registry, with its environment and missing inputs',
        { annotation: covers('toolbar:simulation/runs/create', ...stages().map(s => s.id).filter(id => id !== 'stage:pnr')) }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'list');
            const rows = await page.locator('.lf-run-stage-row:visible').evaluateAll(els => els.map(e => e.getAttribute('data-stage')));
            // pnr (digital, after the sequencer) is listed only once the sequencer has run: layout-pnr.spec.ts / layout-pnr-real.spec.ts cover that
            expect(rows).toEqual(stages().map(s => s.id.replace('stage:', '')).filter(id => id !== 'pnr'));
            await expect(page.locator('.lf-run-stage-row:visible .lf-run-stage-badge .lf-run-stage-text')).toHaveText(Array(rows.length).fill('planned'));
            // The four siepic stages need a layout / netlist first and say so
            await expect(stageRow(page, 'siepic_drc')).toContainText('Missing input siepic_layout (from example_ring)');
            await expect(stageRow(page, 'siepic_sim')).toContainText('Missing input siepic_netlist');
            await expect(page.locator('.lf-run-results')).toContainText('No result files yet');
            // The run exists in the Runs section
            await ide.openView('simulation');
            await expect(page.locator('#theia-left-side-panel .lf-row-item', { hasText: run })).toBeVisible();
        });

    test('sequencer: the parameter dialog rejects out-of-range and non-numeric values and previews the command',
        { annotation: covers('stage:sequencer') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'seqval');
            await stageRun(page, 'sequencer').click();
            await expect(dialog(page)).toContainText('Parameters: sequencer'.replace('Parameters: ', ''));
            await expect(field(page, 'channels')).toContainText('1 – 16');
            for (const [value, message] of [['99', 'must be between 1 and 16, got 99'], ['0', 'must be between 1 and 16, got 0'], ['abc', 'must be an integer, got string'], ['2.5', 'must be an integer']] as const) {
                await fill(page, 'channels', value);
                await expect(errorsOf(page, 'channels'), value).toContainText(message);
                await expect(accept(page), value).toBeDisabled();
            }
            await fill(page, 'channels', '5');
            await expect(errorsOf(page, 'channels')).toHaveCount(0);
            await fill(page, 'stagger_ticks', '9');
            await expect(errorsOf(page, 'stagger_ticks')).toContainText('must be between 1 and 4');
            await expect(accept(page)).toBeDisabled();
            await fill(page, 'stagger_ticks', '2');
            await field(page, 'synth').locator('input[type="checkbox"]').check();
            await expect(dialog(page).locator('[data-testid="stage-params-command"]')).toHaveText(`python3 examples/sequencer/run.py --run out/runs/${run} --channels '5' --stagger-ticks '2' --synth`);
            await expect(accept(page)).toBeEnabled();
            await page.locator('.dialogControl .theia-button.secondary').click();
            await expect(dialog(page)).toBeHidden();
            // Cancel starts nothing
            expect(fs.existsSync(runDir(ide.workspace, run, 'sequencer'))).toBe(false);
            await expect(stageRow(page, 'sequencer').locator('.lf-run-stage-text')).toHaveText('planned');
        });

    test('sequencer: run with channels = 3, stagger = 2 reaches ready; stage.json, report and log are written; a ready stage offers no second Run',
        { annotation: covers('stage:sequencer') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'seq');
            await stageRun(page, 'sequencer').click();
            await fill(page, 'channels', '3');
            await fill(page, 'stagger_ticks', '2');
            await accept(page).click();
            await expectStageState(page, 'sequencer', 'ready');
            const stage = JSON.parse(fs.readFileSync(runDir(ide.workspace, run, 'sequencer', 'stage.json'), 'utf8'));
            expect(stage).toMatchObject({ status: 'ok', params: { channels: 3, stagger_ticks: 2 }, metrics: { constraints_met: true, sim_passed: true, rtl_passed: true } });
            const report = JSON.parse(fs.readFileSync(runDir(ide.workspace, run, 'sequencer', 'report', 'report.json'), 'utf8'));
            expect(JSON.stringify(report)).toContain('constraints_met');
            expect(fs.existsSync(runDir(ide.workspace, run, 'sequencer', 'rtl', 'stagger_seq.vcd'))).toBe(true);
            expect(fs.readFileSync(runDir(ide.workspace, run, 'sequencer', 'stage.log'), 'utf8').length).toBeGreaterThan(0);
            await expect(stageRun(page, 'sequencer')).toHaveCount(0);
            // The stage name opens its stage.json in the editor
            await stageRow(page, 'sequencer').locator('a.lf-link').first().click();
            await expect(ide.mainTabs().filter({ hasText: 'stage.json' })).toBeVisible();
        });

    test('sequencer: a rejected value (stagger = 3) ends failed with the reason; fixing the value and running again reaches ready',
        { annotation: covers('stage:sequencer') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'seqfail');
            await stageRun(page, 'sequencer').click();
            await fill(page, 'channels', '2');
            await fill(page, 'stagger_ticks', '3');
            await accept(page).click();
            await expectStageState(page, 'sequencer', 'failed');
            await expect(stageRow(page, 'sequencer').locator('.lf-run-stage-reason')).not.toBeEmpty();
            await expect(stageRow(page, 'sequencer').locator('.lf-run-stage-reason')).toContainText(`exited with code 1; see .ide-stage-${run}-sequencer.log`);
            expect(fs.readFileSync(path.join(ide.workspace, 'out', 'runs', `.ide-stage-${run}-sequencer.log`), 'utf8')).toMatch(/\(1, 2, 4\).*3/);
            // Run again: the button is back, a valid value succeeds
            await stageRun(page, 'sequencer').click();
            await fill(page, 'channels', '2');
            await fill(page, 'stagger_ticks', '4');
            await accept(page).click();
            await expectStageState(page, 'sequencer', 'ready');
            expect(JSON.parse(fs.readFileSync(runDir(ide.workspace, run, 'sequencer', 'stage.json'), 'utf8')).params).toMatchObject({ channels: 2, stagger_ticks: 4 });
        });

    test('amplifier: out-of-range values are rejected; a valid run reports gain and bandwidth against the targets',
        { annotation: covers('stage:amplifier') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'amp');
            await stageRun(page, 'amplifier').click();
            await fill(page, 'supply_v', '9');
            await expect(errorsOf(page, 'supply_v')).toContainText('must be between 1 and 5');
            await fill(page, 'w_um', '0.1');
            await expect(errorsOf(page, 'w_um')).toContainText('must be between 0.5 and 1000');
            await fill(page, 'l_um', 'wide');
            await expect(errorsOf(page, 'l_um')).toContainText('must be a finite number, got string');
            await expect(accept(page)).toBeDisabled();
            await fill(page, 'supply_v', '1.8');
            await fill(page, 'w_um', '10');
            await fill(page, 'l_um', '1');
            await fill(page, 'target_gain_db', '14');
            await fill(page, 'target_bw_mhz', '10');
            await expect(accept(page)).toBeEnabled();
            await accept(page).click();
            await expectStageState(page, 'amplifier', 'ready');
            const report = JSON.parse(fs.readFileSync(runDir(ide.workspace, run, 'amplifier', 'report.json'), 'utf8'));
            expect(JSON.stringify(report)).toMatch(/pass/);
            for (const f of ['amp.cir', 'sim.log', 'ac.dat', 'stage.json']) {
                expect(fs.existsSync(runDir(ide.workspace, run, 'amplifier', f)), f).toBe(true);
            }
            expect(fs.readFileSync(runDir(ide.workspace, run, 'amplifier', 'amp.cir'), 'utf8')).toMatch(/^vin in 0 dc 0 ac 1/m);
        });

    test('example_ring: radius and gap are range-checked; a valid ring is generated as GDS',
        { annotation: covers('stage:example_ring') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'ring');
            await stageRun(page, 'example_ring').click();
            await fill(page, 'r_um', '1');
            await expect(errorsOf(page, 'r_um')).toContainText('must be between 2 and 50');
            await fill(page, 'g_um', '3');
            await expect(errorsOf(page, 'g_um')).toContainText('must be between 0.05 and 1');
            await fill(page, 'chip', '-bad name');
            await expect(errorsOf(page, 'chip')).not.toHaveCount(0);
            await expect(accept(page)).toBeDisabled();
            await fill(page, 'r_um', '10');
            await fill(page, 'g_um', '0.2');
            await fill(page, 'chip', '');
            await accept(page).click();
            await expectStageState(page, 'example_ring', 'ready');
            expect(fs.statSync(runDir(ide.workspace, run, 'example_ring', 'ring.gds')).size).toBeGreaterThan(1000);
        });

    test('siepic: DRC, verify, netlist and simulation run in sequence on the generated ring and show their summaries and the S-parameter plot',
        { annotation: covers('stage:example_ring', 'stage:siepic_drc', 'stage:siepic_verify', 'stage:siepic_netlist', 'stage:siepic_sim') }, async () => {
            test.slow();
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'siepic');
            await stageRun(page, 'example_ring').click();
            await accept(page).click();
            await expectStageState(page, 'example_ring', 'ready');
            for (const [stage, param, value] of [['siepic_drc', 'gds', 'example_ring/ring.gds'], ['siepic_verify', 'gds', 'example_ring/ring.gds'], ['siepic_netlist', 'gds', 'example_ring/ring.gds']] as const) {
                await stageRun(page, stage).click();
                await fill(page, param, value);
                await accept(page).click();
                await expectStageState(page, stage, 'ready');
            }
            await stageRun(page, 'siepic_sim').click();
            await fill(page, 'netlist', 'siepic_netlist/netlist.spi');
            await fill(page, 'lambda_min_nm', '1500');
            await fill(page, 'lambda_max_nm', '1600');
            await fill(page, 'n_points', '500');
            await accept(page).click();
            await expectStageState(page, 'siepic_sim', 'ready');
            await expect(page.locator('[data-testid="siepic-result"]').nth(0)).toContainText('EBeam rule check: no violations');
            await expect(page.locator('[data-testid="siepic-result"]').nth(1)).toContainText('Layout verification: 0 errors');
            await expect(page.locator('[data-testid="siepic-result"]').nth(2)).toContainText('Netlist: 10 components');
            await expect(page.locator('[data-testid="siepic-result"]').nth(3)).toContainText('S-parameters: 500 points');
            await expect(page.locator('[data-testid="siepic-sparams"]')).toBeVisible();
            for (const f of ['siepic_drc/drc.json', 'siepic_verify/verify.json', 'siepic_netlist/netlist.spi', 'siepic_netlist/netlist.json', 'siepic_sim/sparams.json']) {
                expect(fs.existsSync(runDir(ide.workspace, run, f)), f).toBe(true);
            }
        });

    test('siepic: a layout path outside the run directory is refused by the form; a missing file ends the stage failed with a reason',
        { annotation: covers('stage:siepic_drc') }, async () => {
            const ide = getIde();
            const { page } = ide;
            await createStageRun(ide, 'badpath');
            await stageRun(page, 'siepic_drc').click();
            for (const bad of ['../../etc/passwd.gds', '/abs/ring.gds', 'ring.txt']) {
                await fill(page, 'gds', bad);
                await expect(errorsOf(page, 'gds'), bad).not.toHaveCount(0);
                await expect(accept(page)).toBeDisabled();
            }
            await fill(page, 'gds', 'nothing/here.gds');
            await expect(accept(page)).toBeEnabled();
            await accept(page).click();
            await expectStageState(page, 'siepic_drc', 'failed');
        });

    test('pds_build: the task form (device, method, template, parameters) is validated and a straight waveguide is built into layout.gds',
        { annotation: covers('stage:pds_build') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const run = await createStageRun(ide, 'pds');
            await stageRun(page, 'pds_build').click();
            await expect(accept(page)).toBeDisabled();
            await fill(page, 'task.device', '9bad');
            await expect(errorsOf(page, 'task.device')).not.toHaveCount(0);
            await fill(page, 'task.device', 'wg');
            await field(page, 'task.method').locator('select').selectOption('parametric');
            await fill(page, 'task.template', 'straight');
            await fill(page, 'task.params.length', '0.1');
            await expect(accept(page)).toBeEnabled();
            await fill(page, 'task.params.length', '-5');
            await expect(errorsOf(page, 'task.params.length')).toContainText('must be between 0 and 100000');
            await expect(accept(page)).toBeDisabled();
            await fill(page, 'task.params.length', '25');
            await accept(page).click();
            await expectStageState(page, 'pds_build', 'ready');
            expect(fs.statSync(runDir(ide.workspace, run, 'pds_build', 'layout.gds')).size).toBeGreaterThan(500);
            expect(JSON.parse(fs.readFileSync(runDir(ide.workspace, run, 'pds_build', 'result.json'), 'utf8'))).toBeTruthy();
        });

    test('Runs section: several runs are listed and selecting one opens its own Run tab with its own states',
        { annotation: covers('view:simulation') }, async () => {
            const ide = getIde();
            const { page } = ide;
            const a = await createStageRun(ide, 'swa');
            await stageRun(page, 'amplifier').click();
            await accept(page).click();
            await expectStageState(page, 'amplifier', 'ready');
            const b = await createStageRun(ide, 'swb');
            await expect(stageRow(page, 'amplifier').locator('.lf-run-stage-text')).toHaveText('planned');
            await ide.openView('simulation');
            const row = (id: string) => page.locator('#theia-left-side-panel .lf-row-item', { hasText: id });
            await expect(row(a)).toBeVisible();
            await expect(row(b)).toBeVisible();
            await row(a).click();
            await expect(ide.mainTabs().filter({ hasText: `Run: ${a}` })).toBeVisible();
            await expect(stageRow(page, 'amplifier').locator('.lf-run-stage-text')).toHaveText('ready');
            await row(b).click();
            await expect(stageRow(page, 'amplifier').locator('.lf-run-stage-text')).toHaveText('planned');
        });
});

/** The core registry with the sequencer stage written as `env: cluster`, the alias the design repository accepts for `slurm` */
function registryWithClusterEnv(): string {
    const reg = JSON.parse(fs.readFileSync(path.join(CORE_DIR, 'scripts', 'common', 'flow-stages.json'), 'utf8'));
    reg.stages.find((s: { id: string }) => s.id === 'sequencer').env = 'cluster';
    return JSON.stringify(reg, null, 1);
}

test.describe('Simulation: a stage with env cluster', () => {
    const getIde = useSharedIde({ 'scripts/common/flow-stages.json': registryWithClusterEnv() });

    test('the registry is accepted and the stage row shows the batch execution class',
        { annotation: covers('view:simulation') }, async () => {
            const { page } = getIde();
            await createStageRun(getIde(), 'cluster');
            await expect(stageRow(page, 'sequencer').locator('.lf-run-stage-label')).toContainText('batch');
            await expect(stageRow(page, 'sequencer').locator('.lf-run-stage-label')).not.toContainText('cluster');
        });
});
