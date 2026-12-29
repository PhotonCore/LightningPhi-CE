import { strict as assert } from 'assert';
import { test } from 'node:test';
import { StaPath, cornerLabel, fmtMhz, fmtNs, parseSta, pathPoints, sideMet, staLyrdbName, staPathLyrdb } from './sta-result';

const stage = (inst: string | null, cell: string | null, x: number | null, y: number | null, d: number, a: number) =>
    ({ pin: inst ? `${inst}/Q` : 'in', instance: inst, cell, port: !inst, edge: 'rise' as const, delay_ns: d, arrival_ns: a, x_um: x, y_um: y });
const path = (rank: number, slack: number, stages: StaPath['stages'] = [stage('r1', 'dfxtp_1', 5, 5, 0.3, 0.3), stage('r1', 'dfxtp_1', 5, 5, 0.1, 0.4), stage('u2', 'nand2_1', 12.5, 7, 0.2, 0.6)]): StaPath => ({
    rank, kind: 'setup' as const, startpoint: 'r1', endpoint: 'r3', start_clock: 'clk', slack_ns: slack, met: slack >= 0, delay_ns: 0.6, stages,
});
const ok = (extra: Record<string, unknown> = {}) => JSON.stringify({
    schema: 1, stage: 'pnr', pdk: 'sky130hd', status: 'ok', reason: null, corner: 'tt', params: { clock_period_ns: 10 },
    setup: { wns_ns: 0, tns_ns: 0, worst_slack_ns: 9.4, min_period_ns: 0.6, fmax_mhz: 1666.667, critical_clock: 'clk' }, hold: { wns_ns: 0, worst_slack_ns: 0.02 },
    clocks: [{ name: 'clk', period_ns: 10, setup_worst_slack_ns: 9.4, hold_worst_slack_ns: 0.02, fmax_mhz: 1666.667 }],
    paths: { setup: [path(1, 9.4)], hold: [] }, coordinates: true, report: null, ...extra,
});

test('parseSta：ok 结果原样读出，unavailable 带原因', () => {
    const r = parseSta(ok());
    assert.equal(r.status, 'ok');
    assert.equal(r.status === 'ok' && r.setup.worst_slack_ns, 9.4);
    const u = parseSta(JSON.stringify({ schema: 1, stage: 'synth', status: 'unavailable', reason: 'no liberty' }));
    assert.deepEqual([u.status, u.status === 'unavailable' && u.reason], ['unavailable', 'no liberty']);
});

test('parseSta：坏 JSON / 别的 schema / 缺 setup 抛错，不当成没有时序结果', () => {
    assert.throws(() => parseSta('{'), /not valid JSON/);
    assert.throws(() => parseSta(JSON.stringify({ schema: 2 })), /unsupported schema 2/);
    assert.throws(() => parseSta('[]'), /unsupported schema none/);
    assert.throws(() => parseSta(JSON.stringify({ schema: 1, status: 'ok', setup: {}, paths: { setup: [], hold: [] }, clocks: [] })), /missing setup/);
    assert.throws(() => parseSta(JSON.stringify({ ...JSON.parse(ok()), paths: { setup: [] } })), /paths\.hold/);
});

test('fmtNs / fmtMhz：没有的值显示破折号，不是 0', () => {
    assert.equal(fmtNs(null), '—');
    assert.equal(fmtNs(undefined), '—');
    assert.equal(fmtNs(0), '0.000');
    assert.equal(fmtNs(-0.1234), '-0.123');
    assert.equal(fmtMhz(null), '—');
    assert.equal(fmtMhz(1666.667), '1666.7');
});

test('sideMet：最差 slack ≥ 0 才满足', () => {
    assert.equal(sideMet({ worst_slack_ns: 0 }), true);
    assert.equal(sideMet({ worst_slack_ns: -0.001 }), false);
    assert.equal(sideMet(null), undefined);
});

test('pathPoints：跳过没有坐标的级，相邻同一实例合并', () => {
    const p = path(1, 1, [stage(null, null, null, null, 0, 0), stage('r1', 'dfxtp_1', 5, 5, 0.3, 0.3), stage('r1', 'dfxtp_1', 5, 5, 0.1, 0.4), stage('u2', 'nand2_1', 12.5, 7, 0.2, 0.6)]);
    assert.deepEqual(pathPoints(p).map(q => [q.name, q.arrival_ns]), [['r1', 0.4], ['u2', 0.6]]);
});

test('staPathLyrdb：每个实例一个框加一条折线；没有坐标时没有文件内容', () => {
    const xml = staPathLyrdb(path(1, -0.25), 'seq_top')!;
    assert.match(xml, /<top-cell>seq_top<\/top-cell>/);
    assert.match(xml, /<category>setup_1<\/category>/);
    assert.match(xml, /box: \(4\.5,4\.5;5\.5,5\.5\)/);
    assert.match(xml, /box: \(12,6\.5;13,7\.5\)/);
    assert.match(xml, /path: \(5,5;12\.5,7\) w=0\.2/);
    assert.match(xml, /slack -0\.250 ns/);
    assert.equal(staPathLyrdb(path(1, 1, [stage(null, null, null, null, 0, 0)]), 'seq_top'), undefined);
    assert.equal(staLyrdbName({ kind: 'hold', rank: 3 }), 'sta_hold_3.lyrdb');
});

test('staPathLyrdb：名字里的 XML 特殊字符被转义', () => {
    const xml = staPathLyrdb(path(1, 1, [stage('a<b>&"c', 'x', 1, 1, 0, 0)]), 'top&')!;
    assert.ok(!xml.includes('a<b>'));
    assert.match(xml, /top&amp;/);
});

test('cornerLabel：名字带实际条件，没有条件只显示名字，没有名字显示破折号', () => {
    assert.equal(cornerLabel('tt', { temp_c: 25, vdd: 5, liberty: 'x.lib' }), 'tt (25 °C, 5 V)');
    assert.equal(cornerLabel('ff', { temp_c: -40, vdd: 5.5 }), 'ff (-40 °C, 5.5 V)');
    assert.equal(cornerLabel('tt', null), 'tt');
    assert.equal(cornerLabel(null, { temp_c: 25 }), '—');
    const r = parseSta(ok({ corner_info: { temp_c: 25, vdd: 1.8, liberty: 'sky130_fd_sc_hd__tt_025C_1v80.lib' } }));
    assert.equal(r.status === 'ok' && cornerLabel(r.corner, r.corner_info), 'tt (25 °C, 1.8 V)');
});
