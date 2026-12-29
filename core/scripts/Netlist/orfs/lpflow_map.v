// ORFS sky130hd 平台把 lpflow_* 列为 DONT_USE（多电源域单元，部分带 KAPWR 引脚，PDN 不接）。
// synth.py 给 ABC 的 liberty 没滤掉它们，映射网表里有 ~9 万个。这里按 liberty 的功能一一换成同功能的
// 常规单元（prep.tcl 里 techmap 用；功能等价由 test/Netlist/orfs_design.py 对照 liberty 逐真值表验证）。
module \sky130_fd_sc_hd__lpflow_clkbufkapwr_1 (A, X);
  input A; output X;
  sky130_fd_sc_hd__buf_1 _TECHMAP_REPLACE_ (.A(A), .X(X));
endmodule

module \sky130_fd_sc_hd__lpflow_clkinvkapwr_1 (A, Y);
  input A; output Y;
  sky130_fd_sc_hd__inv_1 _TECHMAP_REPLACE_ (.A(A), .Y(Y));
endmodule

// X = A & !SLEEP
module \sky130_fd_sc_hd__lpflow_isobufsrc_1 (A, SLEEP, X);
  input A, SLEEP; output X;
  sky130_fd_sc_hd__and2b_1 _TECHMAP_REPLACE_ (.A_N(SLEEP), .B(A), .X(X));
endmodule

// X = SLEEP_B & A
module \sky130_fd_sc_hd__lpflow_inputiso0n_1 (A, SLEEP_B, X);
  input A, SLEEP_B; output X;
  sky130_fd_sc_hd__and2_1 _TECHMAP_REPLACE_ (.A(A), .B(SLEEP_B), .X(X));
endmodule

// X = A | SLEEP
module \sky130_fd_sc_hd__lpflow_inputiso1p_1 (A, SLEEP, X);
  input A, SLEEP; output X;
  sky130_fd_sc_hd__or2_1 _TECHMAP_REPLACE_ (.A(A), .B(SLEEP), .X(X));
endmodule
