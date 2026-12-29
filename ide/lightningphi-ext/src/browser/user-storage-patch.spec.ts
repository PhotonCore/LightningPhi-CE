import { strict as assert } from 'assert';
import { test } from 'node:test';
import { patchUpdateFile } from './user-storage-patch';

test('user-storage 的 updateFile 把地址转成底层 file: 地址再调用（原样转发会被后端拒绝）', async () => {
    const calls: unknown[][] = [];
    const provider: any = {
        delegate: { updateFile: async (...a: unknown[]) => { calls.push(a); return 'stat'; } },
        toUnderlyingResource: (r: string) => r.replace('user-storage:/user', 'file:///cfg'),
        updateFile: async () => { throw new Error('should be replaced'); },
    };
    patchUpdateFile(provider);
    patchUpdateFile(provider); // 重复调用不叠加
    assert.equal(await provider.updateFile('user-storage:/user/settings.json', ['c'], { o: 1 }), 'stat');
    assert.deepEqual(calls, [['file:///cfg/settings.json', ['c'], { o: 1 }]]);
});

test('不是转发型提供者时不动它', () => {
    const provider: any = { updateFile: () => 'orig' };
    patchUpdateFile(provider);
    assert.equal(provider.updateFile(), 'orig');
});
