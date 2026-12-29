import { strict as assert } from 'assert';
import { test } from 'node:test';
import { FlowRegistry } from '../../common/flow-stages';
import { RegistryLoader, RegistrySource } from './registry-loader';

// 注册表顶层 envs 表缺了整份不采用，夹具自带（不引用 test-support：它不在导出清单里）
const ENVS = { local: { label: 'local', backend: false, approval: false, image_role: 'agent' } };
const REGISTRY = JSON.stringify({
    schema: 1,
    envs: ENVS,
    stages: [{ id: 'sequencer', domain: 'digital', label: 'Sequencer', command: 'run-sequencer {run}', requires: [], env: 'local', needs_design: false, produces: ['x'] }],
});

const tick = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function source(over: Partial<RegistrySource> & { files?: Record<string, string> }): RegistrySource {
    const files = over.files ?? {};
    return {
        root: () => '/ws',
        bundled: async () => undefined,
        exists: async p => p in files,
        read: async p => files[p],
        ...over,
    };
}

const FILE = '/ws/scripts/common/flow-stages.json';

test('RegistryLoader：根在 onDidChange 之前已就绪（首次点击早于 listRuns 返回）时，reload 也读得到注册表', async () => {
    // 复现：SimRunsModel.root 已赋值，但依赖它的回调还没触发；读取必须现取根，不能依赖回调里记下的根
    let fired = 0;
    const loader = new RegistryLoader(source({ files: { [FILE]: REGISTRY } }), () => fired++);
    assert.equal(loader.registry, undefined);
    await loader.reload();
    const reg = loader.registry as FlowRegistry | undefined;
    assert.ok(reg && 'stages' in reg);
    assert.equal(reg.stages[0].id, 'sequencer');
    assert.equal(loader.root, '/ws');
    assert.equal(fired, 1);
});

test('RegistryLoader：注册表晚于首次读取到达（桩模拟时延）：reload 等到读完才返回', async () => {
    let release!: (text: string) => void;
    const late = new Promise<string>(resolve => { release = resolve; });
    const loader = new RegistryLoader(source({ bundled: () => late }), () => undefined);
    let done = false;
    const p = loader.reload().then(() => { done = true; });
    await tick();
    assert.equal(done, false, '快照还没到，不能提前返回');
    assert.equal(loader.registry, undefined);
    release(REGISTRY);
    await p;
    assert.ok(loader.registry && 'stages' in loader.registry);
});

test('RegistryLoader：并发读取被后一次取代时，先发起的调用方等到最新结果（不是返回一个空注册表）', async () => {
    // 先发的读取（回调触发，没人 await）返回得晚，后发的读取（点击触发，调用方 await）先返回：以最新发起的为准
    const resolvers: Array<(t: string | undefined) => void> = [];
    const loader = new RegistryLoader(source({ bundled: () => new Promise(resolve => resolvers.push(resolve)) }), () => undefined);
    const first = loader.reload(true);
    await tick();
    const second = loader.reload();
    await tick();
    assert.equal(resolvers.length, 2);
    // 第二次先返回有内容的结果，第一次后返回空
    resolvers[1](REGISTRY);
    await tick();
    resolvers[0](undefined);
    await Promise.all([first, second]);
    assert.ok(loader.registry && 'stages' in loader.registry, '以最新一次发起的读取为准');
});

test('RegistryLoader：先发起的读取被取代后，await 它的调用方在最新读取结束前不返回', async () => {
    const resolvers: Array<(t: string | undefined) => void> = [];
    const loader = new RegistryLoader(source({ bundled: () => new Promise(resolve => resolvers.push(resolve)) }), () => undefined);
    let firstDone = false;
    const first = loader.reload().then(() => { firstDone = true; });
    await tick();
    const second = loader.reload();
    await tick();
    resolvers[0](REGISTRY);       // 被取代的读取先结束：结果丢弃
    await tick();
    assert.equal(firstDone, false);
    assert.equal(loader.registry, undefined);
    resolvers[1](REGISTRY);
    await Promise.all([first, second]);
    assert.equal(firstDone, true);
    assert.ok(loader.registry && 'stages' in loader.registry);
});

test('RegistryLoader：没有工作区根得到 undefined；注册表读不出来是 { error }；静默重读不重复通知', async () => {
    let fired = 0;
    const none = new RegistryLoader(source({ root: () => undefined }), () => fired++);
    await none.reload();
    assert.equal(none.registry, undefined);
    assert.equal(fired, 1);
    await none.reload(true);
    assert.equal(fired, 1, '仍是 undefined 的静默重读不通知');

    const bad = new RegistryLoader(source({ files: { [FILE]: '{oops' } }), () => undefined);
    await bad.reload();
    assert.ok(bad.registry && 'error' in bad.registry);

    const boom = new RegistryLoader(source({ exists: async () => { throw new Error('io'); } }), () => undefined);
    await boom.reload();
    assert.deepEqual(boom.registry, { error: 'io' });
});
