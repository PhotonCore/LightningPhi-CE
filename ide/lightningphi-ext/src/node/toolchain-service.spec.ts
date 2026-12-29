import { strict as assert } from 'assert';
import { test } from 'node:test';
import { ExecFileFn, PHOTONICS_PACKAGES, PHOTONICS_PROBE_TIMEOUT_MS, ToolchainServiceImpl } from './toolchain-service';

type Reply = { err: Error | null; stdout?: string; stderr?: string };

/** 用假的 execFile 代替真实子进程：按包名返回预设结果 */
function serviceWith(reply: (pkg: string) => Reply, calls: Array<{ cmd: string; args: string[]; timeout: number }> = []): ToolchainServiceImpl {
    const fake: ExecFileFn = (cmd, args, options, cb) => {
        calls.push({ cmd, args, timeout: options.timeout });
        const pkg = /version\('(\w+)'\)/.exec(args[1])![1];
        const r = reply(pkg);
        setImmediate(() => cb(r.err, r.stdout ?? '', r.stderr ?? ''));
    };
    class Fake extends ToolchainServiceImpl {
        protected override readonly execFileFn = fake;
    }
    return new Fake();
}

test('detectPhotonics: found，取版本号', async () => {
    const calls: Array<{ cmd: string; args: string[]; timeout: number }> = [];
    const infos = await serviceWith(pkg => ({ err: null, stdout: `1.2.${pkg.length}\n` }), calls).detectPhotonics();
    assert.deepEqual(infos.map(i => i.name), PHOTONICS_PACKAGES);
    assert.ok(infos.every(i => i.found && i.group === 'photonics'));
    assert.equal(infos[0].version, '1.2.10');
    assert.equal(calls.length, PHOTONICS_PACKAGES.length);
    assert.ok(calls.every(c => c.timeout <= 5000 && c.args[0] === '-c'));
});

test('detectPhotonics: not found，version 为报错最后一行；其余项不受影响', async () => {
    const notFound = 'Traceback (most recent call last):\n  File "<string>", line 1\nimportlib.metadata.PackageNotFoundError: No package metadata was found for sax\n';
    const infos = await serviceWith(pkg => pkg === 'sax'
        ? { err: Object.assign(new Error('exit 1'), { code: 1 }), stderr: notFound }
        : { err: null, stdout: '1.0\n' }).detectPhotonics();
    const sax = infos.find(i => i.name === 'sax')!;
    assert.equal(sax.found, false);
    assert.equal(sax.version, 'importlib.metadata.PackageNotFoundError: No package metadata was found for sax');
    assert.deepEqual(infos.filter(i => i.found).map(i => i.name), PHOTONICS_PACKAGES.filter(n => n !== 'sax'));
});

test('detectPhotonics: python 不存在（ENOENT）不抛出，全部 found=false', async () => {
    const infos = await serviceWith(() => ({ err: Object.assign(new Error('spawn python ENOENT'), { code: 'ENOENT' }) })).detectPhotonics();
    assert.equal(infos.length, PHOTONICS_PACKAGES.length);
    assert.ok(infos.every(i => !i.found && i.version.startsWith('python not found')));
});

test('detectPhotonics: 超时（子进程被杀）报 timeout，且不影响其他项', async () => {
    const infos = await serviceWith(pkg => pkg === 'femwell'
        ? { err: Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }) }
        : { err: null, stdout: '2.0\n' }).detectPhotonics();
    const femwell = infos.find(i => i.name === 'femwell')!;
    assert.equal(femwell.found, false);
    assert.equal(femwell.version, 'timeout after ' + String(PHOTONICS_PROBE_TIMEOUT_MS / 1000) + 's');
    assert.equal(infos.filter(i => i.found).length, PHOTONICS_PACKAGES.length - 1);
});

test('detectPhotonics: execFile 同步抛异常也不会让整体失败', async () => {
    class Throwing extends ToolchainServiceImpl {
        protected override readonly execFileFn: ExecFileFn = () => { throw new Error('boom'); };
    }
    const infos = await new Throwing().detectPhotonics();
    assert.ok(infos.every(i => !i.found && i.version === 'boom'));
});

test('detectPhotonics: 真实子进程超时被杀（python 睡眠 > 超时）', async () => {
    // 用真实 execFile，python 换成 sleep：参数被忽略，进程睡到超时被杀
    class Slow extends ToolchainServiceImpl {
        protected override readonly photonicsPython = 'sleep';
        protected override readonly execFileFn: ExecFileFn = (cmd, _args, opts, cb) =>
            require('child_process').execFile(cmd, ['30'], { timeout: Math.min(opts.timeout, 300) }, cb);
    }
    const infos = await new Slow().detectPhotonics();
    assert.ok(infos.every(i => !i.found && i.version.startsWith('timeout')));
});

// ---- photonicsHealth（调 scripts/photonics-tools.sh health，JSON schema 见 mlir-accel-dse-v2#165）----

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PHOTONICS_HEALTH_TIMEOUT_MS, parsePhotonicsHealth } from './toolchain-service';

const OK_JSON = JSON.stringify({
    schema: 1, ok: true, env: { mode: 'container+venv', image: 'abc123', python: '3.12.3' },
    tools: [
        { name: 'gdsfactory', version: '9.51.0', ok: true, required: true, error: null },
        { name: 'klayout', version: '0.30.1', ok: true, required: false, error: null },
        { name: 'meep', version: null, ok: false, required: false, error: 'not installed' },
    ],
}, null, 2);

/** 工作区里放一个脚本文件（内容不重要，execFile 是假的），返回工作区根 */
function workspaceWithScript(): string {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'lf-photonics-'));
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.writeFileSync(path.join(root, 'scripts', 'photonics-tools.sh'), '#!/usr/bin/env bash\n');
    return root;
}

function healthService(reply: Reply, calls: Array<{ cmd: string; args: string[]; timeout: number; cwd?: string }> = []): ToolchainServiceImpl {
    class Fake extends ToolchainServiceImpl {
        protected override readonly execFileFn: ExecFileFn = (cmd, args, options, cb) => {
            calls.push({ cmd, args, timeout: options.timeout, cwd: options.cwd });
            setImmediate(() => cb(reply.err, reply.stdout ?? '', reply.stderr ?? ''));
        };
    }
    return new Fake();
}

test('photonicsHealth: 解析 schema 1，必需/可选工具和 env 都保留；调的是 bash <脚本> health', async () => {
    const root = workspaceWithScript();
    const calls: Array<{ cmd: string; args: string[]; timeout: number; cwd?: string }> = [];
    const h = await healthService({ err: null, stdout: OK_JSON }, calls).photonicsHealth(root);
    assert.equal(h.available, true);
    assert.equal(h.ok, true);
    assert.deepEqual(h.env, { mode: 'container+venv', image: 'abc123', python: '3.12.3' });
    assert.deepEqual(h.tools.map(t => [t.name, t.version, t.ok, t.required]), [['gdsfactory', '9.51.0', true, true], ['klayout', '0.30.1', true, false], ['meep', null, false, false]]);
    assert.deepEqual(calls.map(c => [c.cmd, c.args, c.timeout, c.cwd]),
        [['bash', [path.join(root, 'scripts', 'photonics-tools.sh'), 'health'], PHOTONICS_HEALTH_TIMEOUT_MS, root]]);
});

test('photonicsHealth: 退出码非零但 stdout 是有效 JSON（必需工具失败）仍按 JSON 返回', async () => {
    const root = workspaceWithScript();
    const json = JSON.stringify({ schema: 1, ok: false, tools: [{ name: 'femwell', version: null, ok: false, required: true, error: 'ImportError: gmsh' }] });
    const h = await healthService({ err: Object.assign(new Error('exit 1'), { code: 1 }), stdout: json }).photonicsHealth(root);
    assert.equal(h.available, true);
    assert.equal(h.ok, false);
    assert.equal(h.tools[0].error, 'ImportError: gmsh');
});

test('photonicsHealth: 脚本自己报告失败（docker 不可用，退出码 2）→ available、ok=false、带 error', async () => {
    const root = workspaceWithScript();
    const h = await healthService({ err: Object.assign(new Error('exit 2'), { code: 2 }), stdout: '{"schema": 1, "ok": false, "error": "docker 不可用"}\n' }).photonicsHealth(root);
    assert.equal(h.available, true);
    assert.equal(h.ok, false);
    assert.equal(h.error, 'docker 不可用');
    assert.deepEqual(h.tools, []);
});

test('photonicsHealth: 工作区里没有脚本 → missing，且不起子进程', async () => {
    const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'lf-photonics-'));
    const calls: unknown[] = [];
    const h = await healthService({ err: null, stdout: OK_JSON }, calls as never).photonicsHealth(root);
    assert.equal(h.available, false);
    assert.equal(h.missing, true);
    assert.equal(calls.length, 0);
    assert.match(h.error!, /not found/);
    const none = await healthService({ err: null, stdout: OK_JSON }).photonicsHealth(undefined);
    assert.equal(none.missing, true);
});

test('photonicsHealth: LF_PHOTONICS_TOOLS 指定脚本路径优先于工作区', async () => {
    const root = workspaceWithScript();
    const script = path.join(root, 'scripts', 'photonics-tools.sh');
    process.env.LF_PHOTONICS_TOOLS = script;
    try {
        const calls: Array<{ cmd: string; args: string[]; timeout: number }> = [];
        const h = await healthService({ err: null, stdout: OK_JSON }, calls).photonicsHealth(undefined);
        assert.equal(h.available, true);
        assert.equal(calls[0].args[0], script);
    } finally {
        delete process.env.LF_PHOTONICS_TOOLS;
    }
});

test('photonicsHealth: 输出不是 JSON / schema 不认识 / 超时 / 无 bash / 同步抛异常 都不抛出，available=false', async () => {
    const root = workspaceWithScript();
    const garbage = await healthService({ err: null, stdout: '[INFO] hello\n' }).photonicsHealth(root);
    assert.equal(garbage.available, false);
    assert.equal(garbage.missing, undefined);
    const schema2 = await healthService({ err: null, stdout: '{"schema": 2, "ok": true, "tools": []}' }).photonicsHealth(root);
    assert.equal(schema2.available, false);
    assert.match(schema2.error!, /unsupported.*schema.*2/);
    const timeout = await healthService({ err: Object.assign(new Error('x'), { killed: true }) }).photonicsHealth(root);
    assert.equal(timeout.error, 'timeout after ' + String(PHOTONICS_HEALTH_TIMEOUT_MS / 1000) + 's');
    const nobash = await healthService({ err: Object.assign(new Error('spawn bash ENOENT'), { code: 'ENOENT' }) }).photonicsHealth(root);
    assert.equal(nobash.error, 'bash not found');
    const stderrLast = await healthService({ err: Object.assign(new Error('x'), { code: 1 }), stderr: 'a\n[photonics-tools] boom\n' }).photonicsHealth(root);
    assert.equal(stderrLast.error, '[photonics-tools] boom');
    class Throwing extends ToolchainServiceImpl {
        protected override readonly execFileFn: ExecFileFn = () => { throw new Error('kaboom'); };
    }
    assert.equal((await new Throwing().photonicsHealth(root)).error, 'kaboom');
});

test('photonicsHealth: 同一脚本在途时复用同一次调用', async () => {
    const root = workspaceWithScript();
    const calls: unknown[] = [];
    const svc = healthService({ err: null, stdout: OK_JSON }, calls as never);
    const [a, b] = await Promise.all([svc.photonicsHealth(root), svc.photonicsHealth(root)]);
    assert.equal(calls.length, 1);
    assert.deepEqual(a, b);
    await svc.photonicsHealth(root);
    assert.equal(calls.length, 2);
});

test('parsePhotonicsHealth: 字段类型不对时按保守默认值处理，不抛出', () => {
    const h = parsePhotonicsHealth('{"schema":1,"ok":"yes","tools":[{"name":"a","ok":1},{"x":1},null],"env":{"mode":3}}')!;
    assert.equal(h.ok, false);
    assert.deepEqual(h.tools, [{ name: 'a', version: null, ok: false, required: false, error: null }]);
    assert.deepEqual(h.env, { mode: '', image: '', python: '' });
    assert.equal(parsePhotonicsHealth('null'), undefined);
    assert.equal(parsePhotonicsHealth('[]'), undefined);
});

test('photonicsHealth: 沙箱模式不跑脚本，返回 managed（装好的产品里不能列出一排内部报错）', async () => {
    const root = workspaceWithScript();
    const calls: Array<{ cmd: string; args: string[]; timeout: number; cwd?: string }> = [];
    const before = process.env.LF_ISOLATION;
    process.env.LF_ISOLATION = 'sandbox';
    try {
        const h = await healthService({ err: null, stdout: OK_JSON }, calls).photonicsHealth(root);
        assert.deepEqual(h, { available: false, managed: true, ok: false, tools: [] });
        assert.equal(calls.length, 0);
    } finally {
        if (before === undefined) { delete process.env.LF_ISOLATION; } else { process.env.LF_ISOLATION = before; }
    }
});
