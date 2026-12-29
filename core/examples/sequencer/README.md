# Staggered sequencer example

The enables of N channels are asserted one after another (D ticks apart) so that they do not all switch at the same moment. There is also one shared bleed control: on power-up it is connected first and released after the first enable; on shutdown it is connected first, and the channels are then turned off one by one in last-in-first-out order. The design supports abort, channel masking, reset synchronization, and a fallback-clock shutdown after the main clock is lost.
It includes synthesizable Verilog RTL, a cycle-accurate Python model, a cycle-by-cycle comparison with injected-defect checks, and a six-stage command-line flow. **The channel count is a parameter** (1 to 16, default 4).

## Running

Requirements: Python 3.9+ (standard library only) and [Icarus Verilog](https://github.com/steveicarus/iverilog) (`iverilog`, `vvp`). On Debian / Ubuntu: `apt-get install iverilog`.

```bash
python3 examples/sequencer/run.py --channels 4 --out /tmp/seq-run          # six stages: dse, config, sim, rtl, export, report
python3 examples/sequencer/run.py --channels 8 --out /tmp/seq-run8 --stages config,sim
python3 examples/sequencer/test_sequencer.py                                # the example's own tests
python3 examples/sequencer/seq_check.py                                     # full cycle-by-cycle comparison and injected-defect checks (about 30 s)
```

When all stages pass and the constraints are met, `constraints_met` in `<out>/report/report.json` is `true` and the command exits with code 0. One `--out` directory belongs to one channel count.

| Stage | What it does | Artifacts |
|---|---|---|
| dse | Among stagger intervals D in {1, 2, 4}, picks the one that meets the constraints, has margin, and has the shortest power-up | `dse/selected.json` |
| config | Fixes N / D / DIV and gives the power-up and shutdown timing | `config/config.json` |
| sim | Cycle-model simulation: power-up then shutdown, abort during power-up; checks the protocol invariants | `sim/sim.json` |
| rtl | Runs the RTL under iverilog and compares it with the cycle model beat by beat (directed + random) | `rtl/rtl.json`, `rtl/stagger_seq.vcd` |
| export | Single-file top level `stagger_seq_cfg` with the parameters fixed | `export/core.sv` |
| synth (optional) | yosys gate-level synthesis: cell count, count by type, logic depth | `synth/synth.json` |
| report | Aggregates the verdict `constraints_met` | `report/report.json` |

### Optional: local synthesis (synth)

`--synth` (or `--stages ...,export,synth,report`) uses yosys after export to synthesize `export/core.sv` into a generic gate-level netlist (`synth -flatten` + `abc -g AND,NAND,OR,NOR,XOR,XNOR,MUX`, plus inverters and flip-flops). It does not go through Slurm, does not use OpenROAD / ORFS, and has no process library. The default six stages do not include it, so everything runs without yosys installed.

- Area: total cell count, flip-flop count, combinational cell count, and the count by type, written to `synth/synth.json` and to the `synth` section of `report/report.json`.
- Timing: only the number of cell levels on the longest path without flip-flops (yosys `ltp`), not nanoseconds; without a process library no absolute timing is given.
- Synthesis produces only area and logic depth, and does not take part in `constraints_met`.
- yosys lookup order: the environment variable `YOSYS`, `yosys` on `PATH`, then `yowasp-yosys`. If none is found the synth stage fails (non-zero exit code, with the reason in `synth/stage.json`) and writes no numbers. Install with `apt-get install yosys` or `pip install yowasp-yosys`.
- Artifacts: `synth/netlist.v`, `synth/stat.json`, `synth/stat.txt`, `synth/ltp.txt`, `synth/yosys.log`.

```bash
python3 examples/sequencer/run.py --channels 4 --out /tmp/seq-run --synth
python3 examples/sequencer/test_synth.py        # synth stage test; exit code 2 when yosys is absent
```

Placement and power are outside this example.

## Files

| File | Contents |
|---|---|
| `stagger_seq.v` `stagger_core.v` `stagger_sync2.v` `stagger_hi.v` `stagger_bk.v` | RTL (top level, sequencer, synchronizer, fallback-clock side) |
| `tb_core.v` `tb_top.v` `tb_bk.v` `tb_loss.v` | Testbenches (read stimulus from a file, write the output of every beat) |
| `seq_model.py` | Cycle model and timing constraints R1 to R4 |
| `seq_check.py` | Cycle-by-cycle comparison, protocol invariants, clock-loss scenarios, injected defects |
| `seqflow.py` `run.py` | The six stages and the command line |
| `test_sequencer.py` | Tests |
| `test_synth.py` | Synth stage test (needs yosys; exit code 2 when absent) |
