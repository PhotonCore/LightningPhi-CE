# Single-stage amplifier example

A common-source NMOS amplifier with a resistor load, resistor-divider bias and a load capacitor. The example generates the SPICE netlist from parameters,
runs ngspice in batch mode, extracts DC gain, -3 dB bandwidth, unity-gain frequency and static power, and checks them against the targets you give.
It uses only ngspice's built-in level-1 MOSFET model: no PDK, no network, no Python package beyond the standard library.

## Run

Requirements: Python 3.9+ and [ngspice](https://ngspice.sourceforge.io/) (`ngspice` on `PATH`). Debian / Ubuntu: `apt-get install ngspice`.

```bash
python3 examples/amplifier/run.py --out /tmp/amp-run --target-gain-db 14 --target-bw-mhz 10
python3 examples/amplifier/run.py --out /tmp/amp-run --w-um 20 --rload-kohm 5 --cload-pf 2 --target-gain-db 14 --target-bw-mhz 20
python3 examples/amplifier/test_amplifier.py          # the example's own tests
```

The first command prints the metrics and `verdict: pass`. Targets are optional; without them the verdict is `not_evaluated`.
A `fail` verdict is still exit code 0 (the simulation ran); the verdict is in `report.json`.

| Parameter (flag) | Meaning | Range | Default |
|---|---|---|---|
| `--supply-v` | supply voltage | 1 ... 5 V | 1.8 |
| `--vbias-v` | gate DC bias set by the R1 / R2 divider (not above the supply) | 0.2 ... 5 V | 0.8 |
| `--w-um` / `--l-um` | NMOS width / length | 0.5 ... 1000 / 0.1 ... 20 um | 10 / 1 |
| `--rload-kohm` | load resistor | 0.1 ... 1000 kohm | 10 |
| `--cload-pf` | load capacitor | 0.01 ... 1000 pF | 1 |
| `--target-gain-db` | required DC gain (pass when measured >= target) | -40 ... 80 dB | none |
| `--target-bw-mhz` | required -3 dB bandwidth (pass when measured >= target) | 0.001 ... 100000 MHz | none |

Exit codes: 0 the simulation ran; 1 the simulation or its parsing failed; 2 ngspice is not installed (nothing is simulated, no result file is written); 64 invalid parameters.

## Outputs (in `--out`)

| File | Content |
|---|---|
| `amp.cir` | the netlist, every value comes from the parameters |
| `sim.log` | raw ngspice output (operating point) |
| `ac.dat` | AC sweep: frequency and `|v(out)|` (10 Hz ... 1 THz, 50 points per decade) |
| `report.json` | parameters, operating point and region, metrics, hand calculation, targets, `checks` with margins, `verdict` (`pass` / `fail` / `not_evaluated`), `warnings` |

Margins are measured minus target (positive = room left). If the transistor is not in saturation (bias too high or too low), `report.json` says so in `operating_point.region` and `warnings`.

The flow registry stage `amplifier` runs the same program with `--run <run directory>`: the files go to `<run>/amplifier/` together with `stage.json`.

## Circuit and hand calculation

```
VDD --+----------+
      R1        Rload
      |          |
Vin--Cin--g      +-- out --+-- CL        R1 + R2 = 1 Mohm, Vg = VDD * R2 / (R1 + R2) = vbias_v
      |    Mn d--+         |             Cin = 10 uF (high-pass corner below 0.5 Hz)
      R2   s=GND          GND
      |
     GND
```

Model: `level=1 vto=0.5 kp=200u lambda=0.05 gamma=0`, no capacitance parameters (the only capacitors are Cin and CL). With `Vov = vbias - 0.5`, `K = KP/2 * W/L * Vov^2`:

- `Id = K (1 + lambda VDD) / (1 + lambda K Rload)`, `Vds = VDD - Id Rload` (valid in saturation, `Vds >= Vov`)
- `gm = 2 Id / Vov`, `ro = 1 / (lambda K)`, `Rout = Rload || ro`
- DC gain `A0 = gm Rout`; `f(-3 dB) = 1 / (2 pi Rout CL)`; unity-gain frequency `fu = f(-3 dB) sqrt(A0^2 - 1)`
- static power `P = VDD (Id + VDD / (R1 + R2))`

The default design gives 15.55 dB, 16.6 MHz and 172 uW; ngspice and the formulas agree to 0.001 dB in gain and 0.3 % in bandwidth.
The tests use tolerances of 0.05 dB (gain), 1 % (bandwidth, unity-gain frequency) and 0.5 % (current, power): the formulas describe the same model, so the difference is only numerical
(ngspice reltol 1e-3; linear interpolation in dB over log frequency at 50 points per decade).

## Files

| File | Content |
|---|---|
| `amp_lib.py` | parameter checks, netlist, ngspice run, parsing, hand calculation, judgement |
| `run.py` | command line (`--out`, and `--run` for the registry stage) |
| `test_amplifier.py` | tests; they fail (not skip) when ngspice is missing |
