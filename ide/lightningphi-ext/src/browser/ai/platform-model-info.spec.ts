import { strict as assert } from 'assert';
import { afterEach, beforeEach, test } from 'node:test';
import { declarePlatformModelBackend, designAgentAvailable, platformModel, resetPlatformModelForTest } from './platform-model-info';

const realFetch = globalThis.fetch;
let calls: string[] = [];

beforeEach(() => {
    resetPlatformModelForTest();
    calls = [];
    globalThis.fetch = (async (url: string) => {
        calls.push(String(url));
        return { ok: true, json: async () => ({ managed: true, url: 'http://m/v1' }) } as Response;
    }) as typeof fetch;
});

afterEach(() => {
    globalThis.fetch = realFetch;
});

test('公开版（后端没有 PlatformModel 贡献）：不发 /lf/platform-model 请求，按非托管处理', async () => {
    assert.deepEqual(await platformModel(), { managed: false });
    assert.equal(await designAgentAvailable(), true);
    assert.deepEqual(calls, []);
});

test('带 PlatformModel 后端贡献的装配声明之后才发请求，结果只请求一次', async () => {
    assert.deepEqual(await platformModel(), { managed: false });
    declarePlatformModelBackend();
    assert.deepEqual(await platformModel(), { managed: true, url: 'http://m/v1' });
    await platformModel();
    assert.deepEqual(calls, ['/lf/platform-model']);
    assert.equal(await designAgentAvailable(), false);
});
