/** pdk_info：已装 PDK、各芯片当前选择、profile 摘要；只读，不含 PDK 文件内容 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseChips } from './chips';
import { describeChips } from './chip-process-view';
import { BUILTIN_PDK_CAPABILITIES } from './pdk-capabilities';
import { PDK_INFO_DEFINITION, PDK_INFO_PROMPT, buildPdkInfo } from './pdk-info';

const caps = BUILTIN_PDK_CAPABILITIES.map(c => ({ ...c, installed: ['sky130A', 'siepic-ebeam', 'gdsfactory-generic'].includes(c.id) }));
const chips = (list: unknown[]) => {
    const r = parseChips(JSON.stringify({ schema: 2, chips: list }));
    assert.deepEqual(r.errors, []);
    return describeChips(r.config, { installed: new Set(caps.filter(c => c.installed).map(c => c.id)), capabilities: caps });
};

test('已装 / 未装分开；已装项带 profile 摘要；siepic-ebeam 的芯片框在摘要里', () => {
    const r = buildPdkInfo(caps, chips([{ name: 'pic', kind: 'pic', pdk: 'siepic-ebeam', paths: ['pic/**'] }]));
    assert.deepEqual(r.installed.map(i => i.id).sort(), ['gdsfactory-generic', 'siepic-ebeam', 'sky130A']);
    assert.ok(r.not_installed.includes('ihp-sg13g2'));
    assert.deepEqual(r.installed.find(i => i.id === 'siepic-ebeam')!.layout_profile!.chip_frame.default_um, [605, 410]);
    const sel = r.selected[0];
    assert.equal(sel.chip, 'pic');
    assert.equal(sel.pdk, 'siepic-ebeam');
    assert.equal(sel.installed, true);
    assert.equal(sel.fabricable, true);
    assert.equal(sel.source, 'legacy');
});

test('选了未装的 PDK：installed=false，带提示；没有 chips.json：selected 为空并带原因', () => {
    const r = buildPdkInfo(caps, chips([{ name: 'afe', kind: 'analog', pdk: 'ihp-sg13g2', paths: ['afe/**'] }]));
    assert.equal(r.selected[0].installed, false);
    assert.match(r.selected[0].notices[0], /not installed/);
    const none = buildPdkInfo(caps, [], 'chips.json: not found');
    assert.deepEqual(none.selected, []);
    assert.equal(none.chips_error, 'chips.json: not found');
});

test('能力表之外的 PDK（如保密）：installed=unknown，没有 layout_profile，不抛', () => {
    const r = buildPdkInfo(caps, chips([{ name: 'eic', kind: 'digital', pdk: 'secret-pdk', paths: ['eic/**'] }]));
    assert.equal(r.selected[0].installed, 'unknown');
    assert.equal(r.selected[0].layout_profile, undefined);
});

test('结果里不含 PDK 文件内容：能力表之外的字段（source 路径、limits 原文、tree_digest）不进输出', () => {
    const withTree = caps.map(c => ({ ...c, tree_digest: 'TREEDIGEST-' + c.id, note: 'NOTE-TEXT', limits: [{ key: 'k', value: 1, kind: 'documented' as const, source: 'SOURCE-REF' }] }));
    const text = JSON.stringify(buildPdkInfo(withTree, chips([{ name: 'pic', kind: 'pic', pdk: 'siepic-ebeam', paths: ['pic/**'] }])));
    for (const s of ['TREEDIGEST-', 'NOTE-TEXT', 'SOURCE-REF']) {
        assert.ok(!text.includes(s), s);
    }
});

test('工具定义：只读、无参数；说明里要求通过 “Change…” 由用户换，提示词不让 Agent 写 chips.json', () => {
    assert.equal(PDK_INFO_DEFINITION.id, 'lightningagent_pdk_info');
    assert.deepEqual(PDK_INFO_DEFINITION.parameters.required, []);
    assert.match(PDK_INFO_DEFINITION.description, /Read-only/);
    assert.match(PDK_INFO_PROMPT, /cannot change the PDK/);
});
