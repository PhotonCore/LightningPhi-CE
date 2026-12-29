// 丢钟场景：clk_ref 与 clk_bk 各自独立的时钟，clk_ref 可以在任意时刻停住（停在当前电平）/ 再起振。
// stim 每行 "t_ns rst_n run abort mask ref_on"（十进制，t_ns 为绝对时刻，递增）：在该时刻把输入置成给定值（ref_on = 0 停 clk_ref，1 起振）。
// 输出（+out=）每行 "t_ps en bleed_rel up_ok idle clk_lost bk_done"：任一输出变化时记一行（连同 ref_on 变化的时刻，用 en = -1 标记："t_ps -1 ref_on"）。
`timescale 1ns/1ps
`ifndef ORDER_HEX
`define ORDER_HEX 64'h0
`endif
module tb_loss;
    parameter N = 16;
    parameter D = 2;
    parameter DIV = 4;
    parameter DIV_BK = 8;
    parameter LOSS_CYC = 32;
    parameter BK_LEAD = 4;
    parameter real REFP = 10.0;      // clk_ref 周期 ns
    parameter real BKP = 5.0;        // clk_bk 周期 ns
    parameter CW = (N > 1) ? $clog2(N) : 1;
    parameter [N*CW-1:0] ORDER = `ORDER_HEX;
    reg clk_ref = 0, clk_bk = 0, ref_on = 1;
    reg rst_n_a = 0, run_a = 0, abort_a = 0;
    reg [N-1:0] mask_a = 0;
    wire [N-1:0] en;
    wire bleed_rel, up_ok, idle, clk_lost, bk_done;
`ifdef GATE
    stagger_seq_cfg dut (.clk_ref(clk_ref), .clk_bk(clk_bk), .clk_lost(clk_lost), .bk_done(bk_done), .rst_n_a(rst_n_a), .run_a(run_a), .abort_a(abort_a), .mask_a(mask_a),
                         .en(en), .bleed_rel(bleed_rel), .up_ok(up_ok), .idle(idle));
`else
    stagger_seq #(.N(N), .D(D), .DIV(DIV), .DIV_BK(DIV_BK), .LOSS_CYC(LOSS_CYC), .BK_LEAD(BK_LEAD), .ORDER(ORDER)) dut (
        .clk_ref(clk_ref), .clk_bk(clk_bk), .rst_n_a(rst_n_a), .run_a(run_a), .abort_a(abort_a), .mask_a(mask_a),
        .en(en), .bleed_rel(bleed_rel), .up_ok(up_ok), .idle(idle), .clk_lost(clk_lost), .bk_done(bk_done));
`endif
    always begin #(REFP/2.0); if (ref_on) clk_ref = ~clk_ref; end
    always #(BKP/2.0) clk_bk = ~clk_bk;
    integer fi, fo, r, v_t, v_rst, v_run, v_abort, v_mask, v_ref;
    reg [1023:0] fin, fout;
    integer fo_open = 0;
    always @(en or bleed_rel or up_ok or idle or clk_lost or bk_done)
        if (fo_open) $fdisplay(fo, "%0d %0d %0d %0d %0d %0d %0d", $rtoi($realtime * 1000.0), en, bleed_rel, up_ok, idle, clk_lost, bk_done);
    initial begin
        if (!$value$plusargs("stim=%s", fin) || !$value$plusargs("out=%s", fout)) begin $display("need +stim= +out="); $finish; end
        fi = $fopen(fin, "r"); fo = $fopen(fout, "w"); fo_open = 1;
        $fdisplay(fo, "0 %0d %0d %0d %0d %0d %0d", en, bleed_rel, up_ok, idle, clk_lost, bk_done);
        r = $fscanf(fi, "%d %d %d %d %d %d\n", v_t, v_rst, v_run, v_abort, v_mask, v_ref);
        while (r == 6) begin
            #(v_t - $realtime);
            rst_n_a = v_rst[0]; run_a = v_run[0]; abort_a = v_abort[0]; mask_a = v_mask[N-1:0];
            if (ref_on != v_ref[0]) begin ref_on = v_ref[0]; $fdisplay(fo, "%0d -1 %0d", $rtoi($realtime * 1000.0), ref_on); end
            r = $fscanf(fi, "%d %d %d %d %d %d\n", v_t, v_rst, v_run, v_abort, v_mask, v_ref);
        end
        $fclose(fo); $finish;
    end
endmodule
