import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { YOWASP_INSTALL_HINT, YOWASP_PROBE_TIMEOUT_MS, resolveYowasp } from './yowasp-path';

function fakeExe(dir: string, name: string): string {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    fs.writeFileSync(file, '#!/bin/sh\necho yowasp-yosys 0.0 stub\n');
    fs.chmodSync(file, 0o755);
    return file;
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'yowasp-path-'));

test('resolveYowasp：LF_YOWASP_YOSYS / ACCEL_YOWASP_YOSYS 显式指定时原样采用，优先级最高', () => {
    const d = tmp();
    try {
        const py = path.join(d, 'venv', 'bin', 'python');
        fakeExe(path.dirname(py), 'yowasp-yosys');
        assert.equal(resolveYowasp({ env: { LF_YOWASP_YOSYS: '/x/y', ACCEL_YOWASP_YOSYS: '/z', EPDA_SIEPIC_PYTHON: py, HOME: d }, home: d }), '/x/y');
        assert.equal(resolveYowasp({ env: { ACCEL_YOWASP_YOSYS: '/z', EPDA_SIEPIC_PYTHON: py }, home: d }), '/z');
    } finally {
        fs.rmSync(d, { recursive: true, force: true });
    }
});

test('resolveYowasp：默认取 EPDA_SIEPIC_PYTHON 同目录的 yowasp-yosys（桩可执行文件）', () => {
    const d = tmp();
    try {
        const bin = path.join(d, 'venv', 'bin');
        const exe = fakeExe(bin, 'yowasp-yosys');
        fakeExe(path.join(d, 'pathdir'), 'yowasp-yosys');
        const r = resolveYowasp({ env: { EPDA_SIEPIC_PYTHON: path.join(bin, 'python'), PATH: path.join(d, 'pathdir') }, home: d });
        assert.equal(r, exe, '同目录优先于 PATH');
    } finally {
        fs.rmSync(d, { recursive: true, force: true });
    }
});

test('resolveYowasp：同目录没有时，原有的设计仓缓存环境（存在即用）先于 PATH，保持私有行为', () => {
    const d = tmp();
    try {
        const cached = fakeExe(path.join(d, '.cache', 'accel-dse-eda', 'venv', 'bin'), 'yowasp-yosys');
        fakeExe(path.join(d, 'pathdir'), 'yosys');
        assert.equal(resolveYowasp({ env: { EPDA_SIEPIC_PYTHON: path.join(d, 'nope', 'python'), PATH: path.join(d, 'pathdir') }, home: d }), cached);
        assert.equal(resolveYowasp({ env: { PATH: '' }, home: d }), cached);
        const eda = fakeExe(path.join(d, 'eda', 'venv', 'bin'), 'yowasp-yosys');
        assert.equal(resolveYowasp({ env: { ACCEL_EDA_HOME: path.join(d, 'eda') }, home: d }), eda);
    } finally {
        fs.rmSync(d, { recursive: true, force: true });
    }
});

test('resolveYowasp：PATH 里先 yowasp-yosys 后 yosys；都没有回退到原默认路径（不存在，供报错展示）', () => {
    const d = tmp();
    try {
        const a = path.join(d, 'a');
        const b = path.join(d, 'b');
        fakeExe(a, 'yosys');
        const y = fakeExe(b, 'yowasp-yosys');
        assert.equal(resolveYowasp({ env: { PATH: [a, b].join(path.delimiter) }, home: d }), y);
        assert.equal(resolveYowasp({ env: { PATH: a }, home: d }), path.join(a, 'yosys'));
        assert.equal(resolveYowasp({ env: { PATH: path.join(d, 'empty') }, home: d }), path.join(d, '.cache', 'accel-dse-eda', 'venv', 'bin', 'yowasp-yosys'));
    } finally {
        fs.rmSync(d, { recursive: true, force: true });
    }
});

test('安装提示是中性文案，不引用导出树里不存在的脚本', () => {
    assert.match(YOWASP_INSTALL_HINT, /Install yowasp-yosys into the Python environment used by the stages \(ci\/install-core-deps\.sh does this\)/);
    assert.doesNotMatch(YOWASP_INSTALL_HINT, /setup\.sh|Netlist/);
});

test('yowasp probe leaves time for the first-run WASM compile', () => {
    assert.ok(YOWASP_PROBE_TIMEOUT_MS >= 5 * 60_000);
});
