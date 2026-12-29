[![English](https://img.shields.io/badge/lang-English-blue)](user-manual.md) [![简体中文](https://img.shields.io/badge/lang-%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-lightgrey)](user-manual.zh-CN.md)

# LightningPhi™ CE User Manual

This manual walks through LightningPhi™ CE (Community Edition) from start-up to a checked layout, in the graphical interface and on the command line. It assumes the dependencies are installed as described in section 3 of [README.md](../README.md).

## 1 Overview

LightningPhi™ CE is a design environment for electronic-photonic chips. It splits a design flow into stages, runs them one by one and writes the status and the files of every stage to a run directory on disk. The same stages can be started from three places: the graphical interface, the command line and any client of the Model Context Protocol (MCP). The graphical interface runs in a web browser on the machine where you start it. The flow is shown in Figure 1-1.

![Design flow shown on the Home page](../docs/img/manual/flow.png)

*Figure 1-1. The design flow as drawn on the Home page: LightningAgent™ at the start, then a photonic branch (LightningPDS™, PIC downstream) and an electronic branch (EIC simulation, EIC implementation)*

PIC stands for photonic integrated circuit and EIC for electronic integrated circuit. The blocks of the diagram open the views of the interface, and chapter 2 describes them. Chapter 3 builds three small designs, a stagger sequencer (digital), a microring resonator (photonic) and a single-stage amplifier (analog), and uses them to visit every view. Chapter 4 repeats the examples on the command line and connects an MCP client. Chapter 5 lists common problems, and appendix A describes the files the stages write.

The interface listens on the loopback address only and has no login. Stages and the commands issued by the agent run on your machine with your permissions, and the header bar says so with a **Local mode · NOT isolated** badge. Run the interface in a container or virtual machine, and not on a host that holds important data.

### 1.1 Available PDKs

A process design kit (PDK) provides the device library, design rules and simulation models of one process. CE works with the six PDKs in Table 1-1.

*Table 1-1. PDKs that CE can use*

| Group | PDK | Process | What CE uses it for | How to get it |
| --- | --- | --- | --- | --- |
| Photonic | SiEPIC EBeam | 220 nm silicon on insulator (SOI), electron-beam lithography | The single-ring example: layout, rule check, connectivity verification, netlist extraction, spectral simulation | Installed with the Python packages by `ci/install-core-deps.sh` |
| Photonic | gdsfactory generic | Generic 220 nm SOI, theory models, no foundry behind it | Parametric templates in LightningPDS™ and the component library in the Layout view | Installed with the Python packages and by `npm run plugins` |
| Electronic | sky130A | 130 nm CMOS | Physical implementation (`pnr`), layer colors and the rule check of the Layout view | `pdk_open.py fetch sky130A` |
| Electronic | gf180mcuD | 180 nm CMOS | Physical implementation (`pnr`), layer colors and the rule check of the Layout view | `pdk_open.py fetch gf180mcuD` |
| Electronic | ihp-sg13g2 | 130 nm SiGe BiCMOS | Physical implementation (`pnr`), layer colors, rule check and layout versus schematic check of the Layout view | `pdk_open.py fetch ihp-sg13g2` |
| Electronic | ICS55 (ICsprout55) | 55 nm CMOS | Physical implementation (`pnr`) only; no rule deck | `pdk_open.py fetch ics55` |

**SiEPIC EBeam.** The rule check of this PDK covers a subset of the design rules. Its result is not a foundry sign-off.

**gdsfactory generic.** The PDK has no rule deck, so layouts made with it show no check buttons.

**sky130A, gf180mcuD, ihp-sg13g2.** CE does not ship the data of these open PDKs. `pdk_open.py` downloads the pinned upstream release into a directory of your choice and verifies it against a recorded digest (section 4.4). Each PDK takes about 1 GB. Start the interface with the environment variable `PDK_ROOT` set to that directory, and the PDKs appear in the Layout view and in the Chips and PDK dialog.

**ICS55.** The upstream states that the PDK is for education, research and test tapeouts only; read its notice before you use it. `pnr` with ICS55 needs the fetched data under `PDK_ROOT` and a local container runtime. It has no extraction rules, so wire delays are estimated from the routing, and no sign-off rule deck.

**Choosing a PDK.** The workspace file `chips.json` assigns a PDK to the files of each chip. The **Choose PDKs…** button of the LightningAgent™ view opens the Chips and PDK dialog, which lists only the PDKs that are installed. A `chips.json` written by hand works as well, and section 3.6 shows one. The amplifier example uses the built-in transistor model of ngspice and needs no PDK.

## 2 Getting to know the interface

This chapter names the parts of the window, the workspace folder and the version control that the interface provides.

### 2.1 The window

The window has five regions, shown in Figure 2-1. The example is the LightningPDS™ view.

![The five regions of the window](../docs/img/manual/interface.png)

*Figure 2-1. The five regions of the window, numbered as in the list below (LightningPDS™ view)*

1. **Header bar.** From left to right: the menu button, the product name and release, the workspace name, the **Local mode · NOT isolated** badge, and on the right the language button (globe, **EN** or **中**), the theme button (light or dark), the user manual button (**?**) and the **AI Chat** button. Hover over the badge to read the full warning. The AI Chat button is hidden in the Home and LightningAgent™ views, which have their own chat.
2. **Navigation bar.** One icon per view, from top to bottom: Home, LightningAgent™, LightningPDS™, Schematic, Simulation, Layout, Explorer and Source Control. Click the icon of the current view again to collapse the side panel. The gear icon at the bottom opens a menu with **Command Palette…**, **Settings**, **AI Configuration**, **Extensions**, **Keyboard Shortcuts**, **Tasks** and **Themes**.
3. **Side panel.** The lists and parameters of the current view, in collapsible sections. Drag the border between the side panel and the main area to resize it.
4. **Main area.** Tabs with charts, tables, layouts, schematics and files. A view shows only its own tabs; the other tabs are hidden, not closed.
5. **Status bar.** Branch, problems and notifications.

The menu button opens the main menu with **File**, **Edit**, **Selection**, **View**, **Go**, **Terminal** and **Help**. **Help → Open User Manual** and the **?** button open the manual of the interface in a new browser tab. The language button switches between English and Simplified Chinese. This manual describes the English interface and gives button and section names in bold exactly as the English interface shows them.

When a workspace is opened for the initial time, the interface asks whether you trust the authors of the files in the folder. Choose **Yes, I trust the authors**. With **No, I don't trust the authors** the workspace opens in Restricted Mode, which switches off features such as tasks and the AI features.

Table 2-1 lists the views and the sections of this manual that use them.

*Table 2-1. Views*

| View | What it is for | Section |
| --- | --- | --- |
| Home | Start a design, generate the three examples, reopen a recent workspace, see the flow | 3.1 |
| LightningAgent™ | Chat with a language model that runs stages, and keep the requirements of a design | 3.2 |
| Schematic | Read-only block diagrams of RTL, schematics of SPICE netlists, Xschem schematics | 3.3 |
| LightningPDS™ | Parametric layouts of photonic devices from gdsfactory templates | 3.4 |
| Simulation | Run pages with the stages of a run, SPICE testbenches, waveforms | 3.5 |
| Layout | View layouts, run the rule check and the layout versus schematic check, generate library components | 3.6 |
| Explorer | Browse and edit the files of the workspace | 2.2 |
| Source Control | Git history of the workspace | 2.3 |

### 2.2 Workspace and Explorer

The workspace is the folder that the interface opens, and it holds the design files and all run output. Click **Explorer** in the navigation bar to see it as a tree, as in Figure 2-2.

![Explorer with the files of a run](../docs/img/manual/explorer.png)

*Figure 2-2. Explorer: the run directory of the microring example is expanded and `netlist.spi` is open in the main area*

A click on a text file opens it in the main area. A `.gds` file opens in the Layout view, a `.vcd`, `.fst` or `.ghw` file opens in Surfer in the Simulation view, and an Xschem `.sch` file opens in the Schematic view. For `.sv`, `.v` and `.f` files, right-click and choose **Open Schematic** to draw the module hierarchy, while a double click opens the text. Press Ctrl+Shift+F to search the whole workspace.

The workspace has to be the `core` folder of the repository, or a copy of it, because the stages run from its root. The start command in README section 3.2 opens `core` itself. To keep the repository clean, copy `core` to another folder and pass that folder as `LF_WORKSPACE`. Table 2-2 lists what the workspace holds.

*Table 2-2. Folders and files of the workspace*

| Path | Content | Written by |
| --- | --- | --- |
| `examples/`, `pic/`, `scripts/`, `test/`, `docs/` | Examples, stage drivers, tests and notes that come with `core` | You, only if you change the stages |
| `chips.json` | Chips and the PDK of each, see section 1.1 | You, or the **Choose PDKs…** dialog |
| `requirements/` | One `<session>.req.json` and one readable `<session>.md` per LightningAgent™ session | The LightningAgent™ view |
| `pic/devices/<device>/` | `task.json` with the template and parameters of a LightningPDS™ device and `result/` with its layout | The LightningPDS™ view |
| `out/runs/<run>/` | One directory per run, see appendix A | The stages |
| `out/layout/gdsfactory/` | Layouts generated from the component library of the Layout view | The Layout view |
| `out/xschem/` | Rendered Xschem schematics and exported netlists | The Schematic view |
| `.ide/` | Workspace settings and the file index of the interface | The interface |

**Run IDs.** A run created in the interface is named `<UTC time YYYYmmdd-HHMMSS>-<name>`, for example `20261226-101320-example-ring`. The name is made of lowercase letters, digits and hyphens. Runs created by the agent or on the command line use the name they were given.

**Run directories are written by the stages.** Do not edit them by hand. A run directory can be deleted to free space. Files of a stage are listed in its `stage.json`.

### 2.3 Source control

The Source Control view keeps a Git history of the workspace. Click **Source Control** in the navigation bar. When the folder has no repository yet, click **Initialize Repository** in the **Changes** section; afterwards the section lists the changed files.

- **Stage.** Click the **+** next to a file to put it into the next commit.
- **Compare.** Click a changed file to see the old and new content side by side.
- **Commit.** Type a message into the message box and click **Commit** or press Ctrl+Enter. When nothing is staged, the interface asks whether to stage all changes before it commits.
- **History.** Expand the **Graph** section to see the commits, as in Figure 2-3.

![Source control history](../docs/img/manual/scm-history.png)

*Figure 2-3. Source Control: the commit history in the **Graph** section*

Nothing is excluded by default, so the run output under `out/` is listed as changed files like any other file. Add a line such as `out/` to a `.gitignore` in the workspace to keep it out of the history.

Commits are signed **LightningPhi User** unless you set your own name and email. Click the gear icon, choose **Settings**, search for `lightningflow.git` and fill in **Name** and **Email**, as in Figure 2-4. **Save** writes the identity into the local Git configuration of the workspace repository; when the repository does not exist yet, it is written when you initialize it. **Restore default** goes back to the default identity.

![Git identity setting](../docs/img/manual/settings-git.png)

*Figure 2-4. The Git identity setting*

## 3 A complete example

This chapter builds the three designs of CE in the order of the flow and uses them to visit every view. The designs are small on purpose: a stagger sequencer in Verilog (digital), a single add-drop microring resonator (photonic) and a common-source amplifier (analog).

The chapter assumes the interface is running as described in README section 3.2 and that a browser shows the Home page. A *stage* is one registered step of the flow, such as `sequencer` or `siepic_drc`; the stages are listed in Table A-2.

### 3.1 Home and the Examples cards

Home is the view that opens at start-up. It is the quickest way to get one design of each kind. Figure 3-1 shows the page.

![Home page](../docs/img/manual/home.png)

*Figure 3-1. Home: **Create new design** and the three example cards on the left, the flow diagram on the right*

- **Create new design.** Describe a design in the box and click **Create** or press Ctrl+Enter. The interface switches to LightningAgent™, creates a requirements session named after the opening words of the text and sends the text as the opening chat message. The chat needs a language model, see section 3.2.
- **Examples.** One card for each design, with a **Generate** button. The button runs the stage that creates the design and opens the result in the matching view. Figure 3-2 shows the cards after they have run.
- **Recent workspaces.** The workspaces opened most recently, with the current one marked **current**. Click an entry to open that workspace.
- **Flow diagram.** The right half animates the five steps of the flow. The buttons under it are **Previous**, **Play** or **Pause**, **Next** and **Replay**, and the row of dots jumps to a step. A text below the diagram describes the highlighted step. A click on a block opens a view: LightningAgent™ opens LightningAgent™, LightningPDS™ opens LightningPDS™, PIC Downstream and EIC Implementation open Layout, and EIC Simulation opens Simulation. The diagram only illustrates the flow. It does not start a stage.

![Examples cards after generation](../docs/img/manual/home-examples.png)

*Figure 3-2. The three Examples cards after **Generate** (and **Verify and simulate** on the optical card)*

The cards behave as follows.

- **Digital, stagger sequencer.** **Generate** runs the stage `sequencer` with 4 channels and a 4-tick stagger. The card shows `constraints_met`, and the RTL opens as a block diagram in the Schematic view. **Open core.sv** and **Open waveform** reopen the RTL and the waveform.
- **Optical, microring resonator.** **Generate** runs `example_ring` with a ring radius of 10 µm and a coupling gap of 0.2 µm and opens `ring.gds` in the Layout view. **Verify and simulate** then runs `siepic_drc`, `siepic_verify`, `siepic_netlist` and `siepic_sim` in this order, passes the output of each stage to the next, ticks them off on the card and opens the spectrum in the Simulation view.
- **Analog, amplifier.** **Generate** runs `amplifier`, which writes a netlist and simulates it with ngspice. The card shows the verdict, the gain and the bandwidth against the targets of 14 dB and 10 MHz, and **Open amp.cir** shows the netlist as a schematic.

Every card writes to `out/runs/<run>/` of the workspace and shows the run ID as **Done · run &lt;run&gt;**. When a tool is missing, the card says which one, for example `Cannot run stage amplifier on this machine: missing ngspice (executable not found on PATH)`, and keeps the **Generate** button so that you can retry after installing it.

Generate the three examples now. The following sections open their results.

### 3.2 LightningAgent™

The LightningAgent™ view keeps the requirements of a design and offers a chat with a language model that can run the stages for you. CE does not include a model. You bring an endpoint that speaks the OpenAI chat-completions protocol, your own key and a model name.

#### 3.2.1 Connect a model

Open **Settings** from the gear menu, search for `lightningflow.ai` and use the **Endpoints** editor of the section **Lightningflow › Ai**, shown in Figure 3-3.

![AI endpoint settings](../docs/img/manual/settings-ai.png)

*Figure 3-3. **Endpoints** and **Default Model** in the settings (the values are placeholders)*

1. Click **Add endpoint**.
2. Fill in **Name** (a short label, it prefixes the model ids), **Base URL** (the address that serves `<base>/chat/completions`), **API key** and **Models** (the model names, separated by commas).
3. Choose the model in **Default Model**. The entries read `<endpoint name>/<model>`.

The key is stored in your user settings only and is never written into the workspace. After a change, the interface may ask to restart the application; **Cancel** keeps the session running. Without a model the chat input says **AI features are disabled**, and a message sent from Home ends with `Couldn't find a ready language model`. Requirements can still be edited by hand. Chat requests go to the endpoint you configured. The **AI Chat** button of the header bar opens a second, general chat panel that uses the same model.

#### 3.2.2 Requirements and chat

Click **LightningAgent™** in the navigation bar. The view is shown in Figure 3-4. The side panel has the sections **Sessions**, **Requirements** and **Connected**, and the main area holds the chat on the left and the requirements table on the right.

![LightningAgent view](../docs/img/manual/agent-empty.png)

*Figure 3-4. The LightningAgent™ view with one session and one requirement*

- **Sessions.** A session holds the requirements and the chat of one design. Hover over the section title and click **+** to create one, or start one from **Create new design** on Home. The requirements of a session are stored as `requirements/<name>.req.json` with a readable copy `requirements/<name>.md`. The session name is editable at the top of the table.
- **Requirements table.** The seven groups are **Workload**, **Performance**, **Area & Power**, **Platform**, **Interfaces**, **Photonic** and **Other**, followed by **Process selection**, **Open questions** and **Flow plan**. Click **+** next to a group, pick a key from the searchable list, then fill in the comparator, the value and the unit. A key that no stage reads is marked **Not used by any stage**. Click the status circle of a row to cycle through open, proposed and confirmed. The **Show** filters list the rows by status.
- **Process selection.** **Choose PDKs…** opens the Chips and PDK dialog of section 1.1. The line **In use (chips.json)** lists the chips and their PDKs.
- **Connected.** The model in use, the skills, the MCP servers and the knowledge sources of the agent, each with a state indicator.

Type a request into the chat box, for example `Generate a microring layout with radius 10 um and gap 0.2 um.`, and press Enter. The model answers and may call the registered stages. In CE it works with five tools that act on the stage registry: list the stages and what the machine can run, run a stage, read the state of a stage, cancel a stage and read an artifact. Before each tool call the chat shows a **Confirm Tool Execution** card, as in Figure 3-5.

![Tool confirmation](../docs/img/manual/agent-allow.png)

*Figure 3-5. A tool call waiting for confirmation: **Deny** or **Allow***

Click **Allow** to let the call proceed or **Deny** to refuse it. The arrow next to each button opens further choices. Running a stage again over a finished result, with the force option, additionally opens an approval dialog with the stage name and the command; click **Approve** to run it or **Reject** to start nothing. The agent reports only what the tools returned. When a value is missing it asks, and it does not invent one. Figure 3-6 shows a finished exchange.

![Chat after a stage ran](../docs/img/manual/agent-chat.png)

*Figure 3-6. The chat after the model ran `example_ring` through tool calls. The model in this figure is a scripted stand-in, so the wording of a real model will differ*

The chat history is not restored after a page reload, while the requirements and the run files stay. Files that a stage writes appear in the run directory as usual, and **Simulation** lists the run, see section 3.5. The same agent is available on the command line, see section 4.2.

### 3.3 Schematic

The Schematic view draws files you already have. It is read-only. The side panel lists the design files of the workspace in the groups **Sources** (`.v` and `.sv`), **File lists** (`.f`), **Xschem Schematics** (`.sch`) and **SPICE Netlists** (`.cir`, `.sp`, `.spice`, `.cdl`). Type into **Filter files** to narrow the lists, and click a file to open it in its own tab. The toolbar offers **Fit**, **Expand one level**, **Collapse everything** and a re-read button, and the status line gives the number of blocks and links and the time spent.

**RTL block diagram.** Click `core.sv` of the sequencer run, or any Verilog file. The interface elaborates the sources with the slang front end and draws every module instance as a block and the wires between them as links (Figure 3-7). A click on a block selects it, a double click opens the module on its own, and the breadcrumbs above the diagram lead back. The triangle in the title of a block expands it in place. **Hide clock / reset** hides the clock and reset connections. A module that is used but not defined anywhere in the workspace is reported by name.

![RTL block diagram](../docs/img/manual/schematic-rtl.png)

*Figure 3-7. The RTL block diagram of `core.sv`, the top module `stagger_seq_cfg` with the instance `u` of `stagger_seq` inside*

**SPICE netlist.** A netlist opens as the hierarchy of its subcircuits. A subcircuit without further subcircuits is drawn as a schematic with transistor, resistor, capacitor and source symbols. Differential pairs and current mirrors are recognized and drawn symmetrically in a dashed outline. To try it, save the following five-transistor amplifier as `src/spice/ota5t.cir` in the workspace and click **Refresh** in the side panel.

```spice
* 5T OTA: current-mirror load, differential pair with a tail transistor
.subckt ota5t inp inn out vb vdd vss
XM1 x inp tail vss sg13_lv_nmos w=4u l=0.5u
XM2 out inn tail vss sg13_lv_nmos w=4u l=0.5u
XMt tail vb vss vss sg13_lv_nmos w=8u l=1u
XM3 x x vdd vdd sg13_lv_pmos w=8u l=0.5u
XM4 out x vdd vdd sg13_lv_pmos w=8u l=0.5u
RL out vss 10k
CL out vss 1p
.ends ota5t
```

![SPICE schematic](../docs/img/manual/schematic-spice.png)

*Figure 3-8. The schematic of `ota5t.cir`, with the differential pair and the current mirror outlined*

The netlist of the amplifier example, `amp.cir`, opens the same way from the **Open amp.cir** button of its Home card. **Hide supplies** hides the power and ground connections between blocks.

**Xschem schematic.** A `.sch` file is rendered by Xschem and shown as the designer drew it (Figure 3-9). Scroll to zoom, drag to pan, and **Fit** shows the whole sheet. **Netlist** opens the netlist that Xschem exports. The viewer is read-only, so edit the schematic in the Xschem desktop program and click the re-render button afterwards. Xschem is an optional dependency that the install script does not install. On Ubuntu, `sudo apt-get install xschem` provides it. Without it the view says that `xschem` is missing. Symbols are found through the PDK assigned to the chip in `chips.json` and in the folder of the schematic. The schematic of the figure uses six symbols that were copied from the Xschem library into its own folder.

![Xschem schematic](../docs/img/manual/schematic-xschem.png)

*Figure 3-9. An Xschem schematic of an RC low-pass filter*

### 3.4 LightningPDS™: parametric layout

LightningPDS™ generates the layout of a photonic device from a parametric gdsfactory template. In CE the one solver is **gdsfactory parametric**, which uses the generic PDK, and a design has two steps: set the parameters and generate the layout.

1. Click **LightningPDS™** in the navigation bar. In the **PIC Spec** section, hover over the title and click **+**. Pick a template from the list, for example `ring_double`, and give the device a name, for example `my_ring`. A name starts with a letter and contains letters, digits and `_ . -`.
2. Select the device. The **Design Region** tab shows the template and its parameters (Figure 3-10). An edit is saved when you leave the field, and **reset** next to a parameter restores its default. Set `gap` to 0.25 and `length_x` to 5. The template draws a ring from two half circles and two straight coupling sections of length `length_x`; with `length_x` at 0 the ring is a circle, and above 0 it is a racetrack.
3. Click **Generate layout**. The view switches to the **Structure** tab (Figure 3-11), which shows the layout in the same viewer as the Layout view, together with the size, the ports and the build time.
4. **Open in Layout** shows the same file in the Layout view. `my_ring.json` next to it is the result summary.

![Design Region tab](../docs/img/manual/pds-design.png)

*Figure 3-10. The **Design Region** tab: the template `ring_double` and its parameters*

![Structure tab](../docs/img/manual/pds-structure.png)

*Figure 3-11. The **Structure** tab after **Generate layout**: the racetrack ring and its two bus waveguides*

The task of the device is saved to `pic/devices/<device>/task.json` and the layout to `pic/devices/<device>/result/<device>.gds`. The state next to a device in the list is one of `parametric` (no layout yet), `building`, `done`, `stale` (the parameters changed after the last build) and `failed`. The play button on a row generates with the current parameters.

Leave parameters with an empty default field, such as `radius`, at the template value. Parameters that show a default value are numbers. CE offers no optimization in this view; the layout is exactly what the template draws for the parameters you set.

**Chip frame.** The **Chip frame** tab of LightningPDS™ places SiEPIC EBeam library devices and a grating coupler array inside the chip frame of the EBeam process (605 × 410 µm, couplers at 127 µm pitch, both shown read-only). Press **Add device**, enter name, library cell, position and rotation, optionally fill in the coupler array, then press **Build and check**. It checks that nothing leaves the frame or overlaps and that the coupler pitch is right; a violation is listed and nothing is written unless you press **Build anyway**. The result is `floorplan/<chip>.json` and `.gds`, which **Open in Layout** shows. It does not route waveguides. The library is the `siepic_ebeam_pdk` package installed with the Python dependencies; set `EPDA_SIEPIC_PDK_DIR` to use another copy.

### 3.5 Simulation

The Simulation view shows the runs found in `out/runs/`, the waveform files and the SPICE testbenches. It is where the digital part (the sequencer) and the analog part (the amplifier) are inspected, and where the stages of the ring example are listed.

#### 3.5.1 Run page and stages

Click **Simulation** in the navigation bar. The **Runs** section lists the runs, most recent at the top, with the stages each of them ran. Click a run to open its run page (Figure 3-12). A run created in the interface is named `<UTC time>-<name>`, and **+** in the section title creates one by hand.

![Run page](../docs/img/manual/sim-run.png)

*Figure 3-12. The run page of the microring example: the stage table with the result line of each stage, and the transmission chart below*

The stage table lists all registered stages, with their state and the kind of file they produce.

- A stage that has run shows **ready** and, for the ring stages, a result line such as `EBeam rule check: no violations` or `Layout verification: 0 errors, 10 components, connected`. Click the blue stage name to open its `stage.json`.
- A stage that has not run shows **planned** and a **Run** button. A dialog with the parameters of the stage opens, and **Cancel** writes nothing.
- When an input is missing, the row says **Missing input** and names the stage that produces it. `siepic_drc` needs the layout of `example_ring`, for instance.
- A stage that failed is marked as failed, and the output of its process is in `out/runs/<run>/<stage>/stage.log`. Fix the cause and press **Run** again in the same run.

The ring example is a chain, `example_ring` → `siepic_drc`, `siepic_verify`, `siepic_netlist` → `siepic_sim`, and each stage reads files that the previous stage wrote into the same run. The **Verify and simulate** button of Home runs the whole chain; here you can run the stages one at a time. The chart under the table appears when `siepic_sim` has run (Figure 3-13). The curves are the S-parameters between the four ports in decibels over the wavelength, and resonances show up as dips of the through port and peaks of the drop port.

![Transmission spectrum](../docs/img/manual/sim-spectrum.png)

*Figure 3-13. The transmission chart of `siepic_sim`, scrolled into view*

#### 3.5.2 Digital part: stagger sequencer

The sequencer switches the enables of N channels on one after another, a fixed number of clock ticks apart, so that they do not all switch at the same moment. It has a shared discharge control and takes the channel count as a parameter (1 to 16, default 4). The stage `sequencer` runs six internal steps in one call, as listed in Table 3-1.

*Table 3-1. Steps inside the sequencer stage*

| Step | What it does | Output under `sequencer/` |
| --- | --- | --- |
| dse | Picks the stagger interval that meets the constraints with the shortest power-up | `dse/selected.json` |
| config | Fixes channel count and interval and gives the power-up timing | `config/config.json` |
| sim | Runs the cycle-accurate Python model and checks the protocol rules | `sim/sim.json` |
| rtl | Runs the Verilog with iverilog and compares it with the model cycle by cycle | `rtl/rtl.json`, `rtl/stagger_seq.vcd` |
| export | Writes a single-file top level with the parameters fixed | `export/core.sv` |
| report | Summarizes the verdict | `report/report.json` |

The Home card of the sequencer generates all of this. The **Waveforms** section of the Simulation view then lists `stagger_seq.vcd` with its run path. Click it and the file opens in Surfer. In the Surfer tab, press Space to open its command prompt, type for example `variable_add tb_top.en` and press Enter to add a signal to the display, and `zoom_fit` to fit the time axis. Figure 3-14 shows the enables of the four channels switching on one after another and off again in reverse order. The RTL is available as a block diagram from the **RTL schematic** link of the run page and from `core.sv` in the Schematic view (Figure 3-7).

![Waveform in Surfer](../docs/img/manual/sim-waveform.png)

*Figure 3-14. `stagger_seq.vcd` in Surfer, with the clock, the run input, the four enable bits `en`, the discharge control `bleed_rel`, `up_ok` and `idle`*

A run passes when the stage ends with status `ok` and `constraints_met` in `report/report.json` is `true`. One output directory belongs to one channel count.

#### 3.5.3 Analog part: amplifier

The stage `amplifier` generates a single-stage common-source amplifier: an NMOS with a resistor load, a resistor divider for the bias and a load capacitor. It simulates the circuit with the built-in level-1 model of ngspice, extracts the DC gain, the −3 dB bandwidth, the unity-gain frequency and the static power, and checks gain and bandwidth against the targets. A failed check gives the verdict `fail` with the margin of each check. The stage itself still ends normally, because the simulation ran.

Generate it from the analog card of Home. The result is in `out/runs/<run>/amplifier/`: `amp.cir` (the netlist), `sim.log`, `ac.dat` and `report.json`.

To run your own SPICE testbench, put a netlist with an analysis statement in the workspace. The following one is the amplifier netlist with `.meas` statements instead of the control block; save it as `tb/amp_tb.cir`.

```spice
* common-source amplifier testbench
.model nch nmos (level=1 vto=0.5 kp=0.0002 lambda=0.05 gamma=0)
vdd vdd 0 dc 1.8
r1 vdd g 555555.556
r2 g 0 444444.444
vin in 0 dc 0 ac 1
cin in g 1e-05
rd vdd out 10000
m1 out g 0 0 nch w=10u l=1u
cl out 0 1p
.ac dec 50 10 1e12
.meas ac gain_db max vdb(out)
.meas ac f3db when vdb(out)=12.5 fall=1
.end
```

Open the **Testbenches** section. Each `.cir`, `.sp` and `.spice` file that has an analysis statement or a control block is listed with its chip and PDK, or `no PDK` when it is outside every chip in `chips.json` (Figure 3-15). Click the play button at the end of the row to run it with ngspice. A SPICE run can also be created with **+** in the **Runs** title by choosing the kind **SPICE testbench**.

![Testbenches section](../docs/img/manual/sim-testbenches.png)

*Figure 3-15. The **Testbenches** section with `amp_tb.cir`*

The run opens in its own tab (Figure 3-16). The **Summary** page lists every `.meas` result with its value and raw value, **Log** shows the ngspice log and **Artifacts** lists the files. **Open waveform** shows node voltages and branch currents in Surfer; for sweeps such as `.ac` the x axis is the point index. A testbench with its own `.control` block runs as written. **Model draft** writes a draft behavioral model (Verilog-A and real-number SystemVerilog) of the circuit under test into a `models/` folder next to the testbench, as a starting point that you review.

![Testbench result](../docs/img/manual/sim-testbench-result.png)

*Figure 3-16. The run page of `amp_tb.cir` with its two measurements*

#### 3.5.4 Digital part: from RTL to GDS (`pnr`)

The stage `pnr` turns the RTL of the sequencer into a layout with the open-source flow OpenROAD-flow-scripts (ORFS): synthesis, floorplan, placement, clock tree, routing and finishing. It writes `pnr/6_final.gds` with a `.lyp` layer file next to it.

**What it needs.** Docker or Podman on an x86_64 machine, usable by the user who starts the interface. CE does not ship OpenROAD: when the pinned ORFS image is not yet present, the stage downloads it from its upstream (about 1.6 GB to download, about 6.5 GB on disk). Without a container runtime or a P&R service (section 4.5) the stage fails with `P&R is not available in this deployment. Run CE locally with Docker or Podman, or ask the operator to enable the P&R service.` and every other part of CE keeps working.

**Choose the process.** `pnr` uses the PDK of the digital chip in `chips.json`, which the **Choose Chips and PDK…** command writes: sky130A (standard cells `sky130_fd_sc_hd`), gf180mcuD, ihp-sg13g2 or ICS55. Without `chips.json`, or without a digital chip in it, sky130A is used. The standard-cell files of sky130A, gf180mcuD and ihp-sg13g2 come with the ORFS image, so `pnr` does not need them fetched; the dialog lists only the PDKs found under `PDK_ROOT`. A process that `pnr` cannot use, or digital chips on different processes, end the stage with the reason instead of running another process.

**Run it.**

1. Run `sequencer` in a run (Home card or run page).
2. On the run page press **Run** next to `pnr`. The dialog holds the floorplan parameters (core utilization, aspect ratio, core margin, or explicit die and core areas, IO placement) and the timing parameters (clock period and uncertainty, process corner, number of critical paths, I/O delay, clock ports).
3. When the stage is **ready**, press **Open in Layout** on its row. A layout larger than the setting `lightningflow.layout.largeFileMb` (200 MB by default) asks before it is opened.

`pnr/pnr.json` records the PDK, the DRC error count of the router, the worst setup slack, area and power, and `pnr/reports/` holds the reports. These results are information: they are not a foundry sign-off (no sign-off DRC, LVS or extraction) and they do not change the verdict of the sequencer.

**Timing.** Below the stage table, the **Timing** section of a `pnr` run shows setup and hold results (WNS, TNS, worst slack, **met** or **not met**), the maximum frequency, the parameters and corner used, and the critical paths. Click a path to see it pin by pin. **Show in Layout** opens the layout with the path loaded as a report: open the **RDB** tab of the viewer, choose the category (for example `setup_1`) and select the entries, and the markers are drawn. They sit at the cell centers and connect them, they are not the cell outlines. A stage that is ready has no **Run** button: to run `pnr` with other parameters, start another run (Home, **Generate** again). A clock period the design cannot meet, for example 0.2 ns, shows **not met**. When no timing analysis ran, the section says `No timing result` with the reason. The gate counts of the `sequencer` stage are not a timing result.

### 3.6 Layout

The Layout view shows layout files and runs the checks that go with them.

#### 3.6.1 Generate and view

Click **Layout** in the navigation bar. The **GDS** section lists the `.gds`, `.gds.gz` and `.oas` files of the workspace with their folder, chip and PDK. **Filter layouts** narrows the list, and the refresh button rescans the folder. Click a file to open it in the KLayout web viewer, one tab per file. The layouts that came from the earlier sections are `ring.gds` of the ring run and `my_ring.gds` of the LightningPDS™ device. Figure 3-17 shows `ring.gds`.

![Layout viewer](../docs/img/manual/layout.png)

*Figure 3-17. `ring.gds` in the Layout view: the ring, its two bus waveguides, the port labels and the layer list on the right*

The viewer is read-only. Scroll the mouse wheel to zoom, drag to pan, and use the ruler tool to measure a distance. **Zoom Fit** shows the whole layout, **Reload** reads the file again, and **Clear Rulers** removes the rulers. The right-hand panel has two tabs, **Layers** (a list of layers with a switch **Hide Empty Layers**) and **Cells** (the cell hierarchy). An open tab reloads when the file changes on disk. When a report is open, an **RDB** tab lists the markers of a check.

Layer colors come from a `.lyp` file of the same name next to the layout, then from the PDK of the chip the file belongs to. Without either, layers show as numbers, as in the figure. The **Library** section generates components of the gdsfactory generic PDK: search for a component, edit the parameters whose defaults are plain values, and click **Generate**. The layout and its `.lyp` file are written to `out/layout/gdsfactory/` and opened in the viewer.

To regenerate the ring with other values, run `example_ring` again from the run page with new values of the ring radius `r_um` and the coupling gap `g_um`. The compact model of the EBeam library covers only a few (radius, gap) points. For another pair the layout is still produced, but the default simulation looks the pair up in that table, so the spectrum must not be read as the response of that ring. The parameter `lut_exact` of `siepic_sim` makes the stage refuse such a pair.

#### 3.6.2 DRC and LVS

The design rule check (DRC) compares a layout with the rules of a process, and layout versus schematic (LVS) compares the devices and connections extracted from the layout with a netlist. Both need a PDK with rule decks, so they apply to the layouts that `chips.json` assigns to sky130A, gf180mcuD or ihp-sg13g2, with the PDK fetched as described in section 4.4. A row of the **GDS** list shows the two buttons when its layout belongs to such a chip. The ring of the photonic examples has its own rule check, `siepic_drc`, whose result the run page shows (Figure 3-12).

The example below uses one standard cell of each PDK. It needs `PDK_ROOT` to point to a directory with sky130A and ihp-sg13g2 fetched (the interface must have been started with it) and a file `versions.txt` in that directory with one line `klayout <version>` that names the oldest KLayout version you accept, for example `klayout 0.28.16`, because the PDK script for LVS reads the required version from there. Save the following as `chips.json` in the workspace.

```json
{
  "schema": 1,
  "chips": [
    {"name": "afe", "kind": "analog", "pdk": "ihp-sg13g2", "paths": ["analog/afe/**"]},
    {"name": "eic", "kind": "digital", "pdk": "sky130A", "paths": ["eic/**"]}
  ]
}
```

The rule check wants a layout with exactly one top cell. A cell library holds many, so cut one cell out with the Python of the virtual environment. Run the commands in the workspace, with `PY` set to the Python of the virtual environment and `PDK_ROOT` to the PDK directory:

```bash
PY=/abs/path/to/repo/.venv/bin/python
mkdir -p eic analog/afe
cat > cut.py <<'EOF'
import sys, klayout.db as db
src, top, out = sys.argv[1:4]
ly = db.Layout(); ly.read(src)
for c in list(ly.top_cells()):
    if c.name != top:
        c.prune_cell()
ly.write(out)
EOF
$PY cut.py $PDK_ROOT/sky130A/libs.ref/sky130_fd_sc_hd/gds/sky130_fd_sc_hd.gds sky130_fd_sc_hd__inv_1 eic/inv.gds
T=$PDK_ROOT/ihp-sg13g2/libs.tech/klayout/tech/lvs/testing/testcases/sg13g2_cells/sg13g2_inv_1
$PY cut.py $T/layout/sg13g2_inv_1.gds sg13g2_inv_1 analog/afe/inv.gds
cp $T/netlist/sg13g2_inv_1.cdl analog/afe/
```

Click the refresh button of the **GDS** section. Both layouts are listed with their chip and PDK, and hovering over a row shows two icon buttons at its end (Figure 3-18): **Run DRC (&lt;pdk&gt;)** and **Run LVS against a schematic (&lt;pdk&gt;)**.

![DRC and LVS buttons](../docs/img/manual/layout-drc-buttons.png)

*Figure 3-18. A row of the **GDS** list with the two check buttons at its end*

**DRC.** Click **Run DRC** on the sky130A layout. A notification reports a clean layout or the number of violations and rules (Figure 3-19). The layout opens with the report, and a click on a rule on the **RDB** tab lists its violations and shows the markers. The row then shows ✓ DRC or the number of violations, and hovering over it gives the count per rule. The report and the log are saved as `<name>.drc.lyrdb` and `<name>.drc.log` next to the layout.

![DRC result](../docs/img/manual/layout-drc.png)

*Figure 3-19. DRC of the sky130A inverter: the notification **DRC of inv.gds: clean.**, the row with ✓ DRC and the layer list of the PDK*

**LVS.** Click **Run LVS** on the ihp-sg13g2 layout. The dialog (Figure 3-20) asks for the **Schematic**, a SPICE or CDL netlist (`.spice`, `.sp`, `.cir`, `.cdl`) that is preset to the last one used or the file of the same name in the same folder, and for the **Top cell**. The netlist must contain a subcircuit with the name of the top cell. Choose `analog/afe/sg13g2_inv_1.cdl` with the top cell `sg13g2_inv_1` and click **Run LVS**.

![LVS dialog](../docs/img/manual/layout-lvs-dialog.png)

*Figure 3-20. The **Run LVS** dialog*

A notification reports a match or the number of mismatches (Figure 3-21), the layout opens with the LVS markers, and the row shows ✓ LVS or the mismatch count. Click the count to expand the list: each entry names a net, device, pin or subcircuit and the reason, for example *only in the schematic*, *only in the layout*, *connected differently* or a parameter difference with the two values, and a click on an entry opens the layout at its marker. The extracted netlist, the log and the marker file are saved in `<name>.lvs/` next to the layout.

![LVS result](../docs/img/manual/layout-lvs.png)

*Figure 3-21. LVS of the ihp-sg13g2 inverter: **layout matches the schematic***

The DRC and LVS of ihp-sg13g2 call the scripts of the PDK, and the interface needs the KLayout version that these scripts accept, see chapter 5.

#### 3.6.3 Floorplan preview

The **Floorplan** section of the Layout view previews the die before a full run. Select a run that has the sequencer RTL and press **Run floorplan**: the parameter form of `pnr` opens, and only the floorplan step runs. The section shows die and core size, rows, IO pins, the utilization that ORFS reports (a whole percentage, so a target of 40 may read 42), and a sketch. **Continue to place → GDS** runs the whole `pnr` stage from this floorplan. After a new floorplan, for example utilization 30 instead of 40 (the die grows), the earlier place and route result is marked **out of date**. The preview needs a local container runtime; it is not available through the P&R service of section 4.5.

### 3.7 The microring example from end to end

The microring example is the one design that goes from parameters to a simulated spectrum, so this section follows its path through the interface and the command line. Each step uses the files of the step before.

1. **Generate the layout.** Home, **Optical · microring resonator**, **Generate**. The stage `example_ring` writes `example_ring/ring.gds`, and Layout opens it (Figure 3-17).
2. **Rule check.** `siepic_drc` runs the KLayout rule deck of the EBeam subset on `ring.gds` and writes `siepic_drc/drc.json` with the violation count per rule.
3. **Verification.** `siepic_verify` checks the connectivity of the layout (missing connections, waveguide mismatches), recognizes the devices and writes `siepic_verify/verify.json`.
4. **Netlist.** `siepic_netlist` extracts the optical netlist `siepic_netlist/netlist.spi` and its summary `netlist.json`, which counts devices, nets and waveguide length and flags devices outside the process library. Open `netlist.spi` from Explorer (Figure 2-2).
5. **Spectrum.** `siepic_sim` simulates the netlist from 1499 nm to 1601 nm and writes `siepic_sim/sparams.json`, which the run page draws (Figure 3-13).

Home's **Verify and simulate** runs steps 2 to 5 in one go. On the command line the same chain is one script, section 4.1. A run passes when the rule check reports no violations, the verification reports no errors and a connected circuit, the netlist has no device outside the process library, and the simulation gives four ports with a dip at the through port and a peak at the drop port at the same wavelength. The example is adapted from an open-source SiEPIC example and uses its open process library.

## 4 Command line and MCP

Everything the interface does goes through stages that are files and commands, so the examples also run without a browser. The commands in this chapter run from the repository root and use the virtual environment of README section 3.1, and progress messages of the scripts are printed in Chinese.

### 4.1 The three examples

The following commands run the three examples. The sequencer command writes the six stages of the sequencer to the given directory, the second runs the whole ring chain (layout, DRC, verification, netlist, simulation) and the third runs the amplifier simulation.

```bash
.venv/bin/python core/examples/sequencer/run.py --channels 4 --out /tmp/seq-run
.venv/bin/python core/test/common/ce_ring_smoke.py
.venv/bin/python core/examples/amplifier/run.py --out /tmp/amp-run --target-gain-db 14 --target-bw-mhz 10
```

Each exits with code 0 on success. The sequencer prints the constraint verdict `约束判定：True` and sets `constraints_met` to `true` in `/tmp/seq-run/report/report.json`. The ring script prints one `PASS` line for each check, ends with an all-passed line, and exits with code 2 and the missing item when a dependency is absent. The amplifier prints the metrics and `verdict: pass`, writes `amp.cir`, `sim.log`, `ac.dat` and `report.json` to the output directory, and keeps exit code 0 for a failed target, because the simulation ran; read the verdict. The unit tests of the examples run with:

```bash
.venv/bin/python core/examples/sequencer/test_sequencer.py
.venv/bin/python core/examples/amplifier/test_amplifier.py
```

The stages and files of each example are described in the `README.md` of its directory under `core/examples/`.

### 4.2 The agent on the command line

`core/scripts/agent/lightning_agent.py` is the command-line counterpart of the chat. It uses only the Python standard library. You bring an OpenAI-compatible endpoint, a key and a model name, in three environment variables:

```bash
export LIGHTNINGPHI_API_BASE=https://<host>/v1      # the URL that serves POST <base>/chat/completions
export LIGHTNINGPHI_API_KEY=<your key>              # a local server that ignores keys still needs a non-empty value
export LIGHTNINGPHI_MODEL=<model name>
.venv/bin/python core/scripts/agent/lightning_agent.py                           # interactive; an empty line or /exit quits
.venv/bin/python core/scripts/agent/lightning_agent.py --once "<task>" --yes     # one task, final answer on stdout
```

Without the three variables the command prints `Not configured` and exits with code 2, and it never answers by itself. Table 4-1 lists the options.

*Table 4-1. Options of `lightning_agent.py`*

| Option | Meaning |
| --- | --- |
| `--once TASK` | Non-interactive. The answer goes to stdout, progress and the log path to stderr |
| `--yes` | Approve every stage run and file write. Without it the agent asks on the terminal, and with `--once` and no terminal every run is refused |
| `--workspace DIR` | Absolute workspace, default `$LIGHTNINGPHI_WORKSPACE`, then `./lightningphi-workspace`. Runs go to `<workspace>/runs/<run_id>/` |
| `--max-turns N` | Model calls per user message, default 30 |
| `--request-timeout S`, `--timeout S` | Seconds per model call (default 180) and per user message in total (default 1800) |
| `--log FILE` | Session log, default `<workspace>/agent/<session>.jsonl` |

The exit codes are 0 for a final answer, 2 not configured, 3 timeout, 4 too many turns, 5 endpoint or network error, and 130 interrupted. The model works with the registered stages as tools and has no shell tool: only the stage commands of the registry are started. Files are read and written only under the workspace. The session log is JSON lines and never contains the key. Use a model with a context of at least 16k tokens and reliable function calling.

A task for the sequencer, for example:

```bash
.venv/bin/python core/scripts/agent/lightning_agent.py --yes --once \
  "I need a 4-channel stagger sequencer. The enables of adjacent channels must be at least 3 ticks apart. Generate the RTL and verify it."
```

Judge the result from the report, independent of the final text: `constraints_met` has to be `true` in `<workspace>/runs/<run_id>/sequencer/report/report.json`. `core/scripts/agent/README.md` describes the checks of the other tasks.

### 4.3 The MCP server

`core/scripts/common/stage_mcp_server.py` is an MCP server on standard input and output. It exposes the registered stages as tools, so that any MCP client can list and run them. It has no interface and opens no network port. Install the one dependency, the official `mcp` SDK (already in the virtual environment of README section 3.1):

```bash
.venv/bin/python -m pip install -r core/scripts/common/stage-mcp-requirements.txt
.venv/bin/python core/scripts/common/stage_mcp_server.py --help
```

Table 4-2 lists the tools. The run tools are generated from the registry: in CE they are `run_example_ring`, `run_siepic_drc`, `run_siepic_verify`, `run_siepic_netlist`, `run_siepic_sim`, `run_pds_build`, `run_sequencer` and `run_amplifier`.

*Table 4-2. Tools of the MCP server*

| Tool | What it does |
| --- | --- |
| `list_stages` | Lists the stages with their inputs and outputs and whether this machine can run them |
| `describe_stage` | Inputs, outputs, the JSON schema of the parameters and the dependency check of one stage |
| `run_<stage>` | Runs a stage. The parameters follow the schema, with optional `run_id` and `background` |
| `write_run_input` | Writes an input file, such as a layout, into a run directory |
| `list_runs`, `get_run_status` | The runs, and the state of each stage of a run |
| `list_run_artifacts`, `read_run_artifact` | Lists and reads the files of a run |

**Connect a client.** Claude Desktop style clients take a `mcpServers` entry; other clients use the same shape. Use the absolute paths of your machine, and the Python of the virtual environment, which has `mcp` and the optical packages:

```json
{"mcpServers": {"lightningphi-stages": {
  "command": "/abs/path/to/repo/.venv/bin/python",
  "args": ["/abs/path/to/repo/core/scripts/common/stage_mcp_server.py", "--workspace", "/abs/path/to/workspace"],
  "env": {"PATH": "/abs/path/to/repo/.venv/bin:/usr/bin:/bin"}}}}
```

For Claude Code on the command line the equivalent is `claude mcp add lightningphi-stages -- /abs/path/to/repo/.venv/bin/python /abs/path/to/repo/core/scripts/common/stage_mcp_server.py --workspace /abs/path/to/workspace`.

The `PATH` has to contain `klayout` for the optical stages, `ngspice` for the amplifier and `iverilog` for the sequencer. The stages write to `<workspace>/runs/<run_id>/<stage>/`.

**Without a client.** A short script with the SDK shows the same calls. This one runs the sequencer, reads its report, then generates the ring and runs its rule check:

```python
import anyio, json, sys
from mcp import Client
from mcp.client.stdio import StdioServerParameters

async def main():
    server = StdioServerParameters(command=sys.executable, args=["scripts/common/stage_mcp_server.py", "--workspace", "/tmp/lphi-ws"], cwd="core")
    async with Client(server) as c:
        print([t.name for t in (await c.list_tools()).tools])
        r = await c.call_tool("run_sequencer", {"run_id": "demo", "channels": 4, "stagger_ticks": 4})
        print(r.structured_content["ok"])
        r = await c.call_tool("read_run_artifact", {"run_id": "demo", "path": "sequencer/report/report.json"})
        print(json.dumps(r.structured_content)[:200])
        await c.call_tool("run_example_ring", {"run_id": "demo", "r_um": 10, "g_um": 0.2})
        r = await c.call_tool("run_siepic_drc", {"run_id": "demo", "gds": "example_ring/ring.gds"})
        print(r.structured_content["ok"])

anyio.run(main)
```

A failed call returns an error with a stable code, such as `missing_dependency` (it names the missing tool), `missing_input`, `invalid_params` and `stage_failed`. The server reads and writes files only inside the run directories, refuses paths with `..`, absolute paths and symbolic links, limits reads to 1 MiB and writes to 5 MiB, and offers no tool that runs an arbitrary command. `core/docs/mcp-server.md` has the details.

### 4.4 Fetching the open PDKs

`core/scripts/common/pdk_open.py` fetches the open PDKs of Table 1-1 from their upstream and verifies them. It uses the Python standard library; fetching sky130A and gf180mcuD also needs the `ciel` package (`pip install ciel==3.3.0` in the virtual environment, with that environment on the `PATH`) and `git` for ihp-sg13g2, plus access to GitHub.

```bash
export PDK_ROOT=$HOME/pdks
PATH=$PWD/.venv/bin:$PATH python3 core/scripts/common/pdk_open.py list   --root $PDK_ROOT
PATH=$PWD/.venv/bin:$PATH python3 core/scripts/common/pdk_open.py fetch  sky130A ihp-sg13g2 --root $PDK_ROOT
PATH=$PWD/.venv/bin:$PATH python3 core/scripts/common/pdk_open.py verify --root $PDK_ROOT
```

Each PDK lands in `<root>/<id>`. `fetch` does not overwrite an existing directory (add `--force` to fetch again) and verifies what it fetched. `verify` compares the directory with the recorded digest, and `list` shows which PDKs are installed. The messages are printed in Chinese, and the exit codes are 0 for success, 1 for a digest mismatch, 2 for a usage error or a missing directory, and 3 when the data could not be fetched. Failures are always reported and never turned into a pass. Licenses stay with the upstream projects; `core/docs/pdk/open-pdk.md` lists the sources, the pinned versions and the licenses.

### 4.5 P&R service for a deployment without a container runtime

When CE itself runs in a restricted container, do not give it the Docker socket. Run a second container from the ORFS image that shares one volume with CE:

```yaml
services:
  pnr:
    image: openroad/orfs@sha256:5de937a24d8d27915aaa50286716fd249ef0b867c69ccac1966fd698b2e4ced6
    entrypoint: ["python3", "/opt/epda/scripts/Netlist/pnr_runner.py", "--jobs", "/jobs"]
    user: "10002:10002"
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
    network_mode: none
    read_only: true
    tmpfs: ["/tmp:rw,size=1g"]
    cpus: 4
    mem_limit: 8g
    environment:
      PYTHONDONTWRITEBYTECODE: "1"
    volumes:
      - pnr-jobs:/jobs
      - ./core/scripts/Netlist:/opt/epda/scripts/Netlist:ro
volumes:
  pnr-jobs: {}
```

Mount the volume `pnr-jobs` into the CE container as well and set `PNR_JOBS_DIR` there to its mount point. The CE container needs no extra privilege. Both containers must be able to read `core/scripts/Netlist`. `python3 scripts/Netlist/pnr.py backend`, run in `core`, prints `sidecar` when the service is found. Jobs run one at a time, and everyone who shares the CE container can read the job files on the volume. Two features need a local container runtime instead and are refused by the service: the floorplan preview and ICS55.

On the command line, with a container runtime, the stage runs as `python3 scripts/Netlist/pnr.py --run <run directory>` in `core`; add `--pdk` to override `chips.json`.

### 4.6 Execution backend: remote cluster or remote host

Heavy stages such as `pnr` can run on another machine instead of on the one that hosts CE. The backend does one thing: it starts one command in a container image that is pinned by digest, uploads the inputs and brings the results back. It is optional. Without a configuration nothing changes: stages run on this machine, as described in sections 3.5.4 and 4.5. This is a different feature from the multi-user gateway and the sandbox, which CE does not include.

**Configure a target.** An administrator describes the targets in `execution-backends.json`. CE reads `$EPDA_EXEC_BACKENDS`, then `/etc/epda/execution-backends.json`, then `~/.config/epda/execution-backends.json`. Start from `core/scripts/common/slurm/execution-backends.example.json`. Users only choose a target by its `id`; they never type a host name or a path. Fields that are missing or unknown, and ids that do not exist, are refused (exit code 2).

<!-- technical:begin -->
| Field | Meaning |
| --- | --- |
| `id`, `display_name` | name of the target; the display name is what the interface shows |
| `host`, `ssh_user`, `credential_ref`, `port` | where to log in; `credential_ref` is the name of a key stored with `python3 scripts/common/credentials.py put` |
| `partition`, `workdir` | Slurm partition and the working directory on the node (absolute path, writable by `ssh_user`) |
| `limits` | `cpus`, `mem` (for example `16G`), `max_time` (for example `04:00:00`) and optionally `min_free_gb`; a request above a limit is refused, never cut down |
| `scheduler` | `slurm` (default): the job is submitted with `sbatch` on the login node. `ssh`: a machine without a scheduler; the container is started directly and the call blocks until it ends |
| `runtime` | container runtime on the node: `docker` (default) or `podman`. Apptainer is not supported |
| `shared_fs` | `true` when `workdir` is the same directory on this machine, for example on NFS: inputs and results are copied, without `rsync` |
| `local_login` | `true`, or `host` set to `localhost`, when this machine is the Slurm login node: commands run here, without `ssh`; `shared_fs` is implied. `ssh_user` and `credential_ref` are required by the format but not used |
<!-- technical:end -->

**Install and check.** From `core`, with the image reference that the target should use:

```bash
python3 scripts/common/slurm/epda-remote deploy cluster --image pnr=<name>@sha256:<digest>
python3 scripts/common/slurm/epda-remote check cluster --image pnr=<name>@sha256:<digest>
python3 scripts/common/exec_backend.py select cluster
```

`deploy` creates the directories on the node, installs the few server-side scripts (`epda-remote list` shows the targets without hosts or paths) and pulls the image. `check` tests that the node is reachable, that the partition allows `max_time`, that the container runtime works, that the image is there, that there is free disk, that `rsync` exists (unless `shared_fs`), that the installed scripts are the ones of this tree, and that one container really starts, as a non-root user and with a read-only root file system. Only a target whose check passed can be selected; a changed configuration or a check older than seven days has to be repeated. The image needs `/bin/sh`.

**Run.** Once a target is selected, `pnr` uses it when this machine has no container runtime; on a machine that has `docker` or `podman`, set `PNR_BACKEND=cluster` to send the stage to the selected target instead (`python3 scripts/Netlist/pnr.py backend` shows the backend it chose). To run any command by hand: `epda-remote run cluster --image <name>@sha256:<digest> --cpus 4 --mem 8G --time 01:00:00 [--in DIR] [--out DIR] -- <command>`. The container has no network, a read-only root file system, no extra privilege, and runs as an ordinary user. Inputs are mounted read-only at `/work/in`; the working directory and the results are `/work/out`.

**Cancel.** When the client is stopped (`SIGTERM`, `SIGHUP`, or the session ends), the queued or running job is cancelled on the node; for `scheduler: ssh` the container is removed.

**Exit codes of `epda-remote`.** 0 success; 1 the check, the deployment or the job set-up failed; 2 usage or configuration error, including a request above the limits; 99 the target cannot be reached (nothing runs on this machine instead); 124 the job hit the time limit; 125 the node has no image and could not pull it; 126 the container hardening arguments could not be built. The exit code of the command itself is passed through otherwise.

**Limits.** The node must reach the image registry or already hold the image. `scheduler: ssh` has no queue. With `shared_fs`, `workdir` must be the same directory on both sides. Not included: apptainer, mixed CPU architectures, accounting, a job-queue page, picking one of several targets automatically, and the tool-specific bridges of the commercial edition.

## 5 Troubleshooting

**`pnr` says P&R is not available.** Start the interface as a user who can run `docker` or `podman`, set up the service of section 4.5, or select an execution backend (section 4.6).

**`pnr` says it has no flow for the process of a chip.** The digital chip in `chips.json` has a PDK that `pnr` cannot use. Change it with **Choose Chips and PDK…**.

This chapter lists the messages you are most likely to meet and what to do about them.

**A tool is missing.** A card on Home, a stage on the run page or a command-line example says `Cannot run stage <stage> on this machine: missing <tool> (executable not found on PATH)`, or the command prints the missing item and exits with a non-zero code. The tools are `klayout` and the Python packages of `ci/requirements/core.lock` for the optical stages, `iverilog` for the sequencer and `ngspice` for the amplifier. Run `bash ci/install-core-deps.sh .venv` again, or install the named package, and click **Generate** again. A tool that is installed but not on the `PATH` of the interface is missing too; start the interface from the shell in which it works.

**The interface does not start, or the port is taken.** The start command fails with `listen EADDRINUSE: address already in use 127.0.0.1:3000`. Another process uses the port. Choose another one with `PORT=3001`. The interface listens on `127.0.0.1` only, so from another machine use a tunnel such as `ssh -L 3000:127.0.0.1:3000 <host>`.

**Surfer is not installed.** A waveform tab says `Surfer is not installed. Run npm run plugins.` Run `npm run plugins` in `ide/`, and restart the interface.

**The layout viewer (kweb) does not open.** The Layout and LightningPDS™ views embed the KLayout web viewer, which runs from a Python environment under `ide/vendor`. `kweb exited with code …` or `gdsfactory venv not found` means that `npm run plugins` did not finish or that the environment was deleted. Run `npm run plugins` again. Opening the initial layout of a session takes a few seconds to open.

**The Schematic view says that xschem is missing.** Xschem is optional. Install it (`sudo apt-get install xschem`) or open the netlist instead. Symbols that are not found are shown as `---MISSING SYMBOL---` boxes; put the `.sym` files next to the schematic, or assign the file to a chip whose PDK ships its Xschem symbols.

**There is no model.** The chat input says **AI features are disabled**, or the answer is `Couldn't find a ready language model`. Add an endpoint and a default model, section 3.2.1. A reply that fails with `fetch failed` means the model server did not answer in time; send the message again.

**The Run DRC or Run LVS button is missing.** The layout has to belong to a chip of `chips.json` whose PDK has rule decks (sky130A, gf180mcuD, ihp-sg13g2), and the PDK has to be installed under `PDK_ROOT`. With a PDK that is not installed the button reports `No KLayout DRC deck for PDK <pdk> under the PDK root`.

**DRC fails on a library file.** The rule check wants a layout with one top cell: `The layout has multiple top cells`. Cut one cell out, as in section 3.6.2.

**ihp-sg13g2 DRC reports `undefined local variable or method absolute`.** The rule deck needs a newer KLayout than the 0.28 package of Ubuntu 24.04. Install a newer KLayout from klayout.de and put it at the front of the `PATH` of the interface. The LVS of the same PDK accepts the 0.28 package.

**LVS says `Could not read klayout version … versions.txt`.** The LVS script of ihp-sg13g2 reads `<PDK_ROOT>/versions.txt`. Create the file with one line such as `klayout 0.28`.

**LVS of sky130A says `No module named 'docopt'`.** Install the package in the virtual environment, `.venv/bin/python -m pip install docopt`.

**`pdk_open.py` says `缺少 ciel`.** The command looks for `ciel` on the `PATH`. Install it with `pip install ciel==3.3.0` and run the command with the `bin` directory of the virtual environment on the `PATH`, as in section 4.4.

**Memory and disk.** The interface, the stage processes, the layout viewer and Surfer all run on the same machine. When a stage is killed or the machine starts to swap, close other programs and run the stages one at a time from the run page. Each open PDK takes about 1 GB, and `pdk_open.py` keeps the download cache of sky130A and gf180mcuD under `<root>/ciel`, which can be deleted after the fetch. Run directories grow with every run; delete the ones you do not need from `out/runs/`.

## Appendix A Directories and artifacts

This appendix describes the directory that every run writes and the stages CE registers.

### A.1 A run directory

Every stage run belongs to a run, and a run is the directory `out/runs/<run>/` in the interface (and `<workspace>/runs/<run>/` for the agent on the command line and the MCP server). The directory has one folder per stage and two records of the run:

```text
out/runs/20261226-101320-example-ring/
  run.json             record of the run
  events.jsonl         one JSON line per event
  example_ring/        ring.gds, stage.json, stage.log
  siepic_drc/          drc.json, stage.json, stage.log
  siepic_verify/       verify.json, stage.json, stage.log
  siepic_netlist/      netlist.spi, netlist.json, stage.json, stage.log
  siepic_sim/          sparams.json, stage.json, stage.log
```

`stage.json` records the status, the times, the parameters and the files of the stage. The next stage reads its inputs from there, so a stage can be rerun alone. `stage.log` is the output of the process. A SPICE testbench run adds a directory such as `out/runs/<UTC time>-spice-amp-tb/` with the ngspice log, the converted waveform and the results of the measurements.

*Table A-1. Files per stage*

| Stage folder | Files |
| --- | --- |
| `sequencer/` | `dse/`, `config/`, `sim/`, `rtl/` (`rtl.json`, `stagger_seq.vcd`), `export/` (`core.sv`, `cfg.json`), `report/report.json`, each folder with its `stage.json` |
| `amplifier/` | `amp.cir`, `sim.log`, `ac.dat`, `report.json` |
| `example_ring/` | `ring.gds` |
| `siepic_drc/` | `drc.json`, with the violation count per rule |
| `siepic_verify/` | `verify.json`, with errors, components and connectivity |
| `siepic_netlist/` | `netlist.spi`, `netlist.json` |
| `siepic_sim/` | `sparams.json`, the S-parameters over the wavelength |
| `pds_build/` | The parametric layout and its description, from the task given to the stage |

A run passes when its status is `ok`. Stage failures name the file and the reason in `stage.json`. The interface never changes these files by hand and neither should you.

### A.2 Registered stages

*Table A-2. Stages registered in CE*

| Stage | What it does | Needs |
| --- | --- | --- |
| `example_ring` | Generates the layout of one add-drop microring resonator as `ring.gds` from the radius and the coupling gap | `klayout`, Python packages of the lock file |
| `siepic_drc` | Rule check of the layout with the EBeam rule subset | `example_ring` or a layout you supply |
| `siepic_verify` | Connectivity verification and device recognition | Same layout |
| `siepic_netlist` | Optical netlist extraction | Same layout |
| `siepic_sim` | Spectral simulation of the netlist | `siepic_netlist` |
| `pds_build` | Parametric layout from a gdsfactory template | `gdsfactory` |
| `sequencer` | Stagger sequencer: constraints, cycle model, RTL, comparison, export, report | `iverilog` |
| `amplifier` | Single-stage amplifier netlist, ngspice run, metrics and verdict | `ngspice` |
| `pnr` | RTL to GDS with OpenROAD-flow-scripts, with timing results | `sequencer`, Docker or Podman, or the P&R service |

The stage list is read from `core/scripts/common/flow-stages.json`. A stage that is not in that file does not appear in the interface, in the command-line agent or in the MCP server.

### A.3 Environment variables

*Table A-3. Environment variables used in this manual*

| Variable | Used by | Meaning |
| --- | --- | --- |
| `LF_WORKSPACE` | Interface start command | The workspace folder the interface opens |
| `EPDA_SIEPIC_PYTHON` | Interface, MCP server | The Python that runs the optical stages (the virtual environment) |
| `PORT`, `HOST` | Interface start command | Port (default 3000) and address (default 127.0.0.1) |
| `PDK_ROOT` | Interface, `pdk_open.py` | The directory that holds the PDKs |
| `PNR_JOBS_DIR` | `pnr` | The volume shared with the P&R service (section 4.5) |
| `PNR_BACKEND` | `pnr` | Forces `cluster` (the remote cluster; `slurm` is accepted as a compatibility alias), `local-container`, `sidecar` or `none`; by default it is detected |
| `LIGHTNINGPHI_API_BASE`, `LIGHTNINGPHI_API_KEY`, `LIGHTNINGPHI_MODEL` | Agent on the command line | Endpoint, key and model name |
| `LIGHTNINGPHI_WORKSPACE` | Agent on the command line | Default workspace |
| `ACCEL_WORKSPACE` | MCP server | Default workspace when `--workspace` is not given |

To report a vulnerability, see [SECURITY.md](../SECURITY.md). The code layout and how to contribute are in [CONTRIBUTING.md](../CONTRIBUTING.md).
