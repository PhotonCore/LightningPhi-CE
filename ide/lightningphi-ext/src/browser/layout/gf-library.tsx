import * as React from 'react';
import { GdsfactoryService, GfCell, GfLibrary, GfParam } from '../../common/gdsfactory-protocol';
import { EmptyState, ListRow, PaneHint, PaneStatus, SearchBox, withNodes } from '../pane/pane';
import { nls } from '@theia/core/lib/common/nls';

interface Props {
    service: GdsfactoryService;
    /** 生成的版图写到这里（工作区的 out/layout/gdsfactory） */
    outDir: string | undefined;
    /** 生成完用查看器打开 */
    open(gds: string, lyp?: string): void;
}

/** 列表最多显示多少条（全部 325 个一次渲染也不慢，但滚动起来太长） */
const MAX_ROWS = 300;

/**
 * Layout 视图的 Library 页：gdsfactory 通用 PDK 的标准器件，搜索、改参数、生成 GDS（带同名 .lyp）并打开。
 * 第一次切到这一页时才加载器件列表（后端有缓存）。
 */
export function GfLibraryView(props: Props): React.ReactElement {
    const [lib, setLib] = React.useState<GfLibrary | undefined>();
    const [filter, setFilter] = React.useState('');
    const [selected, setSelected] = React.useState<GfCell | undefined>();
    const [values, setValues] = React.useState<{ [name: string]: string }>({});
    const [building, setBuilding] = React.useState(false);
    const [message, setMessage] = React.useState<{ error?: string; ok?: string } | undefined>();

    React.useEffect(() => {
        props.service.library().then(setLib);
    }, []);

    const defaults = (c: GfCell) => Object.fromEntries(c.params.map(p => [p.name, show(p.default)]));
    const select = (c: GfCell) => {
        setSelected(selected?.name === c.name ? undefined : c);
        setValues(defaults(c));
        setMessage(undefined);
    };

    const build = async () => {
        if (!selected || !props.outDir) {
            return;
        }
        const params: { [name: string]: unknown } = {};
        for (const p of selected.params) {
            const text = values[p.name] ?? '';
            if (text !== show(p.default)) {
                const v = parse(p, text);
                if (v instanceof Error) {
                    setMessage({ error: `${p.name}: ${v.message}` });
                    return;
                }
                params[p.name] = v;
            }
        }
        setBuilding(true);
        setMessage(undefined);
        const r = await props.service.build(selected.name, params, props.outDir);
        setBuilding(false);
        if (r.error || !r.gds) {
            setMessage({ error: r.error ?? nls.localize('lightningflow/layout/buildFailed', 'Build failed') });
        } else {
            setMessage({ ok: `${r.gds.split('/').pop()} · ${r.bbox?.map(v => v.toFixed(1)).join(' × ')} µm` });
            props.open(r.gds, r.lyp);
        }
    };

    if (!lib) {
        return <PaneStatus state='busy'>{nls.localize('lightningflow/layout/loadingPdk', 'Loading the gdsfactory generic PDK…')}</PaneStatus>;
    }
    if (lib.error) {
        return <EmptyState icon='codicon-library'>{nls.localize('lightningflow/layout/gfUnavailable', 'gdsfactory is not available: {0}', lib.error)}</EmptyState>;
    }
    const f = filter.toLowerCase();
    const shown = lib.cells.filter(c => !f || c.name.toLowerCase().includes(f) || c.doc.toLowerCase().includes(f));
    const changed = selected ? selected.params.filter(p => (values[p.name] ?? '') !== show(p.default)).length : 0;

    return <>
        <SearchBox value={filter} placeholder={nls.localize('lightningflow/layout/searchComponents', 'Search components (ring, mzi, grating…)')} onChange={setFilter} />
        {shown.length === 0 && <div className='lf-pane-hint'>{nls.localize('lightningflow/layout/noMatch', 'No match.')}</div>}
        {shown.slice(0, MAX_ROWS).map(c => <React.Fragment key={c.name}>
            <ListRow icon='codicon-symbol-class' label={c.name} title={c.doc}
                selected={selected?.name === c.name} onClick={() => select(c)} />
            {selected?.name === c.name && <div className='lf-gf-form'>
                {c.params.length === 0
                    ? <div className='lf-pane-hint'>{nls.localize('lightningflow/layout/noParams', 'No editable parameters.')}</div>
                    : <div className='lf-gf-params'>
                        {c.params.map(p => {
                            const dirty = (values[p.name] ?? '') !== show(p.default);
                            return <label key={p.name} className={`lf-gf-param ${dirty ? 'lf-dirty' : ''}`}
                                title={`${p.name} (${p.kind})\n${nls.localize('lightningflow/layout/paramDefault', 'default: {0}', show(p.default) || nls.localize('lightningflow/layout/none', 'none'))}`}>
                                <span className='lf-gf-param-name'>{p.name}</span>
                                {p.kind === 'bool'
                                    ? <input type='checkbox' checked={values[p.name] === 'true'}
                                        onChange={e => setValues({ ...values, [p.name]: String(e.currentTarget.checked) })} />
                                    : <input className='theia-input' value={values[p.name] ?? ''} placeholder={p.kind === 'null' ? nls.localize('lightningflow/layout/defaultPlaceholder', 'default') : ''}
                                        spellCheck={false} onChange={e => setValues({ ...values, [p.name]: e.currentTarget.value })}
                                        onKeyDown={e => { if (e.key === 'Enter') { build(); } }} />}
                            </label>;
                        })}
                    </div>}
                <div className='lf-pane-inline lf-gf-actions'>
                    <button className='theia-button lf-primary' disabled={building || !props.outDir} onClick={build}>
                        <span className={`codicon ${building ? 'codicon-loading codicon-modifier-spin' : 'codicon-play'}`} />{nls.localize('lightningflow/layout/generate', 'Generate')}</button>
                    <button className='theia-button secondary' disabled={building || changed === 0} title={nls.localize('lightningflow/layout/resetTooltip', 'Back to the default parameters')}
                        onClick={() => setValues(defaults(c))}>{nls.localize('lightningflow/layout/reset', 'Reset')}</button>
                </div>
                {message?.error && <div className='lf-pane-error'>{message.error}</div>}
                {message?.ok && <PaneStatus state='ok'>{message.ok}</PaneStatus>}
            </div>}
        </React.Fragment>)}
        {shown.length > MAX_ROWS && <div className='lf-pane-hint'>{nls.localize('lightningflow/layout/moreRows', '{0} more, refine the search.', shown.length - MAX_ROWS)}</div>}
        <PaneHint>{withNodes(nls.localize('lightningflow/layout/generatedHint', 'Saved to {0}.'), <code>out/layout/gdsfactory/</code>)}</PaneHint>
    </>;
}

function show(v: GfParam['default']): string {
    return v === null ? '' : Array.isArray(v) ? v.join(', ') : String(v);
}

function parse(p: GfParam, text: string): unknown {
    const t = text.trim();
    switch (p.kind) {
        case 'number': {
            const n = Number(t);
            return t === '' || isNaN(n) ? new Error(nls.localize('lightningflow/layout/expectedNumber', 'expected a number')) : n;
        }
        case 'numbers': {
            const ns = t.split(/[\s,]+/).filter(Boolean).map(Number);
            return ns.some(isNaN) ? new Error(nls.localize('lightningflow/layout/expectedNumbers', 'expected numbers separated by commas')) : ns;
        }
        case 'bool':
            return t === 'true';
        case 'null':
            // 缺省是 None 的参数：填数字就当数字，否则当字符串
            return t === '' ? null : isNaN(Number(t)) ? t : Number(t);
        default:
            return text;
    }
}
