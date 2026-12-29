# ICsprout55（ICS55）的 OpenROAD 平台。**仅限研究 / 仿真，不用于商业流片**
# 沙箱数据，未经验证。
#
# 数字出处：prtech/techLEF/N551P6M_ecos.lef（git e0b1122）——
#   站点 core7 0.2 x 1.4 um；MET1..MET5 的 PITCH 0.2 / OFFSET 0.1，MET1 H、MET2 V、MET3 H、MET4 V、
#   MET5 H；线宽 MET2..MET5 0.1、MET1 0.09。
# 线 RC：这个 PDK 没有 OpenRCX / ITF 规则，set_wire_rc 用 techLEF 的逐层 RESISTANCE / CAPACITANCE
#   （set_wire_rc -layer 实测：MET1 1.247 Ω/um、0.1365 fF/um；MET2 0.914、0.1889；MET3 / MET4 0.914、
#   0.1925；MET5 0.914、0.1314）。信号层 MET2 / 时钟层 MET4 取自 ics55.json 的 wire_rc（由 pdk.py 经
#   PDK_SIGNAL_LAYER / PDK_CLOCK_LAYER 传进来；这里的默认只是没传时的兜底），出处与实验见该 JSON 与
#   README「线 RC 的层与出处」。敏感性实验用 ACCEL_PDK_SIGNAL_LAYER / _CLOCK_LAYER 换层，或用
#   ACCEL_PDK_SIGNAL_RC / _CLOCK_RC 直接给 "R C"（kΩ/um pF/um）。
#
# 没有做的（平台里也没有）：PDN、tap / endcap / filler / tie 的插入——这些都是 CTS / 布线阶段的
# 事，本流程止于布局后、CTS 前，不涉及。库里有 FILLTAPH7R / FILLER* / TIEHIH7R / TIELOH7R /
# ANT2H7* / ANT4H7*，综合侧把 FILL / ANT2H7 / ANT4H7 / TIE 列入 dont_use（ics55.json），免得 ABC 把它们当逻辑单元。
source [file join [file dirname [info script]] common.tcl]

proc pdk_read_lef {} {
  read_lef $::env(PDK_TECH_LEF)
  read_lef $::env(PDK_SC_LEF)
}

# 综合侧（synth.py）已按 dont_use_regex 排除；repair 也要排除，否则 rsz 会把缓冲换成 DLY* / TBUF*。
proc pdk_dont_use {} {
  if {![info exists ::env(PDK_DONT_USE_RE)]} { return }
  set n 0
  foreach lib [get_libs *] {
    foreach c [get_lib_cells [get_name $lib]/*] {
      if {[regexp $::env(PDK_DONT_USE_RE) [get_name $c]]} { set_dont_use $c; incr n }
    }
  }
  puts "pdk_dont_use: $n cells"
}

proc pdk_wire_rc {} {
  foreach {kind opt dflt} {SIGNAL -signal MET2 CLOCK -clock MET4} {
    if {[info exists ::env(PDK_${kind}_RC)] && $::env(PDK_${kind}_RC) ne ""} {
      lassign $::env(PDK_${kind}_RC) r c
      set_wire_rc $opt -resistance $r -capacitance $c
    } else {
      set_wire_rc $opt -layer [pdk_env PDK_${kind}_LAYER $dflt]
    }
  }
}

# 布轨：pdk_floorplan 与 ORFS 自定义平台的 make_tracks.tcl（pdk.py orfs-platform 生成）共用这一处。
proc pdk_make_tracks {} {
  foreach {l} {MET1 MET2 MET3 MET4 MET5} {
    make_tracks $l -x_offset 0.1 -x_pitch 0.2 -y_offset 0.1 -y_pitch 0.2
  }
}

proc pdk_floorplan {util} {
  initialize_floorplan -utilization $util -aspect_ratio 1 -core_space 10 -site core7
  pdk_make_tracks
  place_pins -hor_layers MET3 -ver_layers MET2 -random
  pdk_wire_rc
}
