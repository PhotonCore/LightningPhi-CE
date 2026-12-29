import { strict as assert } from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';

// 回归：用例跑完进程不退出时，整批单测曾一直挂着没有输出；test-guard.js 要让它失败并点名

const GUARD = path.resolve(__dirname, '../../test-guard.js');

function runFixture(body: string): { status: number | null; out: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lf-test-guard-'));
    fs.writeFileSync(path.join(dir, 'fixture.spec.js'), `const { test } = require('node:test');\n${body}\n`);
    // NODE_TEST_CONTEXT 是外层 runner 给本进程的标记，留着的话内层 --test 不会照常运行
    const env: NodeJS.ProcessEnv = { ...process.env, LF_TEST_FILE_TIMEOUT_MS: '2000' };
    delete env.NODE_TEST_CONTEXT;
    const r = spawnSync(process.execPath, ['--require', GUARD, '--test', 'fixture.spec.js'], { cwd: dir, env, encoding: 'utf8', timeout: 30_000 });
    fs.rmSync(dir, { recursive: true, force: true });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

test('用例通过但留下句柄：限时内失败并点名文件与残留资源', () => {
    const r = runFixture(`test('leak', () => { setInterval(() => {}, 1000); });`);
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /\[test-guard\] fixture\.spec\.js 超过 2000 ms 没有退出/);
    assert.match(r.out, /残留资源: .*Timeout/);
});

test('正常结束的文件不受看门狗影响', () => {
    const r = runFixture(`test('ok', () => {});`);
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /test-guard/);
});
