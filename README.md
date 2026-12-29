[![English](https://img.shields.io/badge/lang-English-blue)](README.md) [![简体中文](https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-lightgrey)](README.zh-CN.md)

# LightningPhi™ CE (Community Edition)

LightningPhi™ CE is the open-source core of LightningPhi™ Pro, an AI-native electronic-photonic chip design toolchain. It splits a design flow into stages that run on their own and can be inspected. Each stage runs from the command line and writes its status and artifacts to disk. CE is for engineers, students and researchers who want to reproduce, study or extend electronic-photonic design flows.

![LightningPhi™ design flow](docs/img/fig1-workflow.png)

*Figure 1. LightningPhi™ design flow*

&#160;

For more product information and contact details, visit the company website: <https://photoncore.cn>.

## 1 Feature Highlights

LightningPhi™ rests on three ideas: AI-native design, an end-to-end flow, and coverage of every domain an electronic-photonic chip involves.

### 1.1 AI-native

**Agent-driven.** LightningAgent™ turns a design intent into tool calls on the flow stages. When a value is missing it asks the user instead of inventing one, and it reports only what the tools returned.

**Knowledge-base flywheel.** The agent can search design knowledge such as PDK registries, device libraries and project documents. The artifacts and verified results of each run are kept securely in the file system and add to the knowledge that guides the next design.

**Workflow orchestration.** A stage-chain engine registers, schedules and records the stages. Stages exchange plain files, so each step can be inspected and rerun. The stages are also exposed as MCP tools, so any agent or MCP client can orchestrate them.

### 1.2 End to end: from design intent to GDS

One flow takes a design from the requirement through device and structure design, layout and verification to the GDS layout. The output of each stage is the input of the next, and every hand-off is a file on disk.

### 1.3 Full domain

An electronic-photonic chip combines four kinds of design work, and LightningPhi™ handles them in one environment:

- **Photonic design**: waveguides, rings, couplers, modulators and filters, from parametric structure design and layout to design-rule checks and circuit-level simulation of the optical response.
- **Digital circuits**: control and compute logic, from constraints to RTL, checked against a reference model and synthesized to a gate-level netlist.
- **Analog circuits**: the drivers, receivers and bias circuits between the digital logic and the photonic devices, designed and simulated at circuit level on open or customer PDKs. In CE this domain is a minimal example, a single-stage amplifier simulated with ngspice's built-in model; the driver and receiver stages of an electro-optic design are in Pro.
- **ML compiler**: the compiler lowers neural-network models onto accelerator architectures (CNN, TPU, OPU) through graph lowering, operator mapping and scheduling, and quantization. Design-space exploration searches the accelerator configurations, using cost and function estimates at several abstraction levels. The flow exports the accelerator RTL, and a runtime executes the compiled network.

These domains usually live in separate tools and teams, yet their decisions interact. The drive swing of an analog stage sets the extinction ratio of a photonic modulator, and the timing of the digital logic sets how the analog stages are powered up. LightningPhi™ uses one stage model and one verification convention across the domains, so one agent and one design record on disk can reason about decisions that cross domain boundaries.

## 2 LightningPhi™ CE vs LightningPhi™ Pro

The tables in this section compare what CE and the Pro edition provide: the features by module, followed by the example designs.

✓ means provided, `-` means not provided, and Coming soon means planned but not yet complete. Where the Pro edition goes deeper than CE, the capabilities are listed as separate rows marked Basic and Advanced.

### 2.1 Features Comparison

The table lists the features of CE and the Pro edition, grouped by module.

| Feature                                                                                                                                                      | CE                              | Pro         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------- | ----------- |
| **General**                                                                                                                                                  |                                 |             |
| Graphical interface, local single user                                                                                                                       | ✓                               | ✓           |
| Execution backend: local container                                                                                                                           | ✓                               | ✓           |
| Execution backend: Remote cluster                                                                                                                            | ✓ (optional, own cluster)       | ✓           |
| Multi-user and sandbox                                                                                                                                       | -                               | ✓           |
| Support and customization                                                                                                                                    | -                               | ✓           |
| License                                                                                                                                                      | Open source (multiple licenses) | Commercial  |
| **Model Workshop**                                                                                                                                           |                                 |             |
| Model design                                                                                                                                                 | -                               | ✓           |
| Model configuration (workload description)                                                                                                                   | -                               | ✓           |
| Dataset workshop                                                                                                                                             | -                               | ✓           |
| Training and fine-tuning                                                                                                                                     | -                               | ✓           |
| Inference (GPU / FPGA)                                                                                                                                       | -                               | ✓           |
| **AI Agent (LightningAgent™)**                                                                                                                               |                                 |             |
| Basic: command-line chat with your own model key                                                                                                             | ✓                               | ✓           |
| Basic: tool calls on the flow stages (function calling)                                                                                                      | ✓                               | ✓           |
| Advanced: tuned prompts, requirement clarification and feasibility checks                                                                                    | -                               | ✓           |
| Advanced: knowledge-base search over documents and MCP sources                                                                                               | -                               | ✓           |
| Chat panel in the graphical interface                                                                                                                        | ✓                               | ✓           |
| **Design Space Exploration (LightningDSE™)**                                                                                                                 |                                 |             |
| Multi-layer simulation (cost, function, handshake, cycle-accurate)                                                                                           | -                               | ✓           |
| Accelerator models: CNN, TPU                                                                                                                                 | -                               | ✓           |
| Accelerator models: OPU                                                                                                                                      | -                               | Coming soon |
| RTL export                                                                                                                                                   | -                               | ✓           |
| DSE and optimization at lightspeed                                                                                                                           | -                               | ✓           |
| **Photonic Design System (LightningPDS™)**                                                                                                                   |                                 |             |
| Basic: parametric layout from open gdsfactory templates                                                                                                      | ✓                               | ✓           |
| Advanced: adjoint inverse design (2D FDFD)                                                                                                                   | -                               | ✓           |
| Advanced: FNO surrogate (LightningFNO)                                                                                                                       | -                               | Coming soon |
| PDS views in the graphical interface                                                                                                                         | ✓                               | ✓           |
| **Schematic**                                                                                                                                                |                                 |             |
| Schematic from RTL: hierarchical block diagram of Verilog / SystemVerilog                                                                                    | ✓                               | ✓           |
| Schematic from SPICE netlist: circuit symbols, differential-pair and current-mirror recognition                                                              | ✓                               | ✓           |
| Viewer for existing xschem schematics                                                                                                                        | ✓                               | ✓           |
| **Simulation**                                                                                                                                               |                                 |             |
| Digital: RTL simulation against a cycle-accurate model                                                                                                       | ✓                               | ✓           |
| Photonic: netlist extraction and spectral simulation                                                                                                         | ✓                               | ✓           |
| Analog: SPICE simulation with ngspice                                                                                                                        | ✓                               | ✓           |
| Waveform viewer                                                                                                                                              | ✓                               | ✓           |
| **PDK**                                                                                                                                                      |                                 |             |
| Open electronic PDKs: sky130A, gf180mcuD, ihp-sg13g2, ICsprout55 (research and simulation use, per its upstream statement), fetched from upstream by the user                                                                      | ✓                               | ✓           |
| Open photonic PDKs: SiEPIC EBeam, gdsfactory generic                                                                                                         | ✓                               | ✓           |
| Commercial and customer PDK integration                                                                                                                      | -                               | ✓           |
| **EIC Implementation**                                                                                                                                       |                                 |             |
| Basic: gate-level synthesis with generic gates                                                                                                               | ✓                               | ✓           |
| Basic: RTL to GDS with open PDKs (OpenROAD-flow-scripts; needs Docker, Podman or a P&R service), with floorplan preview and timing results                    | ✓                               | ✓           |
| Advanced: technology-mapped synthesis, placement and power analysis                                                                                          | -                               | ✓           |
| **Layout**                                                                                                                                                   |                                 |             |
| Layout generation (single-ring example)                                                                                                                      | ✓                               | ✓           |
| Layout viewer in the graphical interface                                                                                                                     | ✓                               | ✓           |
| **Layout verification**                                                                                                                                      |                                 |             |
| DRC: KLayout check against the PDK rule deck, per-rule violation counts, markers in the layout viewer (SiEPIC EBeam uses a rule subset, not foundry signoff) | ✓                               | ✓           |
| LVS: KLayout comparison of layout and netlist (SPICE, CDL or xschem), mismatched nets, devices, pins and subcircuit instances marked in the layout viewer    | ✓                               | ✓           |
| Photonic verification and extraction: missing connections, waveguide mismatches, bend points, device recognition, optical netlist                            | ✓                               | ✓           |
| **Electro-optic co-verification**                                                                                                                            |                                 |             |
| Check plan by packaging (monolithic, 2.5D, 3D) with input readiness                                                                                          | -                               | ✓           |
| Driver and heater-driver simulation: AC and transient eye                                                                                                    | -                               | ✓           |
| Receiver TIA + VGA simulation: AC, noise, eye                                                                                                                | -                               | ✓           |
| Electro-optic co-simulation of the optical link                                                                                                              | -                               | ✓           |
| Checks: end-to-end functional co-simulation, E/O interface compliance, power budget                                                                          | -                               | Coming soon |
| Checks: link signal integrity, timing and latency                                                                                                            | -                               | Coming soon |
| Checks: cross-die connectivity, thermal-optical coupling                                                                                                     | -                               | Coming soon |

### 2.2 Design examples

The table lists the example designs that ship with CE and the larger designs available in the Pro edition.

| Example                                                                          | CE | Pro         |
| -------------------------------------------------------------------------------- | -- | ----------- |
| **Minimal examples**                                                             |    |             |
| Minimal digital flow example: stagger sequencer                                  | ✓  | ✓           |
| Minimal optical flow example: single microring resonator                         | ✓  | ✓           |
| Minimal analog flow example: amplifier                                           | ✓  | ✓           |
| **Full designs**                                                                 |    |             |
| Optical interconnect, full link: multi-channel, multi-wavelength                 | -  | ✓           |
| Compute core: CNN and TPU accelerators, ResNet-8                                 | -  | ✓           |
| Compute core: OPU + CNN accelerator (ResNet-8); ResNet-18                        | -  | Coming soon |
| Neural-network full flow: MLP / CNN training and inference (offline)             | -  | ✓           |
| Neural-network full flow: MLP / CNN training and inference (online fine-tuning)  | -  | Coming soon |

## 3 Quick start

This section installs the dependencies, starts the graphical interface and runs the three examples from a fresh checkout. The command-line steps were verified on Ubuntu 24.04 (x86_64) with Python 3.12; other systems are not verified. The [user manual](manual/user-manual.md) describes every view and walks through the three examples.

```bash
git clone <REPO_URL>
cd LightningPhi-CE
```

`<REPO_URL>` is a placeholder; replace it with the clone address given on the release page you downloaded this repository from.

### 3.1 Install dependencies

This step installs the system libraries and the Python dependencies, which the graphical interface and the command line both use. The script uses apt, so it needs a Debian or Ubuntu system. Install Python virtual-environment support beforehand; the script then installs the system libraries (`iverilog`, `klayout`, `ngspice` and others) and the Python dependencies from a hash-checked lock file:

```bash
sudo apt-get update && sudo apt-get install -y python3 python3-venv   # as root, drop sudo
bash ci/install-core-deps.sh .venv
```

The dependency list is `ci/requirements/core.in` and the lock file is `ci/requirements/core.lock`. ngspice (BSD-3-Clause) comes from apt and is run as a separate process; it is not distributed with this repository either. KLayout (GPL-3.0-or-later) is not distributed with this repository: the system package comes from apt, the Python binding is installed from PyPI into the virtual environment, and layout and DRC run in a separate process or through the binding.

SiEPIC's ANT, Dream and similar libraries are not distributed with this repository either. Install them with `pip install` under their own licenses; the photonic stages that need them are unavailable until you do.

All later commands use `.venv/bin/python`.

### 3.2 Graphical interface: build and run

The graphical interface is a browser application built on Eclipse Theia. It needs Node.js 22 or later with npm 10 or later, plus the tools that build the native modules and unpack the downloads: gcc, make, python3, unzip and curl. The Ubuntu 24.04 package for Node.js is version 18, which is too old; use the Linux tarball from https://nodejs.org instead: download the `node-v22.*-linux-x64.tar.xz` file from the `latest-v22.x` directory and unpack it with `tar -xJf <file> -C /usr/local --strip-components=1`. `npm ci` needs network access to registry.npmjs.org and github.com. It also downloads a copy of Chrome, which takes a few minutes and several hundred megabytes of traffic. On Debian and Ubuntu the other tools come from `sudo apt-get install -y build-essential unzip curl`. From the repository root:

```bash
cd ide
npm ci                  # install the packages
npm run plugins         # download the Surfer waveform viewer; set up the layout viewer and gdsfactory under ide/vendor
npm run build           # compile the extension and bundle the front end
EPDA_SIEPIC_PYTHON=$PWD/../.venv/bin/python LF_WORKSPACE=$PWD/../core npm start
```

Open http://127.0.0.1:3000 in a browser. `LF_WORKSPACE` is the workspace the interface opens; it must be the `core` directory, because the stages run from its root. `EPDA_SIEPIC_PYTHON` points the stages at the virtual environment from 3.1. Set `PORT` to change the port.

The interface listens on the loopback address only and has no login. To reach it from another machine, forward the port with `ssh -L 3000:127.0.0.1:3000 <host>`. Stages run directly on your machine with your permissions, and so do the commands the agent issues, so run it in a container or virtual machine and not on a host that holds important data. To use the agent, enter your OpenAI-compatible endpoint, key and model in the settings.

The three examples are generated from the Examples cards on the Home page, with no command line involved. Each card has a Generate button that runs the generating stage and opens the result in the matching view:

- **Digital, stagger sequencer**: Generate runs `sequencer` and opens the RTL block diagram in the Schematic view. The card shows whether the timing constraints are met.
- **Optical, microring resonator**: Generate runs `example_ring` and opens `ring.gds` in the Layout view. Verify and simulate then runs `siepic_drc`, `siepic_verify`, `siepic_netlist` and `siepic_sim` in order, feeding each stage the output of the previous one, and opens the spectrum in the Simulation view.
- **Analog, amplifier**: Generate runs `amplifier` and opens the SPICE schematic in the Schematic view. The card shows the measured gain and bandwidth against the targets.

The generated files are written to `out/runs/<run>/` in the workspace. Any other stage can be run from the Simulation view.

To turn the sequencer into a layout, press **Run** next to `pnr` on the run page. This stage needs Docker or Podman on an x86_64 machine; the OpenROAD-flow-scripts image is downloaded when it is not yet present (about 1.6 GB). The [user manual](manual/user-manual.md) describes it in sections 3.5.4, 3.6.3 and 4.5.

### 3.3 Example 1 on the command line: minimal digital flow, stagger sequencer

Example 1 is a small digital design that goes from timing constraints to RTL. It sets the enables of N channels one after another, staggered in time. The channel count is a parameter (1 to 16, default 4). Run it from the repository root:

```bash
.venv/bin/python core/examples/sequencer/run.py --channels 4 --out /tmp/seq-run
.venv/bin/python core/examples/sequencer/test_sequencer.py
```

`run.py` runs the six stages in order. On success it exits with code 0, prints the constraint verdict (in Chinese, as "约束判定：True"), and sets `constraints_met` to `true` in `/tmp/seq-run/report/report.json`. `test_sequencer.py` runs the tests that ship with the example. The stages and files are described in `core/examples/sequencer/README.md`.

### 3.4 Example 2 on the command line: minimal optical flow, single microring resonator

Example 2 is a small photonic design that goes from device parameters to a simulated spectrum.

```bash
.venv/bin/python core/test/common/ce_ring_smoke.py
```

The script generates the layout, then runs DRC, connectivity verification, netlist extraction and spectral simulation. Each step prints a `PASS` line, and the script finishes with an all-passed message and exit code 0. If a dependency is missing it exits with code 2 and names the missing item instead of skipping the step.

### 3.5 Example 3 on the command line: minimal analog flow, amplifier

Example 3 is a small analog design that goes from circuit parameters to measured gain and bandwidth. A single-stage common-source amplifier (an NMOS with a resistor load, resistor-divider bias and a load capacitor) is simulated with ngspice's built-in model, so no PDK is needed. The example measures DC gain, -3 dB bandwidth, unity-gain frequency and static power, and checks them against the targets you give:

```bash
.venv/bin/python core/examples/amplifier/run.py --out /tmp/amp-run --target-gain-db 14 --target-bw-mhz 10
.venv/bin/python core/examples/amplifier/test_amplifier.py
```

`run.py` writes the netlist `amp.cir`, the raw ngspice output `sim.log` and `report.json` to `/tmp/amp-run`. It prints the metrics and `verdict: pass`, and exits with code 0. If the design cannot meet a target, for example `--target-bw-mhz 20`, the verdict is `fail` with the margin of each check; the exit code is still 0 because the simulation ran. Width, length, load resistor and load capacitor are parameters (see `core/examples/amplifier/README.md`). If ngspice is missing, `run.py` exits with code 2, names it, and writes no result. `test_amplifier.py` runs the tests that ship with the example.

## 4 Contributing and license

This section points to the contribution guide and the license. To read the code and to contribute, see [CONTRIBUTING.md](CONTRIBUTING.md); the code of conduct is in [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). See `LICENSE` for the license and `NOTICE` for third-party components.

LightningPhi™ and LightningAgent™ are project names; the ™ sign only marks the name.