import * as React from 'react';
import { GdsfactoryService, PdkPcell, PdkPcellLibrary, PdkPcellParam } from '../../common/gdsfactory-protocol';
import { EmptyState, ListRow, PaneHint, PaneStatus, SearchBox, withNodes } from '../pane/pane';
import { nls } from '@theia/core/lib/common/nls';

interface Props {
    service: GdsfactoryService;
    pdk: string;
    pdkRoot: string;
    roots: string[];
    /** 生成完用查看器打开 */
    open(gds: string, lyp?: string): void;
    /** pcell：PDK 自带的 KLayout PCell；glayout：gLayout 模拟单元（同样的参数表单） */
    kind?: 'pcell' | 'glayout';
}

/**
 * Layout 视图 Library 里选了某个 PDK 时：PDK 自带的 KLayout PCell（管子、电容、电阻、双极管、电感、焊盘……），
 * 改参数、生成 GDS 并打开。有芯片用这个 PDK 时写到那颗芯片目录下的 pcells/，生成出来就能 DRC / LVS。
 * PCell 在模拟工具容器里加载（sky130 要十几秒，之后后端有缓存）。
 */
export function PdkPcellView(props: Props): React.ReactElement {
    const [lib, setLib] = React.useState<PdkPcellLibrary | undefined>();
    const [filter, setFilter] = React.useState('');
    const [selected, setSelected] = React.useState<PdkPcell | undefined>();
    const [values, setValues] = React.useState<{ [name: string]: string }>({});
    const [building, setBuilding] = React.useState(false);
    const [message, setMessage] = React.useState<{ error?: string; ok?: string } | undefined>();
    const glayout = props.kind === 'glayout';

    React.useEffect(() => {
        setLib(undefined);
        setSelected(undefined);
        (glayout ? props.service.analogLibrary(props.pdk, props.pdkRoot) : props.service.pdkLibrary(props.pdk, props.pdkRoot)).then(setLib);
    }, [props.pdk, props.pdkRoot, props.kind]);

    const key = (c: PdkPcell) => `${c.lib}.${c.name}`;
    const defaults = (c: PdkPcell) => Object.fromEntries(c.params.map(p => [p.name, show(p.default)]));
    const select = (c: PdkPcell) => {
        setSelected(selected && key(selected) === key(c) ? undefined : c);
        setValues(defaults(c));
        setMessage(undefined);
    };

    const build = async () => {
        if (!selected) {
            return;
        }
        const params: { [name: string]: unknown } = {};
        for (const p of selected.params) {
            const text = values[p.name] ?? '';
            if (text !== show(p.default)) {
                const v = parse(p, text);
                if (v instanceof Error) {
                    setMessage({ error: `${p.label}: ${v.message}` });
                    return;
                }
                params[p.name] = v;
            }
        }
        setBuilding(true);
        setMessage(undefined);
        const r = glayout ? await props.service.analogBuild(props.roots, props.pdk, selected.name, params, props.pdkRoot)
            : await props.service.pdkBuild(props.roots, props.pdk, selected.lib, selected.name, params, props.pdkRoot);
        setBuilding(false);
        if (r.error || !r.gds) {
            setMessage({ error: r.error ?? nls.localize('lightningflow/layout/buildFailed', 'Build failed') });
        } else {
            setMessage({ ok: `${r.gds.split('/').pop()} · ${r.bbox?.map(v => v.toFixed(2)).join(' × ')} µm${r.chip ? ` · ${r.chip}` : ''}`
                + (r.netlist ? ` · ${nls.localize('lightningflow/layout/lvsNetlistWritten', 'LVS netlist {0}', r.netlist.split('/').pop()!)}` : '') });
            // 回填 PDK 重算后的参数，界面上看到的就是实际生成用的
            if (r.params) {
                setValues({ ...values, ...Object.fromEntries(Object.entries(r.params).filter(([k]) => k in values).map(([k, v]) => [k, show(v)])) });
            }
            props.open(r.gds, r.lyp);
        }
    };

    if (!lib) {
        return <PaneStatus state='busy'>{glayout ? nls.localize('lightningflow/layout/loadingAnalogCells', 'Loading the gLayout analog cells for {0}…', props.pdk)
            : nls.localize('lightningflow/layout/loadingPcells', 'Loading the PCells of {0}…', props.pdk)}</PaneStatus>;
    }
    if (lib.error) {
        return <EmptyState icon='codicon-library'>{glayout ? nls.localize('lightningflow/layout/analogCellsUnavailable', 'Could not load the gLayout analog cells for {0}: {1}', props.pdk, lib.error)
            : nls.localize('lightningflow/layout/pcellsUnavailable', 'Could not load the PCells of {0}: {1}', props.pdk, lib.error)}</EmptyState>;
    }
    const f = filter.toLowerCase();
    const shown = lib.cells.filter(c => !f || c.name.toLowerCase().includes(f) || c.lib.toLowerCase().includes(f) || (c.label ?? '').toLowerCase().includes(f));
    const changed = selected ? selected.params.filter(p => (values[p.name] ?? '') !== show(p.default)).length : 0;

    return <>
        <SearchBox value={filter} placeholder={glayout ? nls.localize('lightningflow/layout/searchAnalogCells', 'Search analog cells (diff pair, mirror…)')
            : nls.localize('lightningflow/layout/searchPcells', 'Search PCells (nmos, cmim, rppd…)')} onChange={setFilter} />
        {shown.length === 0 && <div className='lf-pane-hint'>{nls.localize('lightningflow/layout/noMatch', 'No match.')}</div>}
        {shown.map(c => <React.Fragment key={key(c)}>
            <ListRow icon={glayout ? 'codicon-circuit-board' : 'codicon-symbol-class'} label={c.label ?? c.name} detail={glayout ? c.name : c.lib}
                title={glayout ? `${c.label ?? c.name}\n${c.doc ?? ''}` : `${c.lib}.${c.name}`}
                selected={!!selected && key(selected) === key(c)} onClick={() => select(c)} />
            {selected && key(selected) === key(c) && <div className='lf-gf-form'>
                {c.params.length === 0
                    ? <div className='lf-pane-hint'>{nls.localize('lightningflow/layout/noParams', 'No editable parameters.')}</div>
                    : <div className='lf-gf-params'>
                        {c.params.map(p => {
                            const dirty = (values[p.name] ?? '') !== show(p.default);
                            const set = (v: string) => setValues({ ...values, [p.name]: v });
                            return <label key={p.name} className={`lf-gf-param ${dirty ? 'lf-dirty' : ''}`}
                                title={`${p.name} (${p.kind}${p.unit ? `, ${p.unit}` : ''})\n${nls.localize('lightningflow/layout/paramDefault', 'default: {0}', show(p.default) || nls.localize('lightningflow/layout/none', 'none'))}`}>
                                <span className='lf-gf-param-name'>{p.label}{p.unit ? <span className='lf-muted'> ({p.unit})</span> : undefined}</span>
                                {p.kind === 'bool'
                                    ? <input type='checkbox' checked={values[p.name] === 'true'} onChange={e => set(String(e.currentTarget.checked))} />
                                    : p.choices
                                        ? <select className='theia-select' value={values[p.name] ?? ''} onChange={e => set(e.currentTarget.value)}>
                                            {p.choices.map(ch => <option key={String(ch.value)} value={String(ch.value)}>{ch.label}</option>)}
                                        </select>
                                        : <input className='theia-input' value={values[p.name] ?? ''} spellCheck={false}
                                            onChange={e => set(e.currentTarget.value)} onKeyDown={e => { if (e.key === 'Enter') { build(); } }} />}
                            </label>;
                        })}
                    </div>}
                <div className='lf-pane-inline lf-gf-actions'>
                    <button className='theia-button lf-primary' disabled={building} onClick={build}>
                        <span className={`codicon ${building ? 'codicon-loading codicon-modifier-spin' : 'codicon-play'}`} />{nls.localize('lightningflow/layout/generate', 'Generate')}</button>
                    <button className='theia-button secondary' disabled={building || changed === 0} title={nls.localize('lightningflow/layout/resetTooltip', 'Back to the default parameters')}
                        onClick={() => setValues(defaults(c))}>{nls.localize('lightningflow/layout/reset', 'Reset')}</button>
                </div>
                {message?.error && <div className='lf-pane-error'>{message.error}</div>}
                {message?.ok && <PaneStatus state='ok'>{message.ok}</PaneStatus>}
            </div>}
        </React.Fragment>)}
        {lib.notes.length > 0 && <div className='lf-pane-hint' title={lib.notes.join('\n')}>{lib.notes[0]}</div>}
        {glayout
            ? <PaneHint>{withNodes(nls.localize('lightningflow/layout/analogCellHint', 'Saved to {0} with a .spice netlist for LVS.'), <code>acells/</code>)}</PaneHint>
            : <PaneHint>{withNodes(nls.localize('lightningflow/layout/pcellHint', 'Saved to {0}.'), <code>pcells/</code>)}</PaneHint>}
    </>;
}

function show(v: PdkPcellParam['default']): string {
    return v === null || v === undefined ? '' : String(v);
}

function parse(p: PdkPcellParam, text: string): unknown {
    const t = text.trim();
    switch (p.kind) {
        case 'number':
        case 'int': {
            const n = Number(t);
            if (t === '' || isNaN(n)) {
                return new Error(nls.localize('lightningflow/layout/expectedNumber', 'expected a number'));
            }
            return p.kind === 'int' ? Math.round(n) : n;
        }
        case 'bool':
            return t === 'true';
        default:
            // 下拉选项的值可能是数值
            return p.choices?.find(c => String(c.value) === text)?.value ?? text;
    }
}
