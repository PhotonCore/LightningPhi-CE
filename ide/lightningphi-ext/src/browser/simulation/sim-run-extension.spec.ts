import { strict as assert } from 'assert';
import { test } from 'node:test';
import * as fs from 'fs';
import * as path from 'path';
import { Container } from '@theia/core/shared/inversify';
import { bindContributionProvider } from '@theia/core/lib/common/contribution-provider';
import { Emitter } from '@theia/core/lib/common/event';
import { FlowStage } from '../../common/flow-stages';
import { SimRunExtension, SimRunExtensions } from './sim-run-extension';

const stage = (id: string): FlowStage => ({ id } as unknown as FlowStage);

function extensions(...list: SimRunExtension[]): SimRunExtensions {
    const c = new Container();
    bindContributionProvider(c, SimRunExtension);
    c.bind(SimRunExtensions).toSelf().inSingletonScope();
    for (const e of list) {
        c.bind(SimRunExtension).toConstantValue(e);
    }
    return c.get(SimRunExtensions);
}

test('没有任何贡献（公开版）：所有钩子都是空操作', async () => {
    const x = extensions();
    assert.equal(await x.beforeLaunch(stage('a'), 'r', false), false);
    assert.deepEqual(await x.prefill(stage('a'), 'r', []), {});
    assert.equal(await x.priorParams(stage('a'), 'r', []), undefined);
    assert.equal(await x.stageRunSources(), undefined);
    await x.beforeStageStart(stage('a'), 'r', undefined);
    x.runCreated('r', { entry: 'e' });
    x.otherRunSelected('r');
    assert.equal(x.stageStatus('a', undefined).length, 0);
    assert.equal(x.stageTableFooter('r', []).length, 0);
    assert.equal(x.stagesToolbar('r', []).length, 0);
    assert.equal(x.runPanels('r').length, 0);
});

test('判定类钩子：取第一个给出结果的贡献；接手启动的贡献挡住后面的', async () => {
    const calls: string[] = [];
    const x = extensions(
        { beforeLaunch: async () => { calls.push('a'); return false; }, prefill: async () => undefined, priorParams: async () => undefined },
        {
            beforeLaunch: async () => { calls.push('b'); return true; },
            prefill: async () => ({ gap: 'g' }),
            priorParams: async () => new Map([['s', { k: 1 }]]),
        },
        { beforeLaunch: async () => { calls.push('c'); return true; }, prefill: async () => ({ gap: 'later' }) });
    assert.equal(await x.beforeLaunch(stage('s'), 'r', true), true);
    assert.deepEqual(calls, ['a', 'b']);
    assert.deepEqual(await x.prefill(stage('s'), 'r', []), { gap: 'g' });
    assert.deepEqual([...(await x.priorParams(stage('s'), 'r', []))!], [['s', { k: 1 }]]);
});

test('Stage run 的来源：没有选项的贡献不算；运行的来源与启动记录交给所有贡献', async () => {
    const seen: string[] = [];
    const x = extensions(
        { stageRunSources: async () => ({ label: 'l', none: 'n', options: [], note: () => undefined, origin: () => 0 }) },
        {
            stageRunSources: async () => ({ label: 'L', none: 'N', options: [{ id: 'e1', label: 'E1' }], note: id => `note ${id}`, origin: id => ({ entry: id }) }),
            runCreated: (run, origin) => { seen.push(`${run}:${JSON.stringify(origin)}`); },
            beforeStageStart: async (s, run) => { seen.push(`start ${s.id}@${run}`); },
        });
    const s = await x.stageRunSources();
    assert.equal(s?.label, 'L');
    assert.deepEqual(s?.origin('e1'), { entry: 'e1' });
    x.runCreated('r1', { entry: 'e1' });
    await x.beforeStageStart(stage('siepic_sim'), 'r1', undefined);
    assert.deepEqual(seen, ['r1:{"entry":"e1"}', 'start siepic_sim@r1']);
});

test('贡献的变更事件汇总到 onDidChange；贡献在第一次订阅或使用时才取', () => {
    const e = new Emitter<void>();
    const x = extensions({ onDidChange: e.event });
    let n = 0;
    x.onDidChange(() => n++);
    e.fire();
    assert.equal(n, 1);
});

test('渲染类钩子每个贡献一个带 key 的片段', () => {
    const x = extensions({ stageStatus: () => 'a' }, { stageStatus: () => undefined });
    const nodes = x.stageStatus('s', undefined) as Array<{ key: string }>;
    assert.deepEqual(nodes.map(n => n.key), ['0', '1']);
});

/** 基础侧视图目录（公开版要导出的）：不 import 商业侧目录，不无条件注入只在商业绑定里装配的服务（不带商业绑定时 Inversify 会在运行时报“没有匹配的绑定”） */
const SRC = path.resolve(__dirname, '..', '..', '..', 'src', 'browser');
const BASE_DIRS = ['simulation', 'schematic', 'layout', 'waveform'];
const PRO_MODULES = ['lightningphi-pro-frontend-module.ts', 'lightningphi-pro-simulation-module.ts'];

function sources(dir: string): string[] {
    return fs.readdirSync(dir).filter(f => /\.tsx?$/.test(f) && !f.endsWith('.spec.ts')).map(f => path.join(dir, f));
}

test('基础侧视图目录不 import simulation-pro / schematic-pro', () => {
    for (const d of BASE_DIRS) {
        for (const f of sources(path.join(SRC, d))) {
            assert.ok(!/from '\.\.\/(simulation|schematic)-pro\//.test(fs.readFileSync(f, 'utf8')), `${d}/${path.basename(f)} imports a pro-side directory`);
        }
    }
});

test('基础侧视图目录对只在商业绑定里装配的服务一律 @optional()', () => {
    const proBound = new Set<string>();
    for (const m of PRO_MODULES) {
        const file = path.join(SRC, m);
        if (fs.existsSync(file)) {
            for (const match of fs.readFileSync(file, 'utf8').matchAll(/\bbind\((\w+)\)/g)) {
                proBound.add(match[1]);
            }
        }
    }
    // 商业绑定里的 WidgetFactory / FrontendApplicationContribution 等多重绑定不是服务，不算
    for (const generic of ['WidgetFactory', 'FrontendApplicationContribution', 'CommandContribution', 'MenuContribution', 'PreferenceContribution', 'FilterContribution']) {
        proBound.delete(generic);
    }
    const offenders: string[] = [];
    for (const d of BASE_DIRS) {
        for (const f of sources(path.join(SRC, d))) {
            const text = fs.readFileSync(f, 'utf8');
            for (const m of text.matchAll(/@inject\((\w+)\)(\s*@optional\(\))?/g)) {
                if (proBound.has(m[1]) && !m[2]) {
                    offenders.push(`${d}/${path.basename(f)}: @inject(${m[1]})`);
                }
            }
        }
    }
    assert.deepEqual(offenders, []);
});
