# 结构化 STA 输出的 Tcl 一侧（Pro 的 synth / place 与 pnr 同一份；解析在 scripts/Netlist/sta_json.py）。
# 在已经 read_liberty / link_design / read_sdc（pnr 是 read_db + read_sdc）的会话里 `source` 之后调
#   sta_json_dump <输出文件> <路径条数> <是否报 I/O 路径 0|1>
# 写出分段的原始文本：@@METRIC / @@CLOCK 是全精度数值，@@PATHS 是 `report_checks -digits 3` 的原文（与文本报告同一口径），
# @@COORD 是路径上实例的布局坐标（um；单元没有被摆放过就不写，不写 0）。没有时钟 / 没有受约束路径写 @@UNAVAILABLE <原因>。
proc sta_json_ns {t} { return [format "%.6f" [sta::time_sta_ui $t]] }

proc sta_json_paths_text {dly n io} {
  set args [list -path_delay $dly -group_path_count $n -endpoint_path_count 1 -format full -digits 3]
  if {!$io} {
    set regs [all_registers -clock_pins]
    if {[llength $regs] == 0} { return "" }
    lappend args -from $regs -to [all_registers -data_pins]
  }
  sta::redirect_string_begin
  catch { report_checks {*}$args }
  return [sta::redirect_string_end]
}

proc sta_json_coords {fh text} {
  set blk [ord::get_db_block]
  if {$blk eq "NULL" || $blk eq ""} { return }
  set dbu [expr {double([$blk getDbUnitsPerMicron])}]
  set seen [dict create]
  foreach {_ pin} [regexp -all -inline -line {^\s*(?:-?\d[\d.]*\s+)+[\^v]\s+(\S+)\s+\(} $text] {
    set inst [expr {[string first "/" $pin] >= 0 ? [string range $pin 0 [expr {[string last "/" $pin] - 1}]] : ""}]
    if {$inst eq "" || [dict exists $seen $inst]} { continue }
    dict set seen $inst 1
    # odb keeps Verilog bracket names escaped (a\[0\]) and report_checks prints them plain: try both spellings
    set plain [string map {"\\" ""} $inst]
    set i [$blk findInst $plain]
    if {$i eq "NULL" || $i eq ""} { set i [$blk findInst [string map {"[" "\\[" "]" "\\]"} $plain]] }
    if {$i eq "NULL" || $i eq ""} { continue }
    if {[lsearch {PLACED FIRM LOCKED COVER} [$i getPlacementStatus]] < 0} { continue }
    set bb [$i getBBox]
    puts $fh [format "@@COORD %s %.4f %.4f %.4f %.4f" $inst [expr {[$bb xMin]/$dbu}] [expr {[$bb yMin]/$dbu}] [expr {[$bb xMax]/$dbu}] [expr {[$bb yMax]/$dbu}]]
  }
}

proc sta_json_dump {out n io} {
  set fh [open $out w]
  if {[catch {sta_json_dump_body $fh $n $io} err]} {
    # OpenSTA errors reach catch as a bare code (the text goes to the log): spell out the ones that matter to a user
    set err [string map {STA-2141 "no liberty library is loaded for the chosen corner (STA-2141)"} $err]
    puts $fh "@@UNAVAILABLE STA failed: [string trim [string map [list "\n" " "] [string range $err 0 300]]]"
  }
  close $fh
}

proc sta_json_dump_body {fh n io} {
  set clks [all_clocks]
  if {[llength $clks] == 0} {
    puts $fh "@@UNAVAILABLE no clock is defined (no timing constraints were read)"
    return
  }
  set ws [sta::worst_slack_cmd max]
  if {abs($ws) > 1e20} {
    puts $fh "@@UNAVAILABLE the constraints define no constrained timing path"
    return
  }
  puts $fh "@@METRIC setup_worst_slack [sta_json_ns $ws]"
  puts $fh "@@METRIC setup_tns [sta_json_ns [sta::total_negative_slack_cmd max]]"
  set hs [sta::worst_slack_cmd min]
  if {abs($hs) < 1e20} {
    puts $fh "@@METRIC hold_worst_slack [sta_json_ns $hs]"
    puts $fh "@@METRIC hold_tns [sta_json_ns [sta::total_negative_slack_cmd min]]"
  }
  foreach c $clks {
    set name [get_name $c]
    set row [list $name [format "%.6f" [get_property $c period]]]
    foreach dly {max min} {
      set s "none"
      foreach pe [find_timing_paths -path_delay $dly -path_group $name -group_path_count 1] {
        set s [format "%.6f" [get_property $pe slack]]
      }
      lappend row $s
    }
    puts $fh "@@CLOCK [join $row " "]"
  }
  set all ""
  foreach {dly tag} {max setup min hold} {
    set t [sta_json_paths_text $dly $n $io]
    puts $fh "@@PATHS $tag"
    puts $fh $t
    puts $fh "@@END"
    append all $t
  }
  catch { sta_json_coords $fh $all }
}
