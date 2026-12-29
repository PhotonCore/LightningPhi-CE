import { strict as assert } from 'assert';
import { test } from 'node:test';
import { FloorplanSpec, floorplanHints, gcPositions, onGrid } from './pds-floorplan';

const good: FloorplanSpec = { chip: 'chip1', pdk: 'siepic-ebeam', devices: [{ name: 'y1', cell: 'ebeam_y_1550', x_um: 200, y_um: 100, rotation: 0 }], gc_array: { n: 3, x_um: 60, y0_um: 40 } };

test('grid check tolerates float noise and rejects off-grid values', () => {
    assert.ok(onGrid(200));
    assert.ok(onGrid(0.015));
    assert.ok(onGrid(100.005));
    assert.ok(!onGrid(100.003));
    assert.ok(!onGrid(NaN));
});

test('GC positions follow the pitch along the axis', () => {
    assert.deepEqual(gcPositions(3, 60, 40, 127), [[60, 40], [60, 167], [60, 294]]);
    assert.deepEqual(gcPositions(2, 60, 40, 127, 'x'), [[60, 40], [187, 40]]);
});

test('a good spec has no hints', () => {
    assert.deepEqual(floorplanHints(good), []);
});

test('hints name the field: off-grid position, duplicate / reserved name, empty cell, GC count', () => {
    const bad: FloorplanSpec = {
        chip: 'bad chip', pdk: 'siepic-ebeam',
        devices: [{ name: 'GC9', cell: '', x_um: 100.003, y_um: 1, rotation: 0 }, { name: 'a', cell: 'c', x_um: 1, y_um: 1, rotation: 0 }, { name: 'a', cell: 'c', x_um: 1, y_um: 1, rotation: 0 }],
        gc_array: { n: 0, x_um: 1, y0_um: NaN },
    };
    const fields = floorplanHints(bad).map(h => h.field);
    for (const f of ['chip', 'devices[0].name', 'devices[0].cell', 'devices[0].x_um', 'devices[2].name', 'gc_array.n', 'gc_array.y0_um']) {
        assert.ok(fields.includes(f), f);
    }
});
