[![English](https://img.shields.io/badge/lang-English-blue)](CONTRIBUTING.md) [![简体中文](https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-lightgrey)](CONTRIBUTING.zh-CN.md)

# Contributing

Issues and changes are welcome. This page covers how to report an issue, how to find your way around the source, how to test a change, and how pull requests are handled. Read it before you submit.

## 1 Reporting issues

State what you did, the expected result, the actual result, your system and version, and minimal steps to reproduce. Do not report security problems publicly; see [SECURITY.md](SECURITY.md).

## 2 Source tour

This section is a map of the code. Run all commands from the repository root, using the `.venv/bin/python` installed as described in the [README](README.md).

### 2.1 Directory map

| Path | Contents |
| --- | --- |
| `core/scripts/common/` | `flow-stages.json` stage registry, `flow_stages.py` validation and reading, `runlog.py` run directory and stage records, `roots.py` path roots, `safe_fs.py` file reads that do not follow symbolic links, `stage_tools.py` and `stage_mcp_server.py` the stage tools and the MCP service, `pdk_open.py` open PDK registry, `chips.py` and `process_check.py` process checks |
| `core/scripts/agent/` | Command-line agent: `lightning_agent.py` the chat loop, `agent_tools.py` the tools it may call, `prompts/base.md` the base prompt |
| `core/scripts/flow.py` | Entry of the full flow engine. This release does not include one of its dependencies (`drv_seq_flow.py`), so it **cannot be run directly**; use the entry points of the examples below |
| `core/examples/sequencer/` | Digital example: `run.py` command line, `seqflow.py` the six stages, `seq_model.py` cycle model, `seq_check.py` cycle-by-cycle comparison, `stagger_*.v` and `tb_*.v` RTL and testbenches, `test_sequencer.py`, `test_synth.py` |
| `core/examples/amplifier/` | Analog example: `run.py` command line, `amp_lib.py` netlist generation, simulation and measurement, `test_amplifier.py` |
| `core/pic/common/siepic/` | Optical example: `example_ring.py` produces the layout; `driver.py` the stage driver; `run_example_ring.py`, `run_drc.py`, `run_verify.py`, `run_netlist.py`, `run_sim.py` the runners; `rt.py` shared runner helpers |
| `core/pic/common/siepic_*.py` | Command-line entry points of the optical stages (`siepic_drc.py`, `siepic_example_ring.py` and so on); each only calls `driver.main` |
| `core/pic/common/pds/`, `pds_build.py` | Parametric layout from gdsfactory templates: `pds_cli.py` command line, `gf_lib.py` the call into gdsfactory, `pds_build.py` the stage entry |
| `core/test/common/` | Core unit tests and the single-ring smoke test `ce_ring_smoke.py` |
| `ide/` | Graphical interface, a Theia application: `browser-app/` the application, `lightningphi-ext/src/{browser,common,node}` the views, the shared protocol and the back end, `scripts/` plugin download |
| `ci/` | Dependency lock files, install script, unit-test list `core-tests.txt`, smoke test, public gate and license scan |
| `.github/workflows/ci.yml` | Continuous integration: the `gate` and `core` jobs |
| `manual/` | User manual (English and Chinese), with its figures in `docs/img/manual/` |

### 2.2 One main thread

All examples follow the same pattern: **entry script → call stages in a fixed order → each stage writes its result to the run directory**.

Digital example (from entry to artifacts; indentation shows calls):

```text
core/examples/sequencer/run.py          main(): parse arguments, check the channel count
  seqflow.run_flow(a, want, Run(out))   in the order STAGES = dse, config, sim, rtl, export, report
    skipped when run.status(s) == "ok" (rerun with --force)
    stage_dse / stage_config / stage_sim / stage_rtl / stage_export / stage_report
      with run.stage(name, params): …   on entry writes <out>/<stage>/stage.json (running); on exit writes ok or failed
      st.save_json(...)                 artifacts go to disk, for example dse/selected.json
      stage_rtl                         simulates stagger_*.v with iverilog / vvp and compares with seq_model.py cycle by cycle
    stage_report                        summarizes into constraints_met in report/report.json
```

Optical example (stages are registered; one common driver):

```text
core/pic/common/siepic_drc.py           command-line entry (verify / netlist / sim likewise)
  siepic/driver.py  main(stage)         parser(stage) parses arguments → run_stage(stage, a)
    runlog.Run.open(--run)              run directory; run.stage(...) writes <run dir>/<stage>/stage.json
    STAGES[stage]                       stage_drc / stage_verify / stage_netlist / stage_sim
      run_runner("run_drc.py", …)       starts the runner as a subprocess (klayout / SiEPIC are imported only in the runner)
      artifacts: siepic_drc/drc.json etc.; the verdict goes to metrics in stage.json
```

A stage's name, inputs, outputs and parameters are registered once in `core/scripts/common/flow-stages.json`. `validate` in `flow_stages.py` checks them, and `runlog.require` checks that upstream artifacts exist before a stage starts. The graphical interface, the MCP service and the agent all read the same registry, so a registered stage is available in all three.

### 2.3 Reading the three examples

1. **Digital, stagger sequencer.** Entry `core/examples/sequencer/run.py`; the stages are in `seqflow.py` (functions `stage_*`); constraints and timing are in `timing` and `seq_model.py`. Artifacts are in `<out>/<stage>/`, and the final verdict is `<out>/report/report.json`. Run it with `python3 core/examples/sequencer/run.py --channels 4 --out /tmp/seq-run`. Stages already completed in the same `--out` are skipped, so add `--force` or use another directory when you change a parameter; `--stagger-ticks` accepts only 1, 2 or 4, and one output directory belongs to one channel count.
2. **Optical, single microring resonator.** The shortest way to read the whole chain is `core/test/common/ce_ring_smoke.py` (`run_chain`): `example_ring.py` produces the layout, then `siepic_drc.py`, `siepic_verify.py`, `siepic_netlist.py` and `siepic_sim.py` run in turn. The layout parameters (radius, gap) are in `build` in `example_ring.py`. Run it with `.venv/bin/python core/test/common/ce_ring_smoke.py`.
3. **Analog, amplifier.** Entry `core/examples/amplifier/run.py`; `amp_lib.py` writes the netlist, runs ngspice and measures gain, bandwidth, unity-gain frequency and power; `report.json` holds the verdict. Run it with `python3 core/examples/amplifier/run.py --out /tmp/amp-run --target-gain-db 14 --target-bw-mhz 10`.

### 2.4 The graphical interface

The interface is a Theia application with one extension, `ide/lightningphi-ext`. Each view registers itself through `ViewRegistration` in `src/browser/view-registration.ts`, so the navigation, the home page and the toolbar are built from the registered views. Stages run on the local machine from the workspace root, using the same registry as the command line. The Examples cards on the home page are defined in `src/common/examples.ts` and run by `src/browser/home/examples-model.ts`.

### 2.5 Adding a stage

1. **Script.** For the digital example, add `stage_<name>(run, a)` and put it in `fns` and `STAGES` of `run_flow`. For an optical-style stage, add `stage_<name>` to `core/pic/common/siepic/driver.py` and register it in `STAGES`, then create a runner of the same name and an entry `siepic_<name>.py`.
2. **Registration.** Add an entry to `stages` in `core/scripts/common/flow-stages.json` (`id`, `domain`, `command`, `inputs`, `outputs`, `params_schema` and so on); add any new artifact type to `artifacts` beforehand. Validate with `flow_stages.validate`.
3. **Tests.** Put them in `core/test/common/`, use only the standard library or the lock-file dependencies, and make a missing dependency fail rather than skip. Add one line to `ci/core-tests.txt`.
4. **Documentation.** Add a row to the stage table (Table A-2) in `manual/user-manual.md` and `manual/user-manual.zh-CN.md`, and update the README of the example directory where it has one.

## 3 Testing

```bash
bash ci/install-core-deps.sh .venv        # install dependencies (Debian / Ubuntu; needs sudo and network)
bash ci/run-core-tests.sh .venv           # run the unit tests listed in ci/core-tests.txt; any failure fails the run
.venv/bin/python ci/core_smoke_ring.py --core core   # single-ring smoke test (what CI runs)
python3 ci/public_gate.py .               # local public gate: secret patterns, file types, sizes, symbolic links
.venv/bin/python ci/license_scan.py --python   # license inventory of the Python dependencies
(cd ide && npm test)                      # unit tests of the graphical interface (after npm ci)
(cd ide && npm run test:e2e)              # end-to-end suite of the graphical interface, see ide/e2e/ce/README.md (after npm ci, npm run plugins, npm run build and npx playwright install chromium; add -- --shard=1/2 to split)
```

The sequencer tests are not in the list; run `core/examples/sequencer/test_sequencer.py` separately. For the longer full comparison use `core/examples/sequencer/seq_check.py` (about 30 seconds).

## 4 Conventions

- **Style.** Python 3.12, preferring the standard library; TypeScript for the interface. File headers or docstrings state what the code does, its inputs and outputs, and exit codes. Errors must say what is missing and must not hide a failure behind a fake result. Documentation is written in English, with a Simplified Chinese counterpart for the main documents; code, commands and identifiers stay as they are.
- **Commits.** One commit does one thing. Write the message in English: a title that says in one sentence what changed, and a body that gives the reason and how it was verified.
- **Pull requests.** Branch from the default branch and keep the change small and focused. A bug fix comes with a test that reproduces the bug, and a new feature with tests. Run the affected tests locally, and say in the description what changed, how you verified it and what you did not verify.

## 5 DCO

This project uses the [Developer Certificate of Origin](https://developercertificate.org/): by committing you declare that you have the right to contribute the code under the project license. Add one line to every commit:

```
Signed-off-by: Your Name <your-email>
```

`git commit -s` adds it automatically. Commits without a sign-off are not accepted. The project does not currently require a CLA.

## 6 How pull requests are handled

The public repository is exported one way from the maintainers' private development repository, so a pull request is not merged directly. Instead:

1. A maintainer reviews your pull request.
2. After approval, the maintainer extracts the patch with `git format-patch` and applies it to the private repository with `git am`, using a path mapping (`core/` corresponds to the root of the backend subproject and `ide/` to the interface project in the private repositories). Your authorship and `Signed-off-by` line are preserved, and the change goes through the private repository's normal review.
3. With the next export, your change appears in the public repository in a new version, and the maintainer then closes the original pull request with a note.

Your pull request may therefore not show as "merged", but your authorship is kept. The export applies a small amount of text cleanup, so a few lines may differ from what you submitted.

## 7 Code of conduct

By participating you agree to follow [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
