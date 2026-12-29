import { strict as assert } from 'assert';
import { test } from 'node:test';
import { conclusionOf, floorplanCommand, paramSummary, parseFloorplan, rectArea, rectW } from './pnr-floorplan';

const doc = {
    schema: 'floorplan/1', top: 't', pdk: 'sky130hd', params: { utilization: 40 },
    die: { x0: 0, y0: 0, x1: 100.225, y1: 100.225 }, core: { x0: 2.3, y0: 2.72, x1: 97.98, y1: 97.92 },
    rows: { count: 35 }, io_pins: [], area: { utilization_pct: 42 }, floorplan_digest: 'abc',
};

test('floorplan.json is accepted only with schema floorplan/1 and die / core / digest', () => {
    assert.equal(parseFloorplan(JSON.stringify(doc)).doc?.top, 't');
    assert.match(parseFloorplan('{').error ?? '', /floorplan\.json/);
    assert.match(parseFloorplan(JSON.stringify({ ...doc, schema: 'floorplan/2' })).error ?? '', /unsupported schema/);
    assert.match(parseFloorplan(JSON.stringify({ ...doc, die: undefined })).error ?? '', /missing/);
});

test('rectangle sizes are rounded to nm', () => {
    assert.equal(rectW(doc.die), 100.225);
    assert.equal(rectW({ x0: 0, y0: 0, x1: 10.1234, y1: 2 }), 10.123);
    assert.equal(rectArea({ x0: 0, y0: 0, x1: 10.1234, y1: 2 }), 20.246);
});

test('the pnr conclusion is current / stale / none by the digest it recorded', () => {
    const st = (status: string, digest?: string) => JSON.stringify({ status, metrics: digest ? { floorplan_digest: digest } : {} });
    assert.equal(conclusionOf(doc as never, st('ok', 'abc')), 'current');
    assert.equal(conclusionOf(doc as never, st('ok', 'old')), 'stale');
    assert.equal(conclusionOf(doc as never, st('failed', 'old')), 'none');
    assert.equal(conclusionOf(doc as never, st('ok')), 'none');
    assert.equal(conclusionOf(doc as never, undefined), 'none');
    assert.equal(conclusionOf(doc as never, '{'), 'none');
    assert.equal(conclusionOf(undefined, st('ok', 'abc')), 'none');
});

test('the floorplan command is the stage command plus --until floorplan', () => {
    assert.equal(floorplanCommand("python3 scripts/Netlist/pnr.py --run out/runs/r1 --utilization '30'"), "python3 scripts/Netlist/pnr.py --run out/runs/r1 --utilization '30' --until floorplan");
});

test('parameter summary shows die/core when given, else utilization / aspect / margin', () => {
    assert.equal(paramSummary({ utilization: 30, aspect_ratio: 1, core_margin_um: 2, io_placement: 'auto' }), 'utilization 30% · aspect 1 · margin 2 µm · IO auto');
    assert.equal(paramSummary({ die_area: '0 0 100 100', core_area: '2 2 98 98' }), 'die 0 0 100 100 · core 2 2 98 98');
});
