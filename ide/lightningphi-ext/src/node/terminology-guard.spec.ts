import { strict as assert } from 'assert';
import * as path from 'path';
import { test } from 'node:test';
import { scanJsonValues, scanRepo, scanSourceLiterals, scanText } from './terminology-guard';

test('守卫能抓到：i18n 值、手册文字、带空格的界面字面量（先红）', () => {
    assert.equal(scanJsonValues('a.json', '{"k/execSlurm": "GPU 服务器（Slurm）"}').length, 1);
    assert.equal(scanText('m.html', '<p>runs through slurm today</p>').length, 1);
    assert.equal(scanSourceLiterals('w.tsx', "nls.localize('k', 'Remote Slurm')").length, 1);
    assert.equal(scanSourceLiterals('w.tsx', "const x = `· Slurm ${id}`;").length, 1);
});

test('守卫不误报：标识符、键名、注释、已改好的文案', () => {
    assert.equal(scanJsonValues('a.json', '{"lightningflow/modelTrain/colSlurm": "作业号"}').length, 0);
    assert.equal(scanSourceLiterals('w.tsx', "case 'slurm': return nls.localize('lightningflow/modelTrain/execSlurm', 'GPU server (remote cluster)');").length, 0);
    assert.equal(scanSourceLiterals('w.tsx', "export const K = ['lumerical_slurm', 'run-slurm'];").length, 0);
    assert.equal(scanSourceLiterals('w.ts', '// 技术说明：目前由 Slurm 实现 it works').length, 0);
});

test('用户可见来源里 Slurm 命中为 0（lib/node → 仓库根；CE 导出树同样适用）', () => {
    const { hits, scanned } = scanRepo(path.resolve(__dirname, '../../..'));
    assert.ok(scanned > 20, `扫描文件数太少（${scanned}），根路径不对？`);
    assert.deepEqual(hits, []);
});
