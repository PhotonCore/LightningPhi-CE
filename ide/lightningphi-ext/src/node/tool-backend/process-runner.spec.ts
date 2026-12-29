import { strict as assert } from 'assert';
import { test } from 'node:test';
import { execFile, spawn } from './process-runner';
import { isolationMode } from './mode';

//：LF_ISOLATION=sandbox 时任何平台进程都起不来；失败走原有的 callback / 'error' 事件，不是同步抛

const withMode = async (v: string | undefined, fn: () => Promise<void>) => {
    const old = process.env.LF_ISOLATION;
    if (v === undefined) {
        delete process.env.LF_ISOLATION;
    } else {
        process.env.LF_ISOLATION = v;
    }
    try {
        await fn();
    } finally {
        if (old === undefined) {
            delete process.env.LF_ISOLATION;
        } else {
            process.env.LF_ISOLATION = old;
        }
    }
};

test('isolation mode: local by default, sandbox otherwise, unknown values fail closed', () => {
    assert.equal(isolationMode({}), 'local');
    assert.equal(isolationMode({ LF_ISOLATION: 'local' }), 'local');
    assert.equal(isolationMode({ LF_ISOLATION: 'sandbox' }), 'sandbox');
    assert.equal(isolationMode({ LF_ISOLATION: 'Sandbox ' }), 'sandbox');
    assert.equal(isolationMode({ LF_ISOLATION: 'off' }), 'sandbox');
    assert.equal(isolationMode({ LF_ISOLATION: '' }), 'sandbox');
});

test('sandbox: execFile reports the denial through its callback and starts nothing', () => withMode('sandbox', async () => {
    const err = await new Promise<Error | null>(resolve => { execFile('echo', ['hi'], {}, e => resolve(e)); });
    assert.match(err?.message ?? '', /not available in sandbox mode/);
}));

test('sandbox: execFile without a callback and spawn emit an error event', () => withMode('sandbox', async () => {
    for (const make of [() => execFile('echo', ['hi']), () => spawn('echo', ['hi'])]) {
        const child = make();
        assert.equal(child.pid, undefined);
        const err = await new Promise<Error>(resolve => child.on('error', resolve));
        assert.match(err.message, /not available in sandbox mode/);
    }
}));

test('sandbox: the denied child has stdio streams and, with no error listener, only closes (no uncaught exception)', () => withMode('sandbox', async () => {
    const uncaught: Error[] = [];
    const onUncaught = (e: Error) => uncaught.push(e);
    process.on('uncaughtException', onUncaught);
    try {
        const child = spawn('echo', ['hi'], { stdio: ['ignore', 'pipe', 'pipe'] });
        assert.ok(child.stdout && child.stderr, 'a caller doing child.stdout.on(...) in the same tick must not hit null');
        child.stdout.on('data', () => undefined);
        const code = await new Promise<number | null>(resolve => child.on('close', resolve));
        assert.equal(code, -2);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(uncaught, []);
    } finally {
        process.off('uncaughtException', onUncaught);
    }
}));

test('sandbox: the mode is read on every call (no cached allow)', async () => {
    await withMode('local', async () => {
        const out = await new Promise<string>((resolve, reject) => execFile('echo', ['hi'], (e, so) => e ? reject(e) : resolve(so)));
        assert.equal(out.trim(), 'hi');
    });
    await withMode('sandbox', async () => {
        const err = await new Promise<Error | null>(resolve => { execFile('echo', ['hi'], e => resolve(e)); });
        assert.ok(err);
    });
});

test('local: spawn behaves like child_process.spawn', () => withMode('local', async () => {
    const child = spawn('echo', ['hi'], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout?.on('data', d => out += d);
    await new Promise(resolve => child.on('close', resolve));
    assert.equal(out.trim(), 'hi');
}));
