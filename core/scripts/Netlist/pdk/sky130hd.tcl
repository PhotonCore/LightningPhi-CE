# sky130hd 的 OpenROAD 平台：此前写死在 opensta/*.tcl 里的那些行，一行没改，
# 只是挪到这里。路径取 ORFS 镜像里的平台文件（镜像 digest 见 scripts/Netlist/orfs-image.sh）。
source [file join [file dirname [info script]] common.tcl]
set pdk_plat /OpenROAD-flow-scripts/flow/platforms/sky130hd

proc pdk_read_lef {} {
  global pdk_plat
  # 顺序照 ORFS 的 load.tcl：先 tech 后 sc；只读 merged.lef 会报 "layer NULL not found"。
  read_lef [pdk_env TECH_LEF "$pdk_plat/lef/sky130_fd_sc_hd.tlef"]
  read_lef [pdk_env SC_LEF   "$pdk_plat/lef/sky130_fd_sc_hd_merged.lef"]
}

proc pdk_dont_use {} {}

# 照 ORFS sky130hd 平台缺省层（platforms/sky130hd/setRC.tcl）：信号 met1、时钟 met3。
proc pdk_wire_rc {} {
  set_wire_rc -signal -layer [pdk_env PDK_SIGNAL_LAYER met1]
  set_wire_rc -clock  -layer [pdk_env PDK_CLOCK_LAYER met3]
}

proc pdk_floorplan {util} {
  global pdk_plat
  initialize_floorplan -utilization $util -aspect_ratio 1 -core_space 10 -site unithd
  source $pdk_plat/make_tracks.tcl
  place_pins -hor_layers met3 -ver_layers met2 -random
  # 各层 R / C + 信号 met1、时钟 met3；要在时序驱动布局之前设好，布局器按它估延迟。
  source $pdk_plat/setRC.tcl
}
