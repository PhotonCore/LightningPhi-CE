import { strict as assert } from 'assert';
import { test } from 'node:test';
import { EXAMPLES, VERIFY_STAGES, amplifierSummary, chainParams, pdsTaskOf, sequencerSummary } from './examples';
import { FlowStage } from './flow-stages';
import { siblingLayerPropsPath } from './layout-protocol';

const mk = (id: string, inputs: FlowStage['inputs'], outputs: FlowStage['outputs']): FlowStage => ({
    id, domain: 'photonic', label: id, command: 'x --run {run}', requires: [], after: [], inputs, outputs, env: 'container', approval: false, needsDesign: false, produces: ['json'],
});

function stages(): Map<string, FlowStage> {
    return new Map([
        mk('example_ring', [], [{ kind: 'siepic_layout', file: 'ring.gds' }]),
        mk('siepic_drc', [{ kind: 'siepic_layout', need: 'required', param: 'gds' }], [{ kind: 'siepic_drc', file: 'drc.json' }]),
        mk('siepic_netlist', [{ kind: 'siepic_layout', need: 'required', param: 'gds' }], [{ kind: 'siepic_netlist', file: 'netlist.spi' }, { kind: 'siepic_netlist', file: 'netlist.json' }]),
        mk('siepic_sim', [{ kind: 'siepic_netlist', need: 'required', param: 'netlist' }], [{ kind: 'siepic_sparams', file: 'sparams.json' }]),
    ].map(s => [s.id, s]));
}

test('三个示例的环节与缺省参数', () => {
    assert.deepEqual([EXAMPLES.digital.stage, EXAMPLES.digital.params], ['sequencer', { channels: 4, stagger_ticks: 4 }]);
    assert.deepEqual([EXAMPLES.optical.stage, EXAMPLES.optical.params], ['example_ring', { r_um: 10, g_um: 0.2 }]);
    assert.deepEqual([EXAMPLES.analog.stage, EXAMPLES.analog.params], ['amplifier', { target_gain_db: 14, target_bw_mhz: 10 }]);
    assert.deepEqual([EXAMPLES.digital.open, EXAMPLES.optical.open, EXAMPLES.analog.open], ['export/core.sv', 'ring.gds', 'amp.cir']);
    assert.deepEqual([...VERIFY_STAGES], ['siepic_drc', 'siepic_verify', 'siepic_netlist', 'siepic_sim']);
});

test('验证链：前一环节的产物按输入声明接给后一环节', () => {
    const s = stages();
    const ring = s.get('example_ring')!;
    const drc = chainParams(s.get('siepic_drc')!, [ring]);
    assert.deepEqual(drc, { params: { gds: 'example_ring/ring.gds' }, missing: [] });
    const net = chainParams(s.get('siepic_netlist')!, [ring, s.get('siepic_drc')!]);
    assert.deepEqual(net.params, { gds: 'example_ring/ring.gds' });
    const sim = chainParams(s.get('siepic_sim')!, [ring, s.get('siepic_drc')!, s.get('siepic_netlist')!]);
    assert.deepEqual(sim, { params: { netlist: 'siepic_netlist/netlist.spi' }, missing: [] });
});

test('验证链：前面没有产出所需 kind 时列出缺的输入，不猜路径', () => {
    const sim = chainParams(stages().get('siepic_sim')!, [stages().get('example_ring')!]);
    assert.deepEqual(sim.params, {});
    assert.deepEqual(sim.missing, ['siepic_netlist (netlist)']);
});

test('序列发生器摘要：约束判定、通道数与错开 tick', () => {
    assert.deepEqual(sequencerSummary({ constraints_met: true, channels: 4, stagger_ticks: 4, missing: [] }),
        { constraintsMet: true, line: 'constraints_met: true · 4 channels, 4 tick stagger' });
    assert.equal(sequencerSummary({ constraints_met: null, missing: ['rtl'] })!.constraintsMet, undefined);
    assert.match(sequencerSummary({ constraints_met: null, missing: ['rtl'] })!.line, /unknown \(missing: rtl\)/);
    assert.equal(sequencerSummary('x'), undefined);
});

test('放大器摘要：判定、增益、带宽', () => {
    assert.deepEqual(amplifierSummary({ verdict: 'pass', metrics: { dc_gain_db: 15.234, bw_3db_hz: 12.5e6 } }),
        { verdict: 'pass', line: 'verdict: pass · gain: 15.23 dB · bandwidth: 12.500 MHz' });
    assert.match(amplifierSummary({ verdict: 'fail', metrics: { dc_gain_db: 3, bw_3db_hz: null } })!.line, /bandwidth: n\/a/);
    assert.equal(amplifierSummary(null), undefined);
});

test('光学示例在 PDS 里留的器件任务：参数取自示例参数，其它示例没有', () => {
    assert.deepEqual(pdsTaskOf(EXAMPLES.optical), {
        schema: 1, device: 'example_ring', method: 'parametric', solver: 'gdsfactory', template: 'ring_single', params: { radius: 10, gap: 0.2 }, objectives: [],
    });
    assert.equal(EXAMPLES.optical.pds!.params.radius, EXAMPLES.optical.params.r_um);
    assert.equal(EXAMPLES.optical.pds!.params.gap, EXAMPLES.optical.params.g_um);
    assert.equal(pdsTaskOf(EXAMPLES.digital), undefined);
    assert.equal(pdsTaskOf(EXAMPLES.analog), undefined);
});

test('siblingLayerPropsPath: the .lyp that Home opens the example layout with is the one next to it, same name, any layout extension', () => {
    assert.equal(siblingLayerPropsPath('/w/out/runs/r1/example_ring/ring.gds'), '/w/out/runs/r1/example_ring/ring.lyp');
    assert.equal(siblingLayerPropsPath('/w/a.GDS'), '/w/a.lyp');
    assert.equal(siblingLayerPropsPath('/w/a.gds.gz'), '/w/a.lyp');
    assert.equal(siblingLayerPropsPath('/w/a.b.oas'), '/w/a.b.lyp');
});
