import { strict as assert } from 'assert';
import { test } from 'node:test';
import { surferAvailable } from './surfer-status';

test('Surfer 装没装只问一次后端的 status 接口（不去请求会 404 的页面）', async () => {
    const real = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (url: string) => {
        calls.push(String(url));
        return { ok: true, json: async () => ({ available: false }) } as Response;
    }) as typeof fetch;
    try {
        assert.equal(await surferAvailable(), false);
        assert.equal(await surferAvailable(), false);
        assert.deepEqual(calls, ['/lightningflow/surfer/status']);
    } finally {
        globalThis.fetch = real;
    }
});
