/** 视图里“当前 PDK 及来源”的显示模型（设计稿 §4）：三种来源、两类提示、旧版 chips.json 的兼容 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseChips } from './chips';
import { describeChips, contextLine, noticeText } from './chip-process-view';
import { processDigest } from './process-digest';

function block(over: Record<string, unknown> = {}): Record<string, unknown> {
    const b: Record<string, unknown> = {
        pdk: 'ihp-sg13g2', variant: 'bicmos', allow: { drv_variant: ['bicmos'] }, options: {},
        basis_ref: 'reqs/x.req.json#process_plan/afe@rev3', confirmed: { by: 'alice', at: '2026-12-20T00:00:00Z', rev: 3 }, pdk_digest: 'aaaa', ...over,
    };
    b.digest = processDigest(b);
    return b;
}

function parse(chips: unknown[]) {
    const r = parseChips(JSON.stringify({ schema: 2, chips }));
    assert.deepEqual(r.errors, []);
    return r.config;
}

const CHIP = { name: 'afe', kind: 'analog', pdk: 'ihp-sg13g2', paths: ['analog/**'] };

test('来源：已确认 / 旧版配置 / 手改 / 未确认各有固定文字', () => {
    const cfg = parse([
        { ...CHIP, process: block() },
        { ...CHIP, name: 'old', pdk: 'sky130A' },
        { ...CHIP, name: 'hand', process: { ...block(), variant: 'cmos' } },
        { ...CHIP, name: 'prop', process: block({ confirmed: null }) },
    ]);
    const [a, b, c, d] = describeChips(cfg);
    assert.equal(contextLine(a), 'PDK ihp-sg13g2 bicmos · Source: confirmed (requirements rev 3, alice)');
    assert.equal(a.source, 'confirmed');
    assert.equal(contextLine(b), 'PDK sky130A · Source: legacy configuration, not confirmed');
    assert.equal(b.source, 'legacy');
    assert.equal(contextLine(c), 'PDK ihp-sg13g2 cmos · Source: edited by hand');
    assert.equal(c.source, 'hand', 'digest 与块内容不符 = 手改，不能显示“已确认”');
    assert.equal(d.source, 'unconfirmed');
    assert.equal(contextLine(d), 'PDK ihp-sg13g2 bicmos · Source: not confirmed');
});

test('依据与 gap：只读展示 basis_ref / allow / options / 确认记录，gap 取自调用方给的需求表可行性项', () => {
    const cfg = parse([{ ...CHIP, process: block({ options: { wavelength_band: 'te1550' } }) }]);
    const [a] = describeChips(cfg, { gaps: { afe: ['gap · pn_modulator: no PN modulator in this PDK'] } });
    assert.deepEqual(a.detail.map(d => d.id), ['basis', 'allowed', 'options', 'confirmed']);
    assert.match(a.detail[1].value, /drv_variant ∈ \{bicmos\}/);
    assert.deepEqual(a.gaps, ['gap · pn_modulator: no PN modulator in this PDK']);
});

test('提示：已登记未安装（带 PDK 根）；pdk_digest 与已装 PDK 不一致；不知道就不提示', () => {
    const cfg = parse([{ ...CHIP, process: block() }, { ...CHIP, name: 'pic', kind: 'pic', pdk: 'gdsfactory-generic', paths: ['pic/**'] }]);
    const none = describeChips(cfg, {});
    assert.deepEqual(none.map(c => c.notices), [[], []], '没给本机 PDK 状态：不误报');
    const [a, pic] = describeChips(cfg, { pdkRoot: '/pdks', installed: new Set() });
    assert.equal(noticeText(a.notices[0]), 'PDK ihp-sg13g2 is registered but not installed (root /pdks)');
    assert.deepEqual(pic.notices, [], '内置的 gdsfactory 通用 PDK 不需要装进 PDK 根');
    const [ok] = describeChips(cfg, { installed: new Set(['ihp-sg13g2']), capabilities: [{ id: 'ihp-sg13g2', tree_digest: 'aaaa' }] });
    assert.deepEqual(ok.notices, []);
    const [stale] = describeChips(cfg, { installed: new Set(['ihp-sg13g2']), capabilities: [{ id: 'ihp-sg13g2', tree_digest: 'bbbb' }] });
    assert.equal(stale.notices[0].kind, 'pdk-changed');
    assert.equal(noticeText(stale.notices[0]), 'PDK content has changed; conclusions that depend on it are out of date');
});

test('E3：无 process 块的旧 chips.json 只显示旧版配置，且不带提示 / gap', () => {
    const r = parseChips(JSON.stringify({ chips: [CHIP] }));
    const [a] = describeChips(r.config, { installed: new Set(['ihp-sg13g2']) });
    assert.equal(a.source, 'legacy');
    assert.deepEqual([a.gaps, a.notices], [[], []]);
    assert.deepEqual(describeChips(undefined), []);
});

test('hybrid：process.hybrid 与 theory_devices 进视图模型（常驻“混合”标记的依据）；没有则无', () => {
    const mk = (extra: Record<string, unknown>): string => {
        const b: Record<string, unknown> = { pdk: 'siepic-ebeam', variant: null, allow: {}, options: {}, confirmed: { by: 'k', at: 'T', rev: 0 }, source: 'ui', ...extra };
        b.digest = processDigest(b);
        return JSON.stringify({ schema: 2, chips: [{ name: 'pic', kind: 'pic', pdk: 'siepic-ebeam', paths: ['pic/**'], process: b }] });
    };
    const ctx = (t: string) => describeChips(parseChips(t).config, {})[0];
    assert.deepEqual(ctx(mk({ hybrid: true, theory_devices: ['photodetector', 'pn_modulator'] })).hybrid, { theory: ['photodetector', 'pn_modulator'] });
    assert.equal(ctx(mk({})).hybrid, undefined);
});
