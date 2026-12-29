import * as React from 'react';
import { nls } from '@theia/core/lib/common/nls';
import { RunArtifactModel, RunResult } from './run-artifact-model';
import { ArtifactDef, ArtifactKind, ChartData, TABLE_MAX_ROWS, TableData } from './run-artifacts';
import { RunChart } from './run-chart';

function errorText(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
}

export function artifactKindLabel(kind: ArtifactKind): string {
    switch (kind) {
        case 'spectrum': return nls.localize('lightningflow/simulation/kindSpectrum', 'Spectrum');
        case 'eye': return nls.localize('lightningflow/simulation/kindEye', 'Eye diagram');
        case 'ber': return nls.localize('lightningflow/simulation/kindBer', 'BER bathtub curve');
        case 'crosstalk': return nls.localize('lightningflow/simulation/kindCrosstalk', 'Crosstalk');
        case 'table': return nls.localize('lightningflow/simulation/kindTable', 'Table');
        case 'gds': return nls.localize('lightningflow/simulation/kindGds', 'GDS');
    }
}

const loading = () => <div className='lf-muted'><span className='codicon codicon-loading codicon-modifier-spin' /> {nls.localize('lightningflow/simulation/artifactLoading', 'Loading…')}</div>;
const failed = (what: string, e: string) => <div className='lf-muted' title={what}><span className='codicon codicon-error' /> {nls.localize('lightningflow/simulation/artifactFailed', 'Cannot read {0}: {1}', what, e)}</div>;

/** 曲线类产物（谱图 / 眼图 / BER / 串扰）：读数据文件，成功画图，失败显示原因 */
function ChartArtifact(props: { model: RunArtifactModel; dir: string; def: ArtifactDef }): React.ReactElement {
    const { model, dir, def } = props;
    const [state, setState] = React.useState<{ data?: ChartData; error?: string }>({});
    React.useEffect(() => {
        let live = true;
        setState({});
        model.chart(dir, def).then(data => live && setState({ data }), e => live && setState({ error: errorText(e) }));
        return () => { live = false; };
    }, [model, dir, def]);
    return state.data ? <RunChart data={state.data} /> : state.error ? failed(def.path, state.error) : loading();
}

/** table 产物：读 csv / json，列头显示 label（带单位），值按文本原样显示；超过 500 行只显示前 500 行并注明总行数 */
function TableArtifact(props: { model: RunArtifactModel; dir: string; def: ArtifactDef }): React.ReactElement {
    const { model, dir, def } = props;
    const [state, setState] = React.useState<{ data?: TableData; error?: string }>({});
    React.useEffect(() => {
        let live = true;
        setState({});
        model.table(dir, def).then(data => live && setState({ data }), e => live && setState({ error: errorText(e) }));
        return () => { live = false; };
    }, [model, dir, def]);
    const t = state.data;
    if (!t) {
        return state.error ? failed(def.path, state.error) : loading();
    }
    return <div>
        <div className='lf-run-table-wrap'>
            <table className='lf-run-table'>
                <thead><tr>{t.columns.map(c => <th key={c.column}>{c.unit ? `${c.label} (${c.unit})` : c.label}</th>)}</tr></thead>
                <tbody>{t.rows.map((r, i) => <tr key={i}>{r.map((v, j) => <td key={j}>{v}</td>)}</tr>)}</tbody>
            </table>
        </div>
        {!t.rows.length && <div className='lf-muted'>{nls.localize('lightningflow/simulation/tableEmpty', 'The table has no rows.')}</div>}
        {t.total > t.rows.length && <div className='lf-muted lf-run-table-more'>{nls.localize('lightningflow/simulation/tableTruncated',
            'Showing the first {0} of {1} rows.', TABLE_MAX_ROWS, t.total)}</div>}
    </div>;
}

/** PNG 产物：读文件转成 data URL 显示；读不出来显示原因 */
function ImageArtifact(props: { model: RunArtifactModel; dir: string; rel: string; title: string }): React.ReactElement {
    const { model, dir, rel, title } = props;
    const [state, setState] = React.useState<{ src?: string; error?: string }>({});
    React.useEffect(() => {
        let live = true;
        setState({});
        model.image(dir, rel).then(src => live && setState({ src }), e => live && setState({ error: errorText(e) }));
        return () => { live = false; };
    }, [model, dir, rel]);
    return state.src ? <img className='lf-run-image' src={state.src} alt={title} title={rel} /> : state.error ? failed(rel, state.error) : loading();
}

/**
 * Run 标签页的 Results 区：选中运行里每个环节目录的 manifest.json 列出的曲线 / 表格 / 图片产物（docs/mlir/03-layout.md §11.2）。
 * gds 产物不在这里显示——版图在 Layout 里打开，图层属性文件由 manifest 带出。
 * 读取方不认识的项（未知 kind、不安全的 path、重复 id）每项列一行（id、title、原因），不静默当作不存在。
 * 没有任何 manifest 时：后端认识的运行整区不出；其他运行与结果目录给一行提示
 */
export function RunResults(props: { model: RunArtifactModel; id: string; showEmpty: boolean; openFile?: (file: string) => void; stages?: readonly string[] }): React.ReactElement | null {
    const { model, id, showEmpty, openFile, stages } = props;
    const all: RunResult[] | undefined = model.resultsOf(id);
    const results = stages ? all?.filter(r => stages.includes(r.stage)) : all;
    if (results === undefined || (!results.length && !showEmpty)) {
        return null;
    }
    const grouped = results.length > 1 || results.some(r => r.stage);
    // 版面：所有环节的图卡排进同一个网格连续排列，图少的环节与相邻环节并排；
    // 分组元素不占盒子（display: contents），环节名和环节级提示放在该组第一格的图上方。没有图的环节单独成行，排在网格之前
    const groups = results.map(r => ({ r, defs: r.manifest?.artifacts.filter(a => a.kind !== 'gds') ?? [] }));
    const head = (r: RunResult) => <>
        {grouped && r.stage && <div className='lf-run-result-stage'>{r.stage}</div>}
        {r.incomplete && <div className='lf-run-incomplete lf-bad' data-incomplete='true'><span className='codicon codicon-warning' /> {nls.localize('lightningflow/simulation/resultsIncomplete',
            'Partial output: this stage was stopped by the disk quota. The files below are kept but are not evidence that the stage passed.')}</div>}
        {r.error && <div className='lf-muted lf-bad' title={`${r.dir}/manifest.json`}><span className='codicon codicon-error' /> {nls.localize('lightningflow/simulation/manifestFailed', 'Cannot read manifest.json: {0}', r.error)}</div>}
        {r.specs?.length ? <div className='lf-run-specs'>
            <span className='lf-muted'>{nls.localize('lightningflow/simulation/picSpecs', 'PIC spec')}: </span>
            {r.specs.map(rel => openFile
                ? <a key={rel} className='lf-link lf-run-spec' data-spec={rel} title={`${r.dir}/${rel}`} onClick={() => openFile(`${r.dir}/${rel}`)}>{rel}</a>
                : <span key={rel} className='lf-run-spec' data-spec={rel} title={`${r.dir}/${rel}`}>{rel}</span>)}
        </div> : undefined}
        {r.manifest?.skipped.map(s => <div key={`skipped|${s.id}`} className='lf-muted lf-bad lf-run-skipped' data-artifact-id={s.id} title={`${r.dir}/manifest.json`}>
            <span className='codicon codicon-warning' /> {nls.localize('lightningflow/simulation/artifactSkipped', 'Not shown: {0} ({1}) — {2}', s.id, s.title, s.reason)}
        </div>)}
    </>;
    const group = ({ r, defs }: typeof groups[number]) => <div key={`${r.stage}|${r.dir}`} className='lf-run-result-group' data-stage={r.stage || undefined}>
        {!defs.length && head(r)}
        {r.manifest && !defs.length && <div className='lf-muted'>{nls.localize('lightningflow/simulation/noArtifact', 'The manifest lists no curve or image results.')}</div>}
        {defs.map((def, i) => <div key={def.id} className={`lf-run-cell${def.kind === 'table' && !def.image ? ' lf-run-cell-wide' : ''}`}>
            {i === 0 ? head(r) : grouped && r.stage && <div className='lf-run-result-stage-cont lf-muted'>{r.stage}</div>}
            <figure className={`lf-run-artifact${def.kind === 'table' && !def.image ? ' lf-run-artifact-wide' : ''}`} data-kind={def.kind}>
                <figcaption>{def.title}<span className='lf-muted'> · {artifactKindLabel(def.kind)}{def.generated || r.manifest?.generated ? ` · ${def.generated ?? r.manifest?.generated}` : ''}</span></figcaption>
                {def.image ? <ImageArtifact model={model} dir={r.dir} rel={def.image} title={def.title} />
                    : def.kind === 'table' ? <TableArtifact model={model} dir={r.dir} def={def} /> : <ChartArtifact model={model} dir={r.dir} def={def} />}
            </figure>
        </div>)}
    </div>;
    return <div className='lf-run-results'>
        <div className='lf-run-stages-title'>{nls.localize('lightningflow/simulation/runResults', 'Results')}</div>
        {!results.length && <div className='lf-muted' title={nls.localize('lightningflow/simulation/noResultsHint', 'Results appear here once a run writes manifest.json.')}>
            {nls.localize('lightningflow/simulation/noResults', 'No result files yet.')}</div>}
        {groups.filter(g => !g.defs.length).map(group)}
        <div className='lf-run-grid'>{groups.filter(g => g.defs.length).map(group)}</div>
    </div>;
}

/** siepic_sim 的 S 参数曲线：用 Results 同一个曲线组件，每个端口对一条 */
export function SiepicSparamsChart(props: { model: RunArtifactModel; dir: string }): React.ReactElement {
    const { model, dir } = props;
    const [state, setState] = React.useState<{ data?: ChartData; error?: string }>({});
    React.useEffect(() => {
        let live = true;
        setState({});
        model.sparams(dir).then(c => live && setState({ data: { kind: 'lines', xLabel: c.xLabel, yLabel: c.yLabel, yLog: false, series: c.series } }), e => live && setState({ error: errorText(e) }));
        return () => { live = false; };
    }, [model, dir]);
    return state.data ? <RunChart data={state.data} /> : state.error ? failed(`${dir}/sparams.json`, state.error) : loading();
}
