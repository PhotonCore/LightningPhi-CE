"""SiEPIC EBeam 流程环节（siepic_drc / siepic_verify / siepic_netlist / siepic_sim；设计稿 docs/design/pdk-selection-and-siepic.md §5.2）。

分层（GPL 边界，设计 §6.2）：
- driver.py：环节驱动（本包里唯一的 runlog 使用者）。**不 import klayout / pya / SiEPIC**；只经命令行与文件（GDS、lyrdb、JSON、SPICE）驱动 runner 子进程。
- rt.py + run_*.py：runner，独立 python 子进程（KLayout 的 GPL 库只在这里被加载）；输入输出都是文件，结果是一个 JSON。
- example_mzi.py：裁出的、只用 EBeam 库的 MZI 示例版图（官方 MZI.py 的第 2、3 个 MZI 用 Dream / Beta 单元，子集里没有）。
"""
