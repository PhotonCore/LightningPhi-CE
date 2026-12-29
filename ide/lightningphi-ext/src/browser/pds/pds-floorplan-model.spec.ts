import { strict as assert } from 'assert';
import { test } from 'node:test';
import { FloorplanDoc } from '../../common/pds-floorplan';
import { docToForm, emptyForm, formHints, formMatchesDoc, formToSpec, newRow, previewGc } from './pds-floorplan-model';

const doc: FloorplanDoc = {
    schema: 1, chip: 'chip1', pdk: 'siepic-ebeam', profile_digest: 'x',
    frame: { size_um: [605, 410], bbox_um: [0, 0, 605, 410] },
    placements: [{ name: 'y1', cell: 'ebeam_y_1550', x_um: 200, y_um: 100, rotation: 90, bbox_um: [200, 100, 210, 110] }],
    gc_array: { cell: 'GC', axis: 'y', n: 2, pitch_um: 127, min_spacing_um: 60, x_um: 60, y0_um: 40, positions_um: [[60, 40], [60, 167]] },
    checks: { ok: true, violations: [] }, gds: { file: 'floorplan/chip1.gds', sha256: 'x', top_cell: 't' },
};

test('form → spec parses numbers; blank numbers become NaN so the hint fires', () => {
    const f = emptyForm();
    f.rows = [{ ...newRow([]), cell: 'ebeam_y_1550', x: '', rotation: '270' }];
    const spec = formToSpec(f);
    assert.equal(spec.devices[0].rotation, 270);
    assert.ok(Number.isNaN(spec.devices[0].x_um));
    assert.ok(formHints(f).some(h => h.field === 'devices[0].x_um'));
});

test('GC off → no gc_array in the spec', () => {
    const f = { ...emptyForm(), gcOn: false };
    assert.equal(formToSpec(f).gc_array, undefined);
});

test('a saved floorplan round-trips through the form and matches itself; any edit makes it stale', () => {
    const f = docToForm(doc);
    assert.ok(formMatchesDoc(f, doc));
    assert.ok(!formMatchesDoc({ ...f, rows: [{ ...f.rows[0], x: '230' }] }, doc));
    assert.ok(!formMatchesDoc({ ...f, gcN: '3' }, doc));
    assert.ok(!formMatchesDoc({ ...f, gcOn: false }, doc));
    assert.ok(!formMatchesDoc(f, undefined));
});

test('new rows get unused names', () => {
    const a = newRow([]);
    assert.equal(a.name, 'dev1');
    assert.equal(newRow([a, { ...a, name: 'dev3' }]).name, 'dev4');
});

test('GC preview needs the profile pitch', () => {
    const f = emptyForm();
    assert.deepEqual(previewGc(f, 127), [[60, 40], [60, 167]]);
    assert.deepEqual(previewGc(f, undefined), []);
});
