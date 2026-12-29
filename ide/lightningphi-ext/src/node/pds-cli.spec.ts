import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { test } from 'node:test';
import { EXIT, runCli } from './pds-cli';

// 不联网、不要模型 key、不要 gdsfactory：用一个桩 python（sh 脚本）冒充 gf_lib.py 的调用约定
function setup(t: { after(fn: () => void): void }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-pds-cli-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const python = path.join(dir, 'python');
    // 参数：$1=脚本 $2=build $3=模板 $4=参数 $5=outDir $6=stem；模板名 boom 时模拟 gdsfactory 报错
    fs.writeFileSync(python, `#!/bin/sh
if [ "$3" = boom ]; then echo "ValueError: bad params" >&2; exit 1; fi
if [ "$3" = nomod ]; then echo "ModuleNotFoundError: No module named 'gdsfactory'" >&2; exit 1; fi
printf 'GDS' > "$5/$6.gds"; printf 'LYP' > "$5/$6.lyp"
echo "{\\"gds\\":\\"$5/$6.gds\\",\\"lyp\\":\\"$5/$6.lyp\\",\\"bbox\\":[10,2],\\"ports\\":[]}"
`, { mode: 0o755 });
    const script = path.join(dir, 'gf_lib.py');
    fs.writeFileSync(script, '');
    const io = { o: '', e: '', out(s: string) { this.o += s; }, err(s: string) { this.e += s; } };
    const task = (name: string, t: object) => {
        const f = path.join(dir, `${name}.json`);
        fs.writeFileSync(f, JSON.stringify(t));
        return f;
    };
    return { dir, python, script, io, task };
}

test('build：参数化任务写出 GDS、说明文件和 result.json', async t => {
    const s = setup(t);
    const f = s.task('t', { schema: 1, device: 'mmi1', method: 'parametric', template: 'mmi1x2', params: { width: 1 } });
    const out = path.join(s.dir, 'out');
    const code = await runCli(['build', f, '--out', out, '--python', s.python, '--script', s.script], s.io);
    assert.equal(code, EXIT.ok, s.io.e);
    assert.ok(fs.existsSync(path.join(out, 'mmi1', 'mmi1.gds')));
    const meta = JSON.parse(fs.readFileSync(path.join(out, 'mmi1', 'mmi1.json'), 'utf8'));
    assert.equal(meta.gds, 'mmi1.gds');
    assert.deepEqual(meta.bbox, [10, 2]);
    const res = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
    assert.equal(res.status, 'ok');
    assert.equal(res.tasks[0].device, 'mmi1');
});

test('build：adjoint 等未实现的后端退出码 3，不生成任何文件', async t => {
    const s = setup(t);
    const f = s.task('t', { schema: 1, device: 'mmi', method: 'adjoint', solver: 'fdfd-adjoint', objectives: [] });
    const out = path.join(s.dir, 'out');
    const code = await runCli(['build', f, '--out', out, '--python', s.python, '--script', s.script], s.io);
    assert.equal(code, EXIT.notImplemented);
    assert.match(s.io.e, /not implemented/);
    assert.ok(!fs.existsSync(path.join(out, 'mmi')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8')).status, 'not-implemented');
});

test('build：缺 gdsfactory 的 python 退出码 2，写明缺什么，不给假结果', async t => {
    const s = setup(t);
    const f = s.task('t', { device: 'mmi', method: 'parametric', template: 'mmi1x2' });
    const out = path.join(s.dir, 'out');
    const code = await runCli(['build', f, '--out', out, '--python', path.join(s.dir, 'nope'), '--script', s.script], s.io);
    assert.equal(code, EXIT.unavailable);
    assert.match(s.io.e, /missing dependency: gdsfactory Python interpreter not found/);
    const res = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
    assert.equal(res.status, 'unavailable');
    assert.ok(!fs.existsSync(path.join(out, 'mmi')));
});

test('build：python 在但没装 gdsfactory 也是退出码 2；其他报错是 1', async t => {
    const s = setup(t);
    const run = async (template: string) => {
        s.io.e = '';
        const f = s.task('t', { device: 'd', method: 'parametric', template });
        return runCli(['build', f, '--out', path.join(s.dir, 'o' + template), '--python', s.python, '--script', s.script], s.io);
    };
    assert.equal(await run('nomod'), EXIT.unavailable);
    assert.equal(await run('boom'), EXIT.failed);
    assert.match(s.io.e, /bad params/);
});

test('build：tasks 数组，混合结果取最严重的退出码', async t => {
    const s = setup(t);
    const f = s.task('t', { tasks: [
        { device: 'a', method: 'parametric', template: 'mmi1x2' },
        { device: 'b', method: 'surrogate', solver: 'fno', objectives: [] },
    ] });
    const out = path.join(s.dir, 'out');
    assert.equal(await runCli(['build', f, '--out', out, '--python', s.python, '--script', s.script], s.io), EXIT.notImplemented);
    assert.ok(fs.existsSync(path.join(out, 'a', 'a.gds')));
});

test('命令行错误：坏任务文件、缺参数、未知命令都是 64', async t => {
    const s = setup(t);
    const bad = s.task('bad', { device: '../x', method: 'parametric' });
    assert.equal(await runCli(['build', bad, '--out', s.dir], s.io), EXIT.usage);
    assert.equal(await runCli(['build', '/nonexistent.json', '--out', s.dir], s.io), EXIT.usage);
    assert.equal(await runCli(['build'], s.io), EXIT.usage);
    assert.equal(await runCli(['frobnicate'], s.io), EXIT.usage);
    assert.equal(await runCli(['build', bad, '--bogus'], s.io), EXIT.usage);
});

test('solvers 与 --help', async t => {
    const s = setup(t);
    assert.equal(await runCli(['solvers', '--python', s.python, '--script', s.script], s.io), EXIT.ok);
    const list = JSON.parse(s.io.o) as Array<{ id: string; state: string }>;
    assert.equal(list.find(x => x.id === 'gdsfactory')?.state, 'ready');
    assert.ok(list.filter(x => x.id !== 'gdsfactory').every(x => x.state === 'not-implemented'));
    s.io.o = '';
    assert.equal(await runCli(['solvers', '--python', path.join(s.dir, 'nope')], s.io), EXIT.ok);
    assert.equal((JSON.parse(s.io.o) as Array<{ id: string; state: string }>)[0].state, 'unavailable');
    s.io.o = '';
    assert.equal(await runCli(['--help'], s.io), EXIT.ok);
    assert.match(s.io.o, /Usage:/);
});

test('作为进程运行：缺依赖时 exit code 2', t => {
    const s = setup(t);
    const f = s.task('t', { device: 'mmi', method: 'parametric', template: 'mmi1x2' });
    const r = spawnSync(process.execPath, [path.join(__dirname, 'pds-cli.js'), 'build', f, '--out', path.join(s.dir, 'o'), '--python', path.join(s.dir, 'nope')], { encoding: 'utf8' });
    assert.equal(r.status, EXIT.unavailable);
    assert.match(r.stderr, /missing dependency/);
});
