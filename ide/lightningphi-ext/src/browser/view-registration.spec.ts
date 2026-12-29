import { strict as assert } from 'assert';
import { test } from 'node:test';
import { Container } from '@theia/core/shared/inversify';
import { bindContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { Widget } from '@theia/core/lib/browser';
import { ViewRegistration, ViewRegistry, bindViewRegistration } from './view-registration';

const registry = (...regs: ViewRegistration[]): ViewRegistry => {
    const r = new ViewRegistry();
    (r as unknown as { provider: unknown }).provider = { getContributions: () => regs };
    return r;
};
const widget = (id: string): Widget => ({ id }) as unknown as Widget;

test('导航栏顺序：按 order 排，没写 order 的在后面，Theia 自带视图最后', () => {
    const r = registry(
        { id: 'b', viewId: 'v-b', order: 20 }, { id: 'c', viewId: 'v-c' }, { id: 'a', viewId: 'v-a', order: 10 });
    assert.deepEqual(r.leftOrder, ['v-a', 'v-b', 'v-c', 'explorer-view-container', 'scm-view-container', 'search-view-container', 'vsx-extensions-view-container']);
    assert.equal(r.firstViewId, 'v-a');
});

test('同 id 多次登记合并：数组并集、match 取或、order 取第一个有值的', () => {
    const r = registry(
        { id: 'pds', viewId: 'v-pds', order: 50, mainAreaIds: ['w1'], refreshable: ['p1'], homeModules: ['pds'] },
        { id: 'pds', viewId: 'v-pds', mainAreaIds: ['w2'], mainAreaIdPrefixes: ['x:'], match: w => w.id === 'm' });
    assert.equal(r.registrations.length, 1);
    assert.equal(r.registrations[0].order, 50);
    for (const id of ['w1', 'w2', 'x:1', 'm']) {
        assert.equal(r.scopeOfWidget(widget(id)), 'pds', id);
    }
    assert.equal(r.scopeOfWidget(widget('other')), 'code');
    assert.ok(r.isRefreshable('p1'));
    assert.ok(!r.isRefreshable('p2'));
});

test('范围与侧栏视图互查；没登记的视图、范围回到 code / 资源管理器', () => {
    const r = registry({ id: 'sim', viewId: 'v-sim' });
    assert.equal(r.scopeOfView('v-sim'), 'sim');
    assert.equal(r.scopeOfView('scm-view-container'), 'code');
    assert.equal(r.viewOfScope('sim'), 'v-sim');
    assert.equal(r.viewOfScope('gone'), 'explorer-view-container');
});

test('Home 目标只来自登记；没登记的模块没有目标', () => {
    const r = registry({ id: 'layout', viewId: 'v-layout', homeModules: ['picdown', 'implementation'] }, { id: 'agent', viewId: 'v-agent', homeModules: ['agent'] });
    assert.equal(r.homeTarget('picdown'), 'v-layout');
    assert.equal(r.homeTarget('implementation'), 'v-layout');
    assert.equal(r.homeTarget('jointverify'), undefined);
    assert.deepEqual(r.homeModules, ['picdown', 'implementation', 'agent']);
    assert.ok(r.hasView('v-agent'));
    assert.ok(!r.hasView('v-none'));
});

test('creatable / emptyHint', () => {
    const r = registry({ id: 'a', viewId: 'v-a', creatable: ['p'], emptyHint: () => 'hint' });
    assert.ok(r.isCreatable('p'));
    assert.ok(!r.isCreatable('q'));
    assert.equal(r.emptyHint('a'), 'hint');
    assert.equal(r.emptyHint('none'), undefined);
});

test('经 Theia 的 bindContributionProvider 装配：ViewRegistry 读到容器里所有登记', () => {
    const c = new Container();
    bindContributionProvider(c.bind.bind(c), ViewRegistration);
    c.bind(ViewRegistry).toSelf().inSingletonScope();
    bindViewRegistration(c.bind.bind(c), { id: 'x', viewId: 'v-x', order: 2 });
    bindViewRegistration(c.bind.bind(c), { id: 'y', viewId: 'v-y', order: 1 });
    assert.deepEqual(c.get(ViewRegistry).registrations.map(r => r.id), ['y', 'x']);
});
