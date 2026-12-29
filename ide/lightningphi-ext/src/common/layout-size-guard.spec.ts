import { strict as assert } from 'assert';
import { test } from 'node:test';
import { LARGE_LAYOUT_MB_DEFAULT, formatMb, isLargeLayout, largeLayoutBytes } from './layout-size-guard';

const MB = 1024 * 1024;

test('the threshold defaults to 200 MB and unusable settings fall back to it', () => {
    assert.equal(LARGE_LAYOUT_MB_DEFAULT, 200);
    for (const bad of [undefined, null, 0, -5, NaN, Infinity, '300']) {
        assert.equal(largeLayoutBytes(bad), 200 * MB, String(bad));
    }
    assert.equal(largeLayoutBytes(50), 50 * MB);
});

test('a layout is large only above the threshold, and never when its size is unknown', () => {
    assert.equal(isLargeLayout(200 * MB, 200), false);
    assert.equal(isLargeLayout(200 * MB + 1, 200), true);
    assert.equal(isLargeLayout(51 * MB, 50), true);
    assert.equal(isLargeLayout(undefined, 200), false);
});

test('sizes are formatted in MB', () => {
    assert.equal(formatMb(250 * MB), '250 MB');
    assert.equal(formatMb(1.5 * MB), '1.5 MB');
});
