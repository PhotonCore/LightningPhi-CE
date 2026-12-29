import { strict as assert } from 'assert';
import { test } from 'node:test';
import { StageRead } from './run-stage';
import { buildSparamsChart, parseSiepicDrc, siepicSummary } from './siepic-result';

const ok = (metrics: Record<string, unknown>) => ({ status: 'ok', metrics } as unknown as StageRead);

test('parseSiepicDrc：形状不对返回 undefined，不当作 0 个违规', () => {
    assert.equal(parseSiepicDrc('nope'), undefined);
    assert.equal(parseSiepicDrc('{"violations_total": -1, "by_rule": []}'), undefined);
    assert.equal(parseSiepicDrc('{"violations_total": 1}'), undefined);
    assert.deepEqual(parseSiepicDrc('{"violations_total": 2, "by_rule": [{"rule":"a","count":2},{"x":1}], "rules_total": 12, "input_sha256": "ab"}'),
        { total: 2, byRule: [{ rule: 'a', count: 2, description: undefined }], rulesTotal: 12, topCell: undefined, inputSha256: 'ab' });
});

test('siepicSummary：四个环节各取自己的 metrics；失败 / 没跑完 / 别的环节 undefined', () => {
    assert.deepEqual(siepicSummary('siepic_drc', ok({ verdict: 'fail', violations_total: 3, by_rule: [{ rule: 'w', count: 3 }, { rule: 'z', count: 0 }] })),
        { stage: 'siepic_drc', tone: 'bad', violations: 3, rules: ['w: 3'] });
    assert.deepEqual(siepicSummary('siepic_verify', ok({ verdict: 'pass', errors_total: 0, components: 5, connectivity_ok: true })),
        { stage: 'siepic_verify', tone: 'good', errors: 0, components: 5, connected: true });
    assert.deepEqual(siepicSummary('siepic_netlist', ok({ verdict: 'pass', n_components: 4, n_nets: 6, total_wg_length_um: 120.5, offprocess_components: ['mod1'] })),
        { stage: 'siepic_netlist', tone: 'good', components: 4, nets: 6, wgLengthUm: 120.5, offProcess: ['mod1'] });
    assert.deepEqual(siepicSummary('siepic_sim', ok({ verdict: 'pass', n_points: 100, n_ports: 4, wavelength_range_nm: [1500, 1600] })),
        { stage: 'siepic_sim', tone: 'good', points: 100, rangeNm: [1500, 1600], ports: 4 });
    assert.equal(siepicSummary('siepic_drc', { status: 'failed', metrics: { verdict: 'fail' } } as unknown as StageRead), undefined);
    assert.equal(siepicSummary('siepic_drc', ok({ verdict: 'pass' })), undefined);
    assert.equal(siepicSummary('pic', ok({ verdict: 'pass', violations_total: 0 })), undefined);
    assert.equal(siepicSummary('siepic_drc', undefined), undefined);
});

test('buildSparamsChart：每个端口对一条曲线；长度对不上 / 不是 JSON 抛错', () => {
    const c = buildSparamsChart(JSON.stringify({ wavelength_nm: [1500, 1550], pairs: { S_1_2: { i: 1, j: 2, t_db: [-3, -4] }, S_2_1: { i: 2, j: 1, t_db: [-3.1, -4.1] } } }));
    assert.deepEqual(c.series, [{ label: 'S12', points: [[1500, -3], [1550, -4]] }, { label: 'S21', points: [[1500, -3.1], [1550, -4.1]] }]);
    assert.throws(() => buildSparamsChart(JSON.stringify({ wavelength_nm: [1500], pairs: { S_1_2: { i: 1, j: 2, t_db: [1, 2] } } })), /S_1_2/);
    assert.throws(() => buildSparamsChart('x'), /not valid JSON/);
    assert.throws(() => buildSparamsChart('{}'), /expected/);
});
