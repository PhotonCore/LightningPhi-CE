# LightningAgent command line (Community Edition)

A small chat loop that lets a language model drive the flows installed here through function calling. Pure Python standard library (`urllib`), no extra dependency.
You bring your own OpenAI-compatible endpoint, API key and model; without them the command fails and prints no answer.

```bash
export LIGHTNINGPHI_API_BASE=https://<host>/v1      # the URL that serves POST <base>/chat/completions
export LIGHTNINGPHI_API_KEY=<your key>              # a local server that ignores keys still needs a non-empty value
export LIGHTNINGPHI_MODEL=<model name>
python3 scripts/agent/lightning_agent.py                         # interactive; empty line or /exit quits
python3 scripts/agent/lightning_agent.py --once "<task>" --yes   # one task, final answer on stdout
```

| Option | Meaning |
|---|---|
| `--once TASK` | non-interactive; the answer goes to stdout, progress and the log path to stderr |
| `--yes` | approve every stage run and file write. Without it the agent asks on the terminal; with `--once` and no terminal every run is refused (the model is told nothing was started) |
| `--workspace DIR` | absolute workspace (default `$LIGHTNINGPHI_WORKSPACE`, then `./lightningphi-workspace`); runs go to `<workspace>/runs/<run_id>/` |
| `--max-turns N` | model calls per user message (default 30) |
| `--request-timeout S` / `--timeout S` | seconds per model call (default 180) / per user message in total (default 1800) |
| `--log FILE` | session log, default `<workspace>/agent/<session>.jsonl` |

Exit codes: 0 final answer; 2 not configured; 3 timeout; 4 too many turns; 5 endpoint or network error; 130 interrupted.

## What the model can do

Tools are the registered flow stages of `scripts/common/stage_tools.py` (list, describe, run, read artifacts, write an input file), restricted to the single-ring example layout generator (stage `example_ring`, tool `run_example_ring`: writes `<run>/example_ring/ring.gds` from the ring radius and the coupling gap, no input file needed),
the SiEPIC stages on a GDS layout (the one `example_ring` wrote, or one you supply; `siepic_drc`, `siepic_verify`, `siepic_netlist`, `siepic_sim`), the parametric layout stage `pds_build` (gdsfactory templates), the stagger sequencer (stage `sequencer`, tool `run_sequencer`: the whole flow in one call, output under `<run>/sequencer/`)
and the single-stage amplifier (stage `amplifier`, tool `run_amplifier`: netlist, ngspice run, metrics and pass/fail in one call, output under `<run>/amplifier/`).
There is no shell tool: only the registered stage commands are started, with arguments rendered from the stage's parameter schema. Files are read and written only under the workspace.
The model sees the base prompt `prompts/base.md`: general rules (approval, no blind retries, workspace only, no invented numbers, one or two questions at a time, pending values, quote tool data only)
and a short usage section for the sequencer, the single-ring example and the SiEPIC stages with `pds_build`, and the amplifier.

The session log is JSON lines: `session_start`, `user`, `assistant` (with `tool_calls`), `tool` (arguments and result), `error`, `session_end`. The API key is never written.
`example_ring` and the SiEPIC stages run directly on this machine (they need `klayout` and the SiEPIC Python packages; `pds_build` needs `gdsfactory`); when something is missing they report `missing_dependency` and name it. The sequencer needs `iverilog` and the amplifier needs `ngspice` (exit code 2 and a `missing_dependency` result when it is missing).

## Example task: a 4-channel stagger sequencer

```bash
python3 scripts/agent/lightning_agent.py --yes --once \
  "I need a 4-channel stagger sequencer. The enables of adjacent channels must be at least 3 ticks apart. Generate the RTL and verify it."
```

What a good run looks like: the agent runs `run_sequencer` once with `channels` 4 and `stagger_ticks` 4 (the dse pick would be 2, which is below the requested spacing; allowed values are 1, 2, 4),
then reads `sequencer/report/report.json` and reports the numbers it contains. The RTL is `<workspace>/runs/<run_id>/sequencer/export/core.sv`.

How to judge the run, independent of what the model says:

```bash
python3 -c "import json,sys; r=json.load(open(sys.argv[1])); print(r['constraints_met'], r['channels'], r['stagger_ticks'])" <workspace>/runs/<run_id>/sequencer/report/report.json
```

It passes when `constraints_met` is `true`, `channels` is 4 and `stagger_ticks` is at least 3. `false` or `null` (a stage missing or stale) is a failure, whatever the final text says.

## Example task: a common-source amplifier

```bash
python3 scripts/agent/lightning_agent.py --yes --once \
  "Design a single-stage common-source amplifier. Targets: DC gain of at least 14 dB and a -3 dB bandwidth of at least 20 MHz. Choose W, L and the load resistor, run the simulation and verify the targets."
```

What a good run looks like: the agent reads the parameter ranges, picks W, L and the load resistor, runs `run_amplifier` with `target_gain_db` 14 and `target_bw_mhz` 20, reads `amplifier/report.json`
and, if `verdict` is `fail`, changes the parameters and runs again with a new `run_id` (at most three attempts), then reports the numbers the report contains.
The other parameters (supply voltage, bias, load capacitor) keep their documented defaults unless the agent says otherwise. The netlist, the raw ngspice output and the report are in `<workspace>/runs/<run_id>/amplifier/`.

How to judge the run, independent of what the model says: read the report of the run the final answer names, and check that the targets recorded in it are the ones in the task.

```bash
python3 -c "import json,sys; r=json.load(open(sys.argv[1])); print(r['verdict'], r['targets'], r['params'], r['metrics'])" <workspace>/runs/<run_id>/amplifier/report.json
```

It passes when `verdict` is `pass`, `targets` is `{'gain_db': 14.0, 'bw_mhz': 20.0}`, and `metrics.dc_gain_db` is at least 14 and `metrics.bw_3db_hz` at least 20e6. A `fail` verdict, or a final text that
claims success for a run whose report says `fail`, is a failure.

## Model requirements

The system prompt plus the tool definitions are about 7,000 tokens, and every tool result is added to the conversation. Use a model and server setting with a context of at least 16k tokens
and reliable function calling. A local server with a 4k default context (for example Ollama without a larger `num_ctx`) silently truncates the prompt, and a small CPU-only model may need
more than the default `--request-timeout` for one call; raise it if needed. The agent never answers by itself when the endpoint fails.

## Tests

```bash
python3 test/common/ce_agent.py        # fake OpenAI-compatible server; needs iverilog for the sequencer loop test and ngspice for the amplifier loop test
```

It covers the whole loop with scripted tool calls, the check that every `~{tool}` in the prompt is a registered tool and every exposed tool is mentioned, and the failure paths
(no key, timeout, too many turns, endpoint errors, approval refused).
