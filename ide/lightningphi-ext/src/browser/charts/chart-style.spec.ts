import { strict as assert } from 'assert';
import { test } from 'node:test';
import { SERIES_COLORS, formatTick, niceTicks } from './chart-style';

test('niceTicks：整齐的刻度，端点在范围内', () => {
    assert.deepEqual(niceTicks(0, 10), [0, 2, 4, 6, 8, 10]);
    assert.deepEqual(niceTicks(1530, 1570, 4), [1530, 1540, 1550, 1560, 1570]);
    assert.deepEqual(niceTicks(-0.3, 0.3), [-0.2, 0, 0.2]);
});

test('niceTicks：退化范围只给一个刻度', () => {
    assert.deepEqual(niceTicks(5, 5), [5]);
    assert.deepEqual(niceTicks(5, 1), [5]);
});

test('formatTick：大数 / 小数用科学计数法，普通数去掉浮点尾巴', () => {
    assert.equal(formatTick(0), '0');
    assert.equal(formatTick(1550), '1550');
    assert.equal(formatTick(0.1 + 0.2), '0.3');
    assert.equal(formatTick(1e6), '1e+6');
    assert.equal(formatTick(2e-5), '2e-5');
});

test('SERIES_COLORS 有 4 种', () => {
    assert.equal(SERIES_COLORS.length, 4);
});
