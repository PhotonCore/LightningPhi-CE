import { strict as assert } from 'assert';
import { test } from 'node:test';
import { DEFAULT_PROCESS_SIGNER, resolveProcessSigner } from './process-signer';

test('没有绑定签名者（公开版）：confirmed.by 记中性值，不读 git 署名', async () => {
    assert.equal(await resolveProcessSigner(undefined, '/w'), DEFAULT_PROCESS_SIGNER);
    assert.equal(DEFAULT_PROCESS_SIGNER, 'user');
});

test('绑定了签名者：用它给的名字（去空白）；空名字或抛错都退回中性值', async () => {
    assert.equal(await resolveProcessSigner({ name: async () => ' Ada ' }, '/w'), 'Ada');
    assert.equal(await resolveProcessSigner({ name: async () => '' }, '/w'), DEFAULT_PROCESS_SIGNER);
    assert.equal(await resolveProcessSigner({ name: async () => undefined }, '/w'), DEFAULT_PROCESS_SIGNER);
    assert.equal(await resolveProcessSigner({ name: async () => { throw new Error('no git'); } }, '/w'), DEFAULT_PROCESS_SIGNER);
});
