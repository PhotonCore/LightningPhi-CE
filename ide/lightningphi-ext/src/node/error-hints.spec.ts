import { strict as assert } from 'assert';
import { test } from 'node:test';
import * as fs from 'fs';
import * as path from 'path';

/**
 * 错误信息里的安装提示不写目录名 `ui/`：私有仓里界面目录叫 ui，公开树里叫 ide，写死任何一个都会在另一边指错地方。
 * 一律说 “in the interface directory”（相对用户当前运行 npm 的那个目录）。
 */
const dirs = [path.resolve(__dirname, '../../src/node'), path.resolve(__dirname, '../../src/browser/pds')];
const files = dirs.flatMap(d => fs.readdirSync(d).filter(f => /\.tsx?$/.test(f) && !f.endsWith('.spec.ts')).map(f => path.join(d, f)));

test('node / pds 的用户可见提示里没有 “in ui/” 这类写死的目录名', () => {
    assert.ok(files.length > 50);
    const bad = files.flatMap(f => fs.readFileSync(f, 'utf8').split('\n')
        .map((l, i) => ({ f: path.basename(f), n: i + 1, l }))
        .filter(x => /\bin ui\/|\binside ui\/|`ui\/vendor/.test(x.l) && !/^\s*(\/\/|\*|\/\*)/.test(x.l)));
    assert.deepEqual(bad.map(x => `${x.f}:${x.n}`), []);
});

test('缺 gdsfactory / kweb / Surfer / Netron / gLayout 时的提示指向 “the interface directory”（公开树里没有的文件跳过）', () => {
    const dir = path.resolve(__dirname, '../../src/node');
    let checked = 0;
    for (const [f, n] of [['gdsfactory-service.ts', 2], ['kweb-server.ts', 1], ['surfer-server.ts', 1], ['netron-server.ts', 2], ['pds-service.ts', 1]] as const) {
        const file = path.join(dir, f);
        if (!fs.existsSync(file)) {
            continue;
        }
        checked++;
        assert.equal(fs.readFileSync(file, 'utf8').split('in the interface directory').length - 1 >= n, true, f);
    }
    assert.ok(checked >= 3);
});
