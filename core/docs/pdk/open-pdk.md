# Open PDKs (sky130A / gf180mcuD / ihp-sg13g2 / ics55)

The Community Edition ships no PDK data itself. For the four upstream open PDKs it provides only three things: **registration** (source, pinned version, license, directory digest), **fetch** (pull from upstream; needs network access), and **verify** (check against the directory digest). Downloaded data lands in a directory you choose, and the license terms are those of the upstream.

`gdsfactory-generic` (the generic process for the optical side) and the SiEPIC EBeam subset are out of scope here: both are installed with the Python dependencies (`ci/install-core-deps.sh`).

## Registry

| id | Process | Upstream | Pinned version | License |
|---|---|---|---|---|
| `sky130A` | SkyWater 130 nm | [open_pdks](https://github.com/RTimothyEdwards/open_pdks) | `1689ac3f2dc763876eaf967227c7dfe831b031ae` | Apache-2.0 |
| `gf180mcuD` | GlobalFoundries 180 nm | same as above | same as above | Apache-2.0 |
| `ihp-sg13g2` | IHP 130 nm SiGe BiCMOS | [IHP-Open-PDK](https://github.com/IHP-GmbH/IHP-Open-PDK) | `c271a7e97a7bab201c1d0a399215969d2ee19573` | Apache-2.0 |
| `ics55` | ICsprout 55 nm CMOS, 7-track standard cells (v1) | [icsprout55-pdk](https://github.com/openecos-projects/icsprout55-pdk) | `e0b1122fb928ca465e3abcb592a79eb4db69af63` + release `v1.10.103` | Apache-2.0 |

The registry is in `scripts/common/pdk_open.py` (`REGISTRY`) and does not depend on any configuration file.

### License and provenance check

- **sky130A, gf180mcuD**: provided by the upstream prebuilt release matching the pinned open_pdks commit (`ciel-releases`, fetched with `ciel`). The `LICENSE` at the root of the open_pdks repository (at the pinned commit) and the `LICENSE` of the upstream PDK repository are both the full Apache-2.0 text. The `SOURCES` file in the fetched tree records the source as `open_pdks <commit id>`, and the vast majority of files in the tree carry `SPDX-License-Identifier: Apache-2.0` in their headers.
- **ihp-sg13g2**: the repository root `LICENSE` at the pinned commit is the full Apache-2.0 text, and `README.md` states "released under the Apache 2.0 license".
- **A few third-party files in the tree use a different license.** Check the file header before using or redistributing them:
  - `sky130A/libs.tech/xschem/LICENSE`: Educational Community License 2.0 (Silicon Integration Initiative);
  - `ihp-sg13g2/libs.tech/verilog-a/r3_cmc/`: Educational Community License 2.0;
  - some documents of `ihp-sg13g2` and `libs.tech/gnucap/models/*.va`: the header says AGPL-3.0-or-later, or multiple licenses (AGPL / GPL / CERN-OHL / Apache).
- **ics55**: the repository is Apache-2.0. The upstream README adds a usage statement: the PDK is a preview that has not passed silicon qualification and is not for commercial mass-production tapeouts; small-batch test tapeouts for education and research only. The registry carries this as a `notice` (shown when the PDK is selected): *For education, research and test tapeouts only; see upstream notice.* The data is fetched from upstream, never shipped with the Community Edition. The release archives of the pinned tag publish no checksum list, so the registered SHA-256 values were computed over the downloaded archives at registration time (they equal the digests GitHub shows for the release assets); they are not given by the upstream authors. The DRC / LVS decks upstream ships are Calibre decks and are not fetched; no sign-off DRC / LVS is offered for this PDK.
- **ics55: scope of what is taken.** Only `prtech/` (technology LEF), `techfile/` (layer map) and `IP/STD_cell/` from the pinned commit, plus the standard-cell liberty and GDS archives of the release, are fetched. Checked at the pinned commit: the standard-cell and technology LEF files carry an Apache-2.0 header (Copyright ICsprout Integrated Circuit Co., Ltd.); the layer map has no header and falls under the repository `LICENSE`; the Calibre DRC / LVS decks under `pv/` have no license or copyright header (only a revision history), so they are not fetched; the PLL and DDR PHY IP are git submodules of other repositories that declare no license, so they are not fetched; the IO library and the design-rule manual / documents are not fetched either. The IO library README records three IO liberty corners with known timing-table anomalies; the IO library is outside the scope taken here.
- The check covers the contents of the fetched directory (a per-file-header count plus the root `LICENSE`). It is not legal advice; if you plan to include PDK content in your own release, check again yourself.

## Command line

```bash
python3 scripts/common/pdk_open.py list   [--root R] [--json]        # registry and local status
python3 scripts/common/pdk_open.py fetch  ID [ID ...] --root R [--force]
python3 scripts/common/pdk_open.py verify [ID ...] --root R [--json] # no ID = all
```

- `--root` defaults to the environment variable `PDK_ROOT`; each PDK lands in `<root>/<id>`.
- Exit codes: `0` success; `1` verification mismatch; `2` usage error, or a missing directory / registry entry; `3` data fetch failed (no network, a missing external tool, an upstream error). Every failure is reported explicitly; a false pass is never printed.
- `fetch` does not overwrite an existing directory (add `--force` to fetch again). It verifies right after the fetch and exits with an error if the digest does not match.

### Prerequisites for fetching

| PDK | Method | Needs |
|---|---|---|
| `sky130A`, `gf180mcuD` | `ciel enable --pdk-family sky130` (or `gf180mcu`) pinned to the commit above, fetching the upstream prebuilt release | `pip install ciel==3.3.0` and access to GitHub. Disk use is large: the fetched sky130A and gf180mcuD are about 1 GB each, and the ciel download cache and the variants unpacked alongside are extra, several GB in total; the download is several hundred MB at minimum |
| `ihp-sg13g2` | `git` sparse checkout of the `ihp-sg13g2/` subdirectory at the pinned commit | `git` and access to GitHub; about 0.8 GB |
| `ics55` | `git` sparse checkout of `prtech/`, `techfile/` and `IP/STD_cell/` at the pinned commit, plus the six standard-cell liberty / GDS archives of release `v1.10.103` (each checked against its registered SHA-256 before it is unpacked) | `git` and access to GitHub; about 1.7 GB on disk (all liberty corners of the three threshold-voltage flavours) |

Side effect: for sky130, `ciel` unpacks `sky130A` / `sky130B` together, and for gf180mcu it unpacks the four variants A to D (all as symbolic links pointing to `<root>/ciel/...`). The capability table recognizes only the registered one.

The `.osdi` / Xyce plugins that `ihp-sg13g2` simulation uses are not in the upstream repository. They must be compiled locally with a tool such as OpenVAF, and compiling changes the directory contents so that they no longer match the `fetch` digest (see below). In that case `verify` reports a mismatch. This is expected and does not stop you from using the directory.

## Verification: tree_digest

The digest is the sha256 of all files and symbolic links in the directory, as (relative path, size or link target) pairs sorted by path. It does not follow symbolic links, compares only path and size, and does not read file contents. Each PDK registers two digests; matching either one passes, and the output says which one matched:

- `fetch`: the product of this module's `fetch`; architecture independent and reproducible (sky130A and ihp-sg13g2 were fetched again in a clean directory and compared identical; the gf180mcuD digest comes from a single fetch).
- `build`: the tree produced by the other build method (built locally from open_pdks / compiled locally), whose file set differs from `fetch`. It corresponds to an x86_64 build only; on another architecture `ihp-sg13g2` will definitely differ.

## Relation to the capability table

When there is no other registration source for a PDK, `load_capabilities` in `scripts/common/chips.py` builds the capability-table entries from the registry above. An entry counts as `installed` only if `<PDK_ROOT>/<id>` exists **and** its directory digest matches the registry; a missing directory or a digest mismatch both give `installed: false`. So `chips.json` can select these three PDKs directly, and when no data has been fetched, configuration validation says clearly that the PDK is not installed. The environment variable `ACCEL_PDK_INSTALLED` (comma-separated ids) can still force the installed flag.

## Bundled sky130hd platform files

The three files under `scripts/Netlist/pdk/` are this repository's own platform description for the digital flow (released with the Community Edition under the Apache-2.0 license), for running the sky130hd standard-cell library through OpenROAD / OpenSTA:

| File | Contents | Source and license |
|---|---|---|
| `sky130hd.json` | Platform parameters: liberty path and digest, cell-name rules, flip-flop timing, SDC defaults, the `dont_use` list, ORFS platform switches | Written in this repository. Values are taken from the liberty of the sky130_fd_sc_hd standard-cell library (Apache-2.0) and from the OpenROAD-flow-scripts sky130hd platform configuration (BSD-3-Clause); only cell names and values are referenced, and no upstream file text is included |
| `sky130hd.tcl` | OpenROAD platform tcl: procedures to read LEF, floorplan, and set wire RC | Written in this repository. The `lef/`, `setRC.tcl` and `make_tracks.tcl` it calls are in the OpenROAD-flow-scripts image and are not distributed with the repository |
| `common.tcl` | The `pdk_banner` / `pdk_env` procedures shared by all platforms | Written in this repository |

The liberty and LEF files these files reference are not in the repository: fetch them first with `fetch sky130A`, or use an image that includes OpenROAD-flow-scripts.
