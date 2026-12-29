/** TS 读取 PDK 版图配置快照：与 Py 读取同一份内容；没有条目不回退；不含 PDK 文件内容 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { profilePdkIds, profileSummary } from './pdk-layout-profile';

test('快照里的 PDK：光子两个 + 三个电子 PDK；保密 / ICS55 没有条目', () => {
    assert.deepEqual(profilePdkIds(), ['gdsfactory-generic', 'gf180mcuD', 'ihp-sg13g2', 'sky130A', 'siepic-ebeam'].sort());
    assert.equal(profileSummary('no-such-pdk'), undefined);
    assert.equal(profileSummary('ICsprout55'), undefined);
    assert.equal(profileSummary('toString'), undefined);
});

test('siepic-ebeam：芯片框必需，605 × 410 µm，已核对；光栅耦合器单元与间距', () => {
    const s = profileSummary('siepic-ebeam')!;
    assert.equal(s.kind, 'pic');
    assert.deepEqual(s.chip_frame, { required: true, default_um: [605, 410], layer: 'FLOORPLAN', verified: 'repo' });
    assert.deepEqual(s.grating_coupler, { cell: 'GC_TE_1550_8degOxide_BB', pitch_um: 127, verified: 'doc' });
    assert.equal(s.drc?.signoff, false);
});

test('电子 PDK：只有 ORFS 平台名；未核对的项 verified=false', () => {
    const s = profileSummary('sky130A')!;
    assert.equal(s.kind, 'digital');
    assert.equal(s.pnr_platform?.name, 'sky130hd');
    assert.equal(s.pnr_platform?.verified, 'repo');
    assert.equal(s.chip_frame.required, false);
    assert.equal(profileSummary('gf180mcuD')!.pnr_platform?.verified, false);
});

test('快照文件是 accel-dse pic/common/pdk_layout_profiles.json 的拷贝：schema 与 note 在、没有保密 PDK 字样', () => {
    const text = fs.readFileSync(path.join(__dirname, '../../src/common/pdk-layout-profiles.snapshot.json'), 'utf8');
    assert.equal(JSON.parse(text).schema, 'pdk_layout_profiles/1');
    assert.doesNotMatch(text, /ICsprout|ics55/i);
});
