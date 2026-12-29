import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { test } from 'node:test';

//：sandbox 的“S 里不能有平台进程路径”靠结构保证：IDE 后端里只有 process-runner.ts 能 import child_process，
// 其余模块只能拿它包过的 execFile / spawn（sandbox 下拒绝）；`control`（不受模式限制）只准无头 agentic CLI 用。

const SRC = path.resolve(__dirname, '..', '..', '..', 'src');

function sources(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
        const f = path.join(dir, e.name);
        return e.isDirectory() ? sources(f) : /\.tsx?$/.test(e.name) && !/\.spec\./.test(e.name) ? [f] : [];
    });
}

const rel = (f: string) => path.relative(SRC, f).split(path.sep).join('/');
const files = sources(SRC);

test('child_process is imported only by tool-backend/process-runner.ts', () => {
    assert.ok(files.length > 50, 'source scan found too few files');
    const offenders = files.filter(f => /(?:from\s+|require\()\s*['"](?:node:)?child_process['"]|import\(\s*['"](?:node:)?child_process['"]/.test(fs.readFileSync(f, 'utf8'))).map(rel);
    assert.deepEqual(offenders, ['node/tool-backend/process-runner.ts']);
});

test('shell-out helpers other than child_process are not used either', () => {
    const offenders = files.filter(f => /\b(?:execa|shelljs|cross-spawn)\b/.test(fs.readFileSync(f, 'utf8'))).map(rel);
    assert.deepEqual(offenders, []);
});

test('`control` (the mode-independent process runner) is used only under node/agentic/', () => {
    const offenders = files.filter(f => /\bcontrol\b[^\n]*process-runner|process-runner[^\n]*\bcontrol\b/.test(fs.readFileSync(f, 'utf8'))).map(rel).filter(f => !f.startsWith('node/agentic/') && f !== 'node/tool-backend/process-runner.ts');
    assert.deepEqual(offenders, []);
});

test('node/agentic/ is not part of the IDE backend DI module', () => {
    const mod = fs.readFileSync(path.join(SRC, 'node', 'lightningphi-backend-module.ts'), 'utf8');
    assert.equal(/from\s+'\.\/agentic\//.test(mod), false);
});
