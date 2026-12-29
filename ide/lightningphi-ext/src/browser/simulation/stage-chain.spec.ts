import { strict as assert } from 'assert';
import { test } from 'node:test';
import { StageChain, StageOutcome, executeChain } from './stage-chain';

const fresh = (plan: string[]): StageChain => ({ target: plan[plan.length - 1], plan, done: false });

function runner(results: Record<string, StageOutcome | 'throw'>) {
    const launched: string[] = [];
    let changes = 0;
    return {
        launched,
        changes: () => changes,
        launch: async (id: string): Promise<StageOutcome> => {
            launched.push(id);
            const r = results[id];
            if (r === 'throw') {
                throw new Error('already running');
            }
            return r;
        },
        onChange: () => { changes++; },
    };
}

test('executeChain：按计划顺序逐个启动，全部 ok 则完成', async () => {
    const r = runner({ a: { ok: true }, b: { ok: true }, c: { ok: true } });
    const chain = await executeChain(fresh(['a', 'b', 'c']), r.launch, r.onChange);
    assert.deepEqual(r.launched, ['a', 'b', 'c']);
    assert.equal(chain.done, true);
    assert.equal(chain.failed, undefined);
    assert.equal(chain.current, undefined);
    assert.ok(r.changes() >= 4);
});

test('executeChain：第一个没 ok 的环节处停下，后面的不启动，也不重试', async () => {
    const r = runner({ a: { ok: true }, b: { ok: false, message: 'boom' }, c: { ok: true } });
    const chain = await executeChain(fresh(['a', 'b', 'c']), r.launch, r.onChange);
    assert.deepEqual(r.launched, ['a', 'b']);
    assert.deepEqual(chain.failed, { stage: 'b', message: 'boom' });
    assert.equal(chain.done, true);
    assert.equal(chain.current, undefined);
});

test('executeChain：启动抛异常也停在该环节并记原因', async () => {
    const r = runner({ a: 'throw', b: { ok: true } });
    const chain = await executeChain(fresh(['a', 'b']), r.launch, r.onChange);
    assert.deepEqual(r.launched, ['a']);
    assert.equal(chain.failed?.stage, 'a');
    assert.match(chain.failed!.message, /already running/);
});

test('executeChain：被取消（Stop）时即使该环节 ok 也不再往后走', async () => {
    const chain = fresh(['a', 'b']);
    const launched: string[] = [];
    await executeChain(chain, async id => { launched.push(id); chain.cancelled = true; return { ok: true }; }, () => undefined);
    assert.deepEqual(launched, ['a']);
    assert.equal(chain.failed?.stage, 'a');
    assert.equal(chain.done, true);
});
