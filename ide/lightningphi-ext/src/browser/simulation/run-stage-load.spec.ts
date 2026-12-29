import { strict as assert } from 'assert';
import { test } from 'node:test';
import { StageRead, parseStageJson } from '../../common/run-stage';
import { MAX_RUNS_SCANNED, RunFs, loadRunStages } from './run-stage-load';

// 环节 id 取子目录名，不预设集合：fixture 里用 config / synth / dse / 任意名字，不只是 pic / sim2

const NOW = Date.parse('2026-05-01T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const stage = (status: string, extra: Record<string, unknown> = {}) => JSON.stringify({ schema: 1, status, started: ago(600_000), ...extra });

function memFs(files: Record<string, string>, mtimes: Record<string, number> = {}): RunFs & { calls: { listDirs: number; mtimeMs: number; readText: number } } {
    const calls = { listDirs: 0, mtimeMs: 0, readText: 0 };
    return {
        calls,
        listDirs: async dir => {
            calls.listDirs++;
            const prefix = `${dir}/`;
            return [...new Set(Object.keys(files).filter(f => f.startsWith(prefix)).map(f => f.slice(prefix.length).split('/')[0]))];
        },
        readText: async path => { calls.readText++; return files[path]; },
        mtimeMs: async path => { calls.mtimeMs++; return path in files ? mtimes[path] ?? 0 : undefined; },
    };
}

const statusOf = (r: StageRead) => (r && 'status' in r ? r.status : undefined);

test('loadRunStages：环节由子目录发现，任意名字；没有 stage.json 的运行与子目录不收录', async () => {
    const root = '/ws';
    const fs = memFs({
        [`${root}/out/runs/20260101T000000Z-old/pic/manifest.json`]: '{}',
        [`${root}/out/runs/a/config/stage.json`]: stage('ok'),
        [`${root}/out/runs/a/synth/stage.json`]: stage('running', { updated: ago(1000) }),
        [`${root}/out/runs/a/report/notes.txt`]: 'x',
        [`${root}/out/runs/a/run.json`]: '{}',
        [`${root}/out/runs/b/top-v2/stage.json`]: stage('pending'),
    });
    const load = await loadRunStages(fs, root);
    assert.deepEqual([...load.runs.keys()].sort(), ['a', 'b']);
    assert.deepEqual(Object.keys(load.runs.get('a')!), ['config', 'synth']);
    assert.deepEqual(Object.keys(load.runs.get('b')!), ['top-v2']);
    assert.equal(statusOf(load.runs.get('a')!.synth), 'running');
    assert.equal((await loadRunStages(memFs({}), root)).runs.size, 0);
});

test('loadRunStages：stage.json 读不出来的环节记为 unreadable，不影响其余', async () => {
    const root = '/ws';
    const load = await loadRunStages(memFs({
        [`${root}/out/runs/a/sim/stage.json`]: '{oops',
        [`${root}/out/runs/a/rtl/stage.json`]: stage('ok'),
        [`${root}/out/runs/a/weird/stage.json`]: stage('whatever'),
    }), root);
    const a = load.runs.get('a')!;
    assert.ok(a.sim && 'unreadable' in a.sim);
    assert.ok(a.weird && 'unreadable' in a.weird);
    assert.equal(statusOf(a.rtl), 'ok');
});

test('loadRunStages：只扫最近 MAX_RUNS_SCANNED 个运行；单个环节读失败按没有处理', async () => {
    const root = '/ws';
    const files: Record<string, string> = {};
    for (let i = 0; i < MAX_RUNS_SCANNED + 5; i++) {
        files[`${root}/out/runs/r${String(i).padStart(3, '0')}/place/stage.json`] = stage('ok');
    }
    const fs = memFs(files);
    const load = await loadRunStages({ ...fs, readText: async p => p.includes('/r024/') ? Promise.reject(new Error('EIO')) : fs.readText(p) }, root);
    assert.equal(load.runs.size, MAX_RUNS_SCANNED - 1);
    assert.equal([...load.runs.keys()][0], 'r023');
    assert.ok(!load.runs.has('r024'));
    assert.ok(!load.runs.has('r000'));
});

test('loadRunStages：按 stage.json 修改时间由新到旧，不看目录名（--run 手填的字母开头名字排在日期名之后）', async () => {
    const root = '/ws';
    const files: Record<string, string> = {};
    const mtimes: Record<string, number> = {};
    // 真实 out/runs 的形态：一堆字母开头的老运行 + 写入方缺省命名 <YYYYMMDD-HHMMSS>-<名字> 的新运行
    for (let i = 0; i < MAX_RUNS_SCANNED + 5; i++) {
        const p = `${root}/out/runs/t${100 + i}-programmable-nn-v1/dse/stage.json`;
        files[p] = stage('ok');
        mtimes[p] = 1_000 + i;
    }
    const fresh = `${root}/out/runs/20300101-000001-pic-new/synth/stage.json`;
    files[fresh] = stage('running', { updated: ago(1000) });
    mtimes[fresh] = 9_000;
    const load = await loadRunStages(memFs(files, mtimes), root);
    assert.equal([...load.runs.keys()][0], '20300101-000001-pic-new');
    assert.equal(load.runs.size, MAX_RUNS_SCANNED);

    const old = `${root}/out/runs/zzz-old/dse/stage.json`;
    const first = async (m: Record<string, number>) => [...(await loadRunStages(memFs({ [old]: stage('ok'), [fresh]: stage('running') }, m), root)).runs.keys()][0];
    assert.equal(await first({ [old]: 100, [fresh]: 200 }), '20300101-000001-pic-new');
    assert.equal(await first({ [old]: 300, [fresh]: 200 }), 'zzz-old');
});

test('loadRunStages：同一运行里取各环节较新的时间；时间相同取目录名大的；stat 失败的环节按没有处理', async () => {
    const root = '/ws';
    const a = `${root}/out/runs/a`;
    const b = `${root}/out/runs/b`;
    const files = { [`${a}/x/stage.json`]: stage('ok'), [`${b}/x/stage.json`]: stage('ok'), [`${b}/y/stage.json`]: stage('running') };
    const mtimes = { [`${a}/x/stage.json`]: 500, [`${b}/x/stage.json`]: 100, [`${b}/y/stage.json`]: 900 };
    assert.deepEqual([...(await loadRunStages(memFs(files, mtimes), root)).runs.keys()], ['b', 'a']);
    assert.deepEqual([...(await loadRunStages(memFs(files, {}), root)).runs.keys()], ['b', 'a']);
    const fs = memFs(files, mtimes);
    const failing = await loadRunStages({ ...fs, mtimeMs: p => p.startsWith(b) ? Promise.reject(new Error('EIO')) : fs.mtimeMs(p) }, root);
    assert.deepEqual([...failing.runs.keys()], ['a']);
});

test('loadRunStages：选中的运行排在前 20 个之外也读；它本来没有 stage.json 则不收录', async () => {
    const root = '/ws';
    const files: Record<string, string> = {};
    const mtimes: Record<string, number> = {};
    for (let i = 0; i < MAX_RUNS_SCANNED + 3; i++) {
        const p = `${root}/out/runs/r${String(i).padStart(3, '0')}/place/stage.json`;
        files[p] = stage('ok');
        mtimes[p] = 1_000 + i;
    }
    files[`${root}/out/runs/bare/run.json`] = '{}';
    const fs = memFs(files, mtimes);
    assert.ok(!(await loadRunStages(fs, root)).runs.has('r000'));
    const pinned = await loadRunStages(fs, root, 'r000');
    assert.equal(pinned.runs.size, MAX_RUNS_SCANNED + 1);
    assert.equal([...pinned.runs.keys()].at(-1), 'r000');
    assert.ok(!(await loadRunStages(fs, root, 'bare')).runs.has('bare'));
    assert.equal((await loadRunStages(fs, root, 'r030')).runs.size, MAX_RUNS_SCANNED);
});

test('loadRunStages：prefer 的环节所在的运行先占名额，不被更新的其他运行挤掉；返回仍按最近活动，hidden 记被丢下的个数', async () => {
    const root = '/ws';
    const files: Record<string, string> = {};
    const mtimes: Record<string, number> = {};
    const add = (run: string, stageId: string, mtime: number) => {
        const p = `${root}/out/runs/${run}/${stageId}/stage.json`;
        files[p] = stage('ok');
        mtimes[p] = mtime;
    };
    add('old-all', 'drv', 100);
    add('old-all', 'pex', 101);
    for (let i = 0; i < MAX_RUNS_SCANNED + 2; i++) {
        add(`dse-${String(i).padStart(2, '0')}`, 'dse', 1_000 + i);
    }
    const fs = memFs(files, mtimes);

    const plain = await loadRunStages(fs, root);
    assert.ok(!plain.runs.has('old-all'));
    assert.equal(plain.hidden, 3);

    const preferring = await loadRunStages(fs, root, undefined, ['drv', 'rx', 'sim2', 'pex']);
    assert.ok(preferring.runs.has('old-all'));
    assert.equal(preferring.runs.size, MAX_RUNS_SCANNED);
    assert.equal(preferring.hidden, 3);
    assert.ok([...preferring.runs.keys()][0] === `dse-${MAX_RUNS_SCANNED + 1}`);
    assert.equal([...preferring.runs.keys()].at(-1), 'old-all');
    assert.ok(!preferring.runs.has('dse-00') && !preferring.runs.has('dse-02') && preferring.runs.has('dse-03'));

    const none = await loadRunStages(fs, root, undefined, ['nothing']);
    assert.deepEqual([...none.runs.keys()], [...plain.runs.keys()]);
});

test('loadRunStages：prefer 的运行多于上限时只取其中最近的 MAX_RUNS_SCANNED 个，其余计入 hidden', async () => {
    const root = '/ws';
    const files: Record<string, string> = {};
    const mtimes: Record<string, number> = {};
    for (let i = 0; i < MAX_RUNS_SCANNED + 4; i++) {
        const p = `${root}/out/runs/c${String(i).padStart(2, '0')}/sim2/stage.json`;
        files[p] = stage('ok');
        mtimes[p] = 1_000 + i;
    }
    files[`${root}/out/runs/dse/dse/stage.json`] = stage('ok');
    mtimes[`${root}/out/runs/dse/dse/stage.json`] = 9_000;
    const load = await loadRunStages(memFs(files, mtimes), root, undefined, ['sim2']);
    assert.equal(load.runs.size, MAX_RUNS_SCANNED);
    assert.ok(!load.runs.has('dse') && !load.runs.has('c03') && load.runs.has('c04'));
    assert.equal(load.hidden, 5);
});

test('loadRunStages 的读取量：每个运行列一次子目录、每个环节 stat 一次；读文件只读最近 20 个运行里的环节', async () => {
    const root = '/ws';
    const files: Record<string, string> = {};
    const runs = 41;
    for (let i = 0; i < runs; i++) {
        for (const s of ['config', 'sim', 'synth']) {
            files[`${root}/out/runs/r${String(i).padStart(3, '0')}/${s}/stage.json`] = stage('ok');
        }
    }
    const fs = memFs(files);
    await loadRunStages(fs, root);
    assert.deepEqual(fs.calls, { listDirs: 1 + runs, mtimeMs: runs * 3, readText: MAX_RUNS_SCANNED * 3 });
});

test('loadRunStages：时间戳等字段原样交给通用解析（steps 进度）', async () => {
    const root = '/ws';
    const load = await loadRunStages(memFs({ [`${root}/out/runs/a/pic/stage.json`]: stage('running', { updated: ago(1000), steps: [{ id: 's', status: 'ok' }] }) }), root);
    const read = load.runs.get('a')!.pic;
    assert.deepEqual(read, parseStageJson(stage('running', { updated: ago(1000), steps: [{ id: 's', status: 'ok' }] })));
});
