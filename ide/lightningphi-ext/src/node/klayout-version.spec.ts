import { strict as assert } from 'assert';
import { test } from 'node:test';
import { PDK_MIN_KLAYOUT, drcFailureMessage, klayoutTooOldMessage, parseVersion, versionLess } from './klayout-version';

const RUBY_LOG = [
    '2026-12-26 11:19:00 +0000: Memory Usage (1150216K) : Executing rule Gat.g',
    "ERROR: In /pdk/ihp-sg13g2/libs.tech/klayout/tech/drc/ihp-sg13g2.drc: undefined local variable or method `absolute' for DRCEngine(...):DRC::DRCEngine",
    "ERROR: NameError: undefined local variable or method `absolute' for DRCEngine(...):DRC::DRCEngine in Executable::execute",
    "  /pdk/ihp-sg13g2/libs.tech/klayout/tech/drc/rule_decks/feol/5_8_gatpoly.drc:70:in `execute'",
].join('\n');

test('版本号：解析 / 比较（0.28.16 < 0.30.5；补零；读不懂不当作旧）', () => {
    assert.deepEqual(parseVersion('KLayout 0.28.16'), [0, 28, 16]);
    assert.deepEqual(parseVersion('0.30'), [0, 30, 0]);
    assert.equal(parseVersion('no version here'), undefined);
    assert.equal(versionLess('0.28.16', '0.30.5'), true);
    assert.equal(versionLess('0.30.5', '0.30.5'), false);
    assert.equal(versionLess('0.30.9', '0.30.5'), false);
    assert.equal(versionLess('0.9.9', '0.30.5'), true);
    assert.equal(versionLess('garbage', '0.30.5'), false);
});

test('IHP 的最低 KLayout 版本取自它自己的 run_drc.py / versions.txt：0.30.5', () => {
    assert.equal(PDK_MIN_KLAYOUT['ihp-sg13g2'], '0.30.5');
    assert.equal(PDK_MIN_KLAYOUT['sky130A'], undefined);
});

test('过旧提示：写明装的版本、需要的版本、去哪装', () => {
    const m = klayoutTooOldMessage('ihp-sg13g2', '0.28.16', '0.30.5');
    assert.match(m, /KLayout 0\.28\.16 is too old/);
    assert.match(m, /0\.30\.5 or newer/);
    assert.match(m, /klayout\.de\/build/);
});

test('DRC 失败原因：取 KLayout 的第一条 ERROR 行；规则里的 Ruby 关键字错误附上版本提示', () => {
    const m = drcFailureMessage('ihp-sg13g2', 1, RUBY_LOG, '0.28.16');
    assert.match(m, /^KLayout DRC failed \(exit 1\): ERROR: In \/pdk\/ihp-sg13g2\/.*undefined local variable or method `absolute'/);
    assert.match(m, /0\.30\.5 or newer/);
    assert.ok(!m.includes('in `execute'), '不把 Ruby 调用栈的尾部当原因');
});

test('DRC 失败原因：没有 ERROR 行就取日志末三行；不是版本问题的 PDK 不附版本提示', () => {
    const m = drcFailureMessage('sky130A', 2, 'a\nb\nc\nd\n', '0.28.16');
    assert.equal(m, 'KLayout DRC failed (exit 2): b\nc\nd.');
    assert.ok(!/too old/.test(m));
});
