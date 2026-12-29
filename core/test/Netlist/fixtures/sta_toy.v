module top(input clk, input a, input b, output y);
  wire n1, n2, q1, q2;
  sky130_fd_sc_hd__nand2_1 u1(.A(a), .B(b), .Y(n1));
  sky130_fd_sc_hd__dfxtp_1 r1(.CLK(clk), .D(n1), .Q(q1));
  sky130_fd_sc_hd__xor2_1 u2(.A(q1), .B(a), .X(n2));
  sky130_fd_sc_hd__dfxtp_1 r2(.CLK(clk), .D(n2), .Q(q2));
  sky130_fd_sc_hd__buf_1 u3(.A(q2), .X(y));
endmodule
