import { test } from 'node:test';
import * as assert from 'assert';
import { parseRegistry } from '../../common/flow-stages';
import * as fs from 'fs';
import * as path from 'path';
import { evaluateForm, formFields } from './stage-params-form';
import { envLabel, paramErrorText, verdictLabel } from './ui-labels';

test('#1146 siepic_sim 的网表可以不填（驱动缺省取同一运行里 siepic_netlist 的产出）', () => {
    const parsed = parseRegistry(fs.readFileSync(path.join(__dirname, '../../../src/common/flow-stages-sandbox.snapshot.json'), 'utf8'));
    assert.ok('stages' in parsed);
    const schema = parsed.stages.find(s => s.id === 'siepic_sim')!.paramsSchema!;
    const r = evaluateForm(schema, formFields(schema), {}, { run: 'r1', stage: 'siepic_sim' });
    assert.deepEqual(r.fieldErrors, {});
    assert.deepEqual(r.rendered?.args, []);
});

test('#1146 没装中文词条时界面文字保持英文原样，认不出的报错与取值原样显示', () => {
    assert.equal(paramErrorText('is required'), 'is required');
    assert.equal(paramErrorText('must be a finite number, got string'), 'must be a finite number, got string');
    assert.equal(paramErrorText('something else'), 'something else');
    assert.equal(envLabel('slurm'), 'batch');
    assert.equal(envLabel('slurm', 'Lab cluster'), 'Lab cluster');
    assert.equal(envLabel('cluster'), 'batch');
    assert.equal(envLabel('cluster', 'Lab cluster'), 'Lab cluster');
    assert.equal(envLabel('container'), 'container');
    assert.equal(verdictLabel('feasible'), 'feasible');
    assert.equal(verdictLabel('unknown-x'), 'unknown-x');
});
