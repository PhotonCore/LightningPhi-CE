import * as React from 'react';
import { nls } from '@theia/core/lib/common/nls';
import { StaleInfo } from '../../common/process-stale';
import { ProcessStaleBadge } from './process-stale-badge';
import { StaOk, StaPath, StaResult, cornerLabel, fmtMhz, fmtNs, parseSta, pathLabel, pathPoints, sideMet, staLyrdbName, staPathLyrdb } from '../../common/sta-result';

/** 面板需要的外部能力：读 / 写运行目录下的文本，在 Layout 里带着标记库打开版图 */
export interface TimingIo {
    readText(path: string): Promise<string | undefined>;
    writeText(path: string, text: string): Promise<void>;
    openLayout(gds: string, rdb: string): Promise<void>;
}

type Loaded = { result: StaResult } | { missing: true } | { error: string };

const PARAM_LABELS: Array<[string, string, string]> = [
    ['clock_period_ns', 'Clock period', 'ns'], ['clock_uncertainty_ns', 'Clock uncertainty', 'ns'], ['io_delay_ns', 'I/O delay', 'ns'],
    ['report_paths', 'Paths listed', ''], ['report_io_paths', 'I/O paths', ''],
];

/** 逐项显示 sta.json 的 params（给了什么显示什么，没给的不编） */
function Params(props: { sta: StaOk }): React.ReactElement {
    const { sta } = props;
    const items = PARAM_LABELS.filter(([k]) => sta.params?.[k] !== undefined && sta.params?.[k] !== null)
        .map(([k, label, unit]) => `${label}: ${typeof sta.params[k] === 'boolean' ? (sta.params[k] ? 'on' : 'off') : `${sta.params[k]}${unit ? ` ${unit}` : ''}`}`);
    return <div className='lf-muted lf-timing-params' data-testid='timing-params'>
        {[`PDK: ${sta.pdk}`, `Corner: ${cornerLabel(sta.corner, sta.corner_info)}`, ...items].join(' · ')}</div>;
}

function Verdict(props: { met: boolean | undefined; what: string }): React.ReactElement {
    const { met, what } = props;
    return <span className={met ? 'lf-timing-met' : 'lf-bad'} data-testid={`timing-${what}-verdict`}>
        {met === undefined ? '—' : met ? nls.localize('lightningflow/simulation/timingMet', 'met') : nls.localize('lightningflow/simulation/timingViolated', 'not met')}</span>;
}

function Summary(props: { sta: StaOk }): React.ReactElement {
    const { sta } = props;
    const setupMet = sideMet(sta.setup);
    const rows: Array<[string, string, string, string, boolean | undefined]> = [
        ['setup', 'Setup', fmtNs(sta.setup.wns_ns), fmtNs(sta.setup.tns_ns), setupMet],
    ];
    if (sta.hold) {
        rows.push(['hold', 'Hold', fmtNs(sta.hold.wns_ns), fmtNs(sta.hold.tns_ns), sideMet(sta.hold)]);
    }
    return <>
        <table className='lf-run-table lf-timing-summary' data-testid='timing-summary'>
            <thead><tr><th /><th>{nls.localize('lightningflow/simulation/timingWns', 'WNS (ns)')}</th><th>{nls.localize('lightningflow/simulation/timingTns', 'TNS (ns)')}</th>
                <th>{nls.localize('lightningflow/simulation/timingWorst', 'Worst slack (ns)')}</th><th>{nls.localize('lightningflow/simulation/timingVerdict', 'Timing')}</th></tr></thead>
            <tbody>{rows.map(([k, label, wns, tns, met]) => <tr key={k} data-kind={k}>
                <td>{label}</td><td data-testid={`timing-${k}-wns`}>{wns}</td><td data-testid={`timing-${k}-tns`}>{tns}</td>
                <td data-testid={`timing-${k}-slack`}>{fmtNs((k === 'setup' ? sta.setup : sta.hold!).worst_slack_ns)}</td><td><Verdict met={met} what={k} /></td></tr>)}</tbody>
        </table>
        <div className='lf-timing-fmax'>
            <span>{nls.localize('lightningflow/simulation/timingFmax', 'fmax')}: <b data-testid='timing-fmax'>{fmtMhz(sta.setup.fmax_mhz)}</b> MHz</span>
            {sta.setup.min_period_ns !== undefined && sta.setup.min_period_ns !== null && <span className='lf-muted'> · {nls.localize('lightningflow/simulation/timingMinPeriod',
                'minimum period {0} ns', fmtNs(sta.setup.min_period_ns))}{sta.setup.critical_clock ? ` (${sta.setup.critical_clock})` : ''}</span>}
        </div>
        {sta.clocks.length > 1 && <table className='lf-run-table'>
            <thead><tr><th>{nls.localize('lightningflow/simulation/timingClock', 'Clock')}</th><th>{nls.localize('lightningflow/simulation/timingPeriod', 'Period (ns)')}</th>
                <th>{nls.localize('lightningflow/simulation/timingSetupSlack', 'Setup slack (ns)')}</th><th>{nls.localize('lightningflow/simulation/timingHoldSlack', 'Hold slack (ns)')}</th><th>fmax (MHz)</th></tr></thead>
            <tbody>{sta.clocks.map(c => <tr key={c.name}><td>{c.name}</td><td>{fmtNs(c.period_ns)}</td><td>{fmtNs(c.setup_worst_slack_ns)}</td>
                <td>{fmtNs(c.hold_worst_slack_ns)}</td><td>{fmtMhz(c.fmax_mhz)}</td></tr>)}</tbody>
        </table>}
        <Params sta={sta} />
    </>;
}

function PathStages(props: { path: StaPath }): React.ReactElement {
    return <table className='lf-run-table lf-timing-stages' data-testid='timing-path-stages'>
        <thead><tr><th>{nls.localize('lightningflow/simulation/timingPin', 'Pin')}</th><th>{nls.localize('lightningflow/simulation/timingCell', 'Cell')}</th><th>{nls.localize('lightningflow/simulation/timingEdge', 'Edge')}</th>
            <th>{nls.localize('lightningflow/simulation/timingDelay', 'Delay (ns)')}</th><th>{nls.localize('lightningflow/simulation/timingArrival', 'Arrival (ns)')}</th></tr></thead>
        <tbody>{props.path.stages.map((s, i) => <tr key={i}><td>{s.pin}</td><td>{s.cell ?? (s.port ? 'port' : '—')}</td><td>{s.edge}</td><td>{fmtNs(s.delay_ns)}</td><td>{fmtNs(s.arrival_ns)}</td></tr>)}</tbody>
    </table>;
}

interface PathsProps { kind: 'setup' | 'hold'; paths: StaPath[]; canHighlight: (p: StaPath) => string | undefined; onHighlight: (p: StaPath) => void }

function Paths(props: PathsProps): React.ReactElement {
    const { kind, paths } = props;
    const [open, setOpen] = React.useState<number | undefined>();
    const title = kind === 'setup' ? nls.localize('lightningflow/simulation/timingSetupPaths', 'Setup paths') : nls.localize('lightningflow/simulation/timingHoldPaths', 'Hold paths');
    if (!paths.length) {
        return <div className='lf-muted' data-testid={`timing-${kind}-paths-empty`}>{title}: {nls.localize('lightningflow/simulation/timingNoPaths',
            'none listed (sta.json has no {0} paths)', kind)}</div>;
    }
    return <div data-testid={`timing-${kind}-paths`}>
        <div className='lf-run-stages-title'>{title}</div>
        <table className='lf-run-table lf-timing-paths'>
            <thead><tr><th>#</th><th>{nls.localize('lightningflow/simulation/timingStart', 'Startpoint')}</th><th>{nls.localize('lightningflow/simulation/timingEnd', 'Endpoint')}</th>
                <th>{nls.localize('lightningflow/simulation/timingSlack', 'Slack (ns)')}</th><th>{nls.localize('lightningflow/simulation/timingPathDelay', 'Delay (ns)')}</th><th /></tr></thead>
            <tbody>{paths.map(p => {
                const why = props.canHighlight(p);
                return <React.Fragment key={p.rank}>
                    <tr className='lf-timing-path' data-testid='timing-path' data-rank={p.rank} data-met={p.met} onClick={() => setOpen(open === p.rank ? undefined : p.rank)}>
                        <td>{p.rank}</td><td>{p.startpoint}</td><td>{p.endpoint}</td><td className={p.met ? '' : 'lf-bad'}>{fmtNs(p.slack_ns)}</td><td>{fmtNs(p.delay_ns)}</td>
                        <td><button className='theia-button secondary lf-small' data-testid='timing-show-layout' disabled={!!why} title={why ?? pathLabel(p)}
                            onClick={ev => { ev.stopPropagation(); props.onHighlight(p); }}>
                            <span className='codicon codicon-layers' /> {nls.localize('lightningflow/simulation/timingShowLayout', 'Show in Layout')}</button></td>
                    </tr>
                    {open === p.rank && <tr data-testid='timing-path-detail'><td colSpan={6}>
                        <div className='lf-muted'>{p.start_clock ? `clock ${p.start_clock}` : ''}{p.group ? ` · group ${p.group}` : ''}{why ? ` · ${why}` : ''}</div>
                        <PathStages path={p} /></td></tr>}
                </React.Fragment>;
            })}</tbody>
        </table>
    </div>;
}

/**
 * 环节的 Timing 区：只读环节目录下的 sta.json。unavailable 明说没有时序结果与原因；文件缺失或读不懂同样说明，不显示 0 或空白。
 * Show in Layout：把这条路径写成 KLayout 报告库（sta_<类型>_<名次>.lyrdb，环节目录里）并带着它打开环节的版图（没有版图的环节没有这个按钮的功能，写明原因）
 */
export function TimingPanel(props: { stage: string; dir: string; gds?: string; version: string; io: TimingIo; stale?: StaleInfo }): React.ReactElement {
    const { stage, dir, gds, version, io, stale } = props;
    const [loaded, setLoaded] = React.useState<Loaded | undefined>();
    const [top, setTop] = React.useState<string | undefined>();
    const [note, setNote] = React.useState<string | undefined>();
    React.useEffect(() => {
        let live = true;
        setLoaded(undefined);
        setNote(undefined);
        (async () => {
            const text = await io.readText(`${dir}/sta.json`);
            if (!live) { return; }
            if (text === undefined) {
                setLoaded({ missing: true });
                return;
            }
            try {
                setLoaded({ result: parseSta(text) });
            } catch (e) {
                setLoaded({ error: e instanceof Error ? e.message : String(e) });
                return;
            }
            // 版图的顶层单元：pnr.json 的 top，其次 stage.json 的 params.top / metrics.top
            for (const f of ['pnr.json', 'stage.json']) {
                try {
                    const j = JSON.parse(await io.readText(`${dir}/${f}`) ?? 'null');
                    const t = j?.top ?? j?.params?.top ?? j?.metrics?.top;
                    if (typeof t === 'string' && t) {
                        live && setTop(t);
                        return;
                    }
                } catch { /* try the next */ }
            }
            live && setTop(undefined);
        })();
        return () => { live = false; };
    }, [io, dir, version]);

    const head = <>
        <div className='lf-run-stages-title' data-testid='timing-title'>{nls.localize('lightningflow/simulation/timingTitle', 'Timing')} — {stage}</div>
        {stale && <ProcessStaleBadge info={stale} where='timing' />}
    </>;
    if (!loaded) {
        return <div className='lf-timing' data-stage={stage}>{head}<div className='lf-muted'><span className='codicon codicon-loading codicon-modifier-spin' /></div></div>;
    }
    if ('missing' in loaded) {
        return <div className='lf-timing lf-muted' data-stage={stage} data-testid='timing-unavailable'>{head}<span className='codicon codicon-warning' /> {nls.localize(
            'lightningflow/simulation/timingMissing', 'No timing result: the stage did not write sta.json.')}</div>;
    }
    if ('error' in loaded) {
        return <div className='lf-timing lf-bad' data-stage={stage} data-testid='timing-unavailable'>{head}<span className='codicon codicon-error' /> {nls.localize(
            'lightningflow/simulation/timingInvalid', 'Cannot read sta.json: {0}', loaded.error)}</div>;
    }
    const sta = loaded.result;
    if (sta.status === 'unavailable') {
        return <div className='lf-timing' data-stage={stage} data-testid='timing-unavailable'>{head}<span className='lf-muted'><span className='codicon codicon-warning' /> {nls.localize(
            'lightningflow/simulation/timingUnavailable', 'No timing result: {0}', sta.reason)}</span></div>;
    }
    const canHighlight = (p: StaPath): string | undefined =>
        !gds ? nls.localize('lightningflow/simulation/timingNoLayout', 'This stage produces no layout to highlight.')
            : !pathPoints(p).length ? nls.localize('lightningflow/simulation/timingNoCoords', 'sta.json has no coordinates for this path (not placed yet).')
                : !top ? nls.localize('lightningflow/simulation/timingNoTop', 'The top cell of the layout is not recorded.') : undefined;
    const highlight = async (p: StaPath): Promise<void> => {
        const xml = top ? staPathLyrdb(p, top) : undefined;
        if (!xml || !gds) {
            return;
        }
        try {
            const rdb = `${dir}/${staLyrdbName(p)}`;
            await io.writeText(rdb, xml);
            await io.openLayout(`${dir}/${gds}`, rdb);
            setNote(undefined);
        } catch (e) {
            setNote(nls.localize('lightningflow/simulation/timingHighlightFailed', 'Cannot show the path in Layout: {0}', e instanceof Error ? e.message : String(e)));
        }
    };
    return <div className='lf-timing' data-stage={stage} data-testid='timing-panel'>
        {head}
        <Summary sta={sta} />
        <Paths kind='setup' paths={sta.paths.setup} canHighlight={canHighlight} onHighlight={highlight} />
        <Paths kind='hold' paths={sta.paths.hold} canHighlight={canHighlight} onHighlight={highlight} />
        {note && <div className='lf-bad' data-testid='timing-note'>{note}</div>}
    </div>;
}
