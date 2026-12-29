import { strict as assert } from 'assert';
import { test } from 'node:test';
import { PhotonicsHealth } from '../../common/toolchain-protocol';
import { healthView } from './toolchain-health';

const tool = (name: string, ok: boolean, required = true, version: string | null = '1.0', error: string | null = null) => ({ name, version: ok ? version : null, ok, required, error });

test('healthView: 全部 ok，可选工具单列', () => {
    const h: PhotonicsHealth = { available: true, ok: true, tools: [tool('gdsfactory', true), tool('femwell', true), tool('sax', true), tool('klayout', true, false, '0.30'), tool('meep', false, false)] };
    const v = healthView(h);
    assert.ok(v.ok);
    assert.deepEqual(v.required.map(t => [t.name, t.found, t.version]), [['gdsfactory', true, '1.0'], ['femwell', true, '1.0'], ['sax', true, '1.0']]);
    assert.deepEqual(v.optional.map(t => [t.name, t.found]), [['klayout', true], ['meep', false]]);
});

test('healthView: 必需工具失败，version 取 error；可选缺失不影响总状态', () => {
    const h: PhotonicsHealth = { available: true, ok: false, tools: [tool('gdsfactory', true), tool('femwell', false, true, null, 'ImportError: gmsh'), tool('sax', true), tool('meep', false, false)] };
    const v = healthView(h);
    assert.equal(v.ok, false);
    assert.equal(v.required[1].found, false);
    assert.equal(v.required[1].version, 'ImportError: gmsh');
    const okOnlyOptionalMissing = healthView({ ...h, ok: true, tools: [tool('gdsfactory', true), tool('femwell', true), tool('sax', true), tool('meep', false, false)] });
    assert.ok(okOnlyOptionalMissing.ok);
});

test('healthView: 脚本整体失败（环境未建）时总状态 failed，没有工具行', () => {
    const v = healthView({ available: true, ok: false, tools: [], error: '环境未建，先运行 start' });
    assert.equal(v.ok, false);
    assert.deepEqual(v.required, []);
    assert.deepEqual(v.optional, []);
});
