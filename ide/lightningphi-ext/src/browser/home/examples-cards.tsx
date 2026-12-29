import * as React from 'react';
import { nls } from '@theia/core/lib/common/nls';
import { EXAMPLES, ExampleId } from '../../common/examples';
import { HomeCard, HomeCardContribution } from './home-card';
import { ExamplesModel } from './examples-model';

interface ExampleText {
    title: string;
    /** 悬停提示：这个示例生成什么 */
    hint: string;
}

const TEXTS: Record<ExampleId, () => ExampleText> = {
    digital: () => ({
        title: nls.localize('lightningflow/home/examples/digitalTitle', 'Digital · stagger sequencer'),
        hint: nls.localize('lightningflow/home/examples/digitalHint', 'Generate an N-channel stagger sequencer (4 channels, 4-tick stagger): RTL, cycle model, simulation and constraint check.'),
    }),
    optical: () => ({
        title: nls.localize('lightningflow/home/examples/opticalTitle', 'Optical · microring resonator'),
        hint: nls.localize('lightningflow/home/examples/opticalHint', 'Generate a single add-drop microring layout (r = 10 µm, gap = 0.2 µm) as GDS, then check, extract and simulate it.'),
    }),
    analog: () => ({
        title: nls.localize('lightningflow/home/examples/analogTitle', 'Analog · amplifier'),
        hint: nls.localize('lightningflow/home/examples/analogHint', 'Generate a common-source amplifier netlist and simulate it with ngspice (target gain 14 dB, bandwidth 10 MHz).'),
    }),
};

const STATUS_ICON = { pending: 'circle-outline', running: 'loading codicon-modifier-spin', ok: 'check', failed: 'error' } as const;

/**
 * 一个示例：一行可点击的短标题，点击即运行并在对应视图打开结果。
 * 环节与参数放在悬停提示里；运行状态、结果摘要和后续动作跟在标题后面（只在运行过之后才出现）。
 */
function ExampleRow(props: { id: ExampleId; model: ExamplesModel }): React.ReactElement {
    const { id, model } = props;
    const [, bump] = React.useReducer((n: number) => n + 1, 0);
    const [surfer, setSurfer] = React.useState<boolean | undefined>(undefined);
    React.useEffect(() => {
        const d = model.onDidChange(() => bump());
        return () => d.dispose();
    }, [model]);
    const s = model.state(id);
    const hasWave = !!s.waveform;
    React.useEffect(() => {
        if (hasWave) {
            model.surferInstalled().then(setSurfer);
        }
    }, [model, hasWave]);
    const text = TEXTS[id]();
    const running = s.phase === 'running' || s.verify?.phase === 'running';
    const verify = s.verify;
    const params = Object.entries(EXAMPLES[id].params).map(([k, v]) => `${k} = ${v}`).join(', ');
    const tooltip = `${text.hint}\n${nls.localize('lightningflow/home/examples/stage', 'Stage {0} · {1}', EXAMPLES[id].stage, params)}`;
    const statusId = `lf-home-example-${id}-status`;
    return <li className='lf-home-example-row' data-testid={`home-example-${id}`}>
        <div className='lf-home-example-line'>
            <button type='button' className='lf-home-example-link' data-testid={`home-example-${id}-generate`}
                title={tooltip} aria-describedby={statusId} disabled={running} onClick={() => model.generate(id)}>
                {text.title}
            </button>
            <span id={statusId} className='lf-home-example-status' role='status' data-testid={`home-example-${id}-status`}>
                {s.phase === 'running' && <><span className='codicon codicon-loading codicon-modifier-spin' /> {s.step}</>}
                {s.phase === 'ok' && <><span className='codicon codicon-check' /> {nls.localize('lightningflow/home/examples/done', 'Done · run {0}', s.run ?? '')}</>}
            </span>
        </div>
        {s.phase === 'failed' && <div className='lf-home-example-error' role='alert' data-testid={`home-example-${id}-error`}>
            <span className='codicon codicon-error' /> {s.error}
        </div>}
        {s.phase === 'ok' && <div className='lf-home-example-result'>
            {s.summary && <span className={`lf-home-example-summary ${s.pass === false ? 'lf-fail' : s.pass ? 'lf-pass' : ''}`} data-testid={`home-example-${id}-summary`}>{s.summary}</span>}
            <span className='lf-home-example-actions'>
                <button type='button' className='lf-home-example-action' data-testid={`home-example-${id}-open`} onClick={() => model.reopen(id)}>
                    {nls.localize('lightningflow/home/examples/open', 'Open {0}', EXAMPLES[id].open.split('/').pop())}
                </button>
                {id === 'digital' && hasWave && <button type='button' className='lf-home-example-action' data-testid='home-example-digital-waveform'
                    disabled={surfer !== true} onClick={() => model.openWaveform(id)}
                    title={surfer === false ? nls.localize('lightningflow/home/examples/noSurfer', 'Surfer is not installed. Run `npm run plugins`.') : undefined}>
                    {nls.localize('lightningflow/home/examples/openWaveform', 'Open waveform')}
                </button>}
                {id === 'optical' && <button type='button' className='lf-home-example-action' data-testid='home-example-optical-verify' disabled={running} onClick={() => model.verify()}>
                    {nls.localize('lightningflow/home/examples/verify', 'Verify and simulate')}
                </button>}
            </span>
            {id === 'digital' && hasWave && surfer === false && <div className='lf-home-hint' data-testid='home-example-digital-nosurfer'>
                {nls.localize('lightningflow/home/examples/noSurfer', 'Surfer is not installed. Run `npm run plugins`.')}
            </div>}
        </div>}
        {id === 'optical' && verify && <div className='lf-home-example-verify' data-testid='home-example-optical-verify-steps'>
            <ul>{verify.stages.map(st => <li key={st.id} className={`lf-${st.status}`}>
                <span className={`codicon codicon-${STATUS_ICON[st.status]}`} /> {st.id}
            </li>)}</ul>
            {verify.phase === 'ok' && <div className='lf-home-hint' data-testid='home-example-optical-verify-done'>
                {nls.localize('lightningflow/home/examples/verifyDone', 'Verification and simulation finished. Results are shown in the Simulation view.')}
            </div>}
            {verify.phase === 'failed' && <div className='lf-home-example-error' role='alert' data-testid='home-example-optical-verify-error'>
                <span className='codicon codicon-error' /> {verify.error}
            </div>}
        </div>}
    </li>;
}

/** Home 左列、Create new design 下面的示例面板（与另两个面板同一套 lf-home-card / lf-home-h）：数字、光学、模拟三个单行标题；不带商业绑定时也显示 */
export function exampleCards(model: ExamplesModel): HomeCardContribution {
    const card: HomeCard = {
        id: 'examples',
        order: 1,
        render: () => <section className='lf-home-card lf-home-examples' aria-labelledby='lf-home-examples-h' data-testid='home-examples'>
            <h2 className='lf-home-h' id='lf-home-examples-h'>{nls.localize('lightningflow/home/examples/heading', 'Try an example')}</h2>
            <ul className='lf-home-examples-list'>
                {(['digital', 'optical', 'analog'] as ExampleId[]).map(id => <ExampleRow key={id} id={id} model={model} />)}
            </ul>
        </section>,
    };
    return { cards: [card] };
}
