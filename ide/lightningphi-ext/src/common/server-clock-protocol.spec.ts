import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { STAGE_STALE_MS, nextStaleAt, stageView } from './run-stage';
import { clockOffset } from './server-clock-protocol';

//（契约 §11.4）：过期判据的「现在」= 浏览器时钟 + 后端时钟偏移
describe('clockOffset', () => {
    it('往返中点估计：后端读时间的时刻按 t0、t1 的中点算', () => {
        assert.equal(clockOffset(1000, 1060, 1020), 50);
        assert.equal(clockOffset(1000, 1010, 1010), 5);
    });
    it('后端时钟比浏览器慢时 offset 为负', () => {
        assert.equal(clockOffset(10_000, 10_000 - 360_000, 10_000), -360_000);
    });
});

describe('stage.json 过期判据按后端时钟', () => {
    const stage = (updatedMs: number) => ({ status: 'running' as const, updated: new Date(updatedMs).toISOString(), steps: [{ id: 'a', status: 'running' as const }] });

    it('写入方（后端）时钟比浏览器慢 6 分钟，健康心跳不判 stale', () => {
        const browserNow = 10_000_000_000;
        const offset = clockOffset(browserNow, browserNow - 360_000, browserNow);
        const writerNow = browserNow + offset;
        const read = stage(writerNow - 10_000);
        assert.equal(stageView(read, browserNow).state, 'failed', '不校正：误判 stale');
        assert.equal(stageView(read, browserNow + offset).state, 'probing', '校正后：健康心跳');
    });

    it('写入方（后端）时钟比浏览器快 6 分钟，死掉的写入方在 300 s 内判 stale', () => {
        const browserNow = 10_000_000_000;
        const offset = clockOffset(browserNow, browserNow + 360_000, browserNow);
        const beat = browserNow + offset;
        const read = stage(beat);
        const at = (secondsAfterLastBeat: number) => browserNow + secondsAfterLastBeat * 1000 + offset;
        assert.equal(stageView(read, at(290)).state, 'probing');
        assert.equal(stageView(read, at(301)).state, 'failed');
        assert.equal(stageView(read, browserNow + 301_000).state, 'probing', '不校正：updated 在未来，要多等 360 s');
        assert.equal(nextStaleAt({ pic: read }), beat + STAGE_STALE_MS + 1);
    });
});
