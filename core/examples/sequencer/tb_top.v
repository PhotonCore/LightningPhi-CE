// stagger_seq（含同步器 / tick 分频 / 通道顺序）对拍：stim 每行 "off rst_n run abort mask"（十进制），每个 clk_ref 周期一行；
// off = 下降沿后输入翻转的时刻（ns，周期 10 ns，取 1…3，即输入落在两个上升沿之间、与时钟沿异步错开）。输出每行 "en bleed_rel up_ok idle lost_or_done"，在对应时钟沿后 1 ns 采样。
`timescale 1ns/1ps
`ifndef ORDER_HEX
`define ORDER_HEX 64'h0
`endif
module tb_top;
    parameter N = 16;
    parameter D = 2;
    parameter DIV = 4;
    parameter DIV_BK = 8;
    parameter LOSS_CYC = 32;
    parameter BK_LEAD = 4;
    parameter real BKP = 5.0;        // clk_bk 周期（ns）：clk_ref 周期 10 ns，tick = DIV × 10 ns
    parameter CW = (N > 1) ? $clog2(N) : 1;
    parameter [N*CW-1:0] ORDER = `ORDER_HEX;
    reg clk = 0, clk_bk = 0;
    reg rst_n_a = 0, run_a = 0, abort_a = 0;
    reg [N-1:0] mask_a = 0;
    wire [N-1:0] en;
    wire bleed_rel, up_ok, idle, clk_lost, bk_done;
`ifdef GATE
    stagger_seq_cfg dut (.clk_ref(clk), .clk_bk(clk_bk), .clk_lost(clk_lost), .bk_done(bk_done), .rst_n_a(rst_n_a), .run_a(run_a), .abort_a(abort_a), .mask_a(mask_a),
                         .en(en), .bleed_rel(bleed_rel), .up_ok(up_ok), .idle(idle));
`else
    stagger_seq #(.N(N), .D(D), .DIV(DIV), .DIV_BK(DIV_BK), .LOSS_CYC(LOSS_CYC), .BK_LEAD(BK_LEAD), .ORDER(ORDER)) dut (.clk_ref(clk), .clk_bk(clk_bk), .clk_lost(clk_lost), .bk_done(bk_done), .rst_n_a(rst_n_a), .run_a(run_a), .abort_a(abort_a), .mask_a(mask_a),
                                                                      .en(en), .bleed_rel(bleed_rel), .up_ok(up_ok), .idle(idle));
`endif
    always #5 clk = ~clk;
    always #(BKP/2.0) clk_bk = ~clk_bk;
    integer fi, fo, r, v_off, v_rst, v_run, v_abort, v_mask;
    reg [1023:0] fin, fout, fvcd;
    initial begin
        if (!$value$plusargs("stim=%s", fin) || !$value$plusargs("out=%s", fout)) begin $display("need +stim= +out="); $finish; end
        fi = $fopen(fin, "r"); fo = $fopen(fout, "w");
        if ($value$plusargs("vcd=%s", fvcd)) begin $dumpfile(fvcd); $dumpvars(0, tb_top); end  // 可选：给波形查看器
        r = $fscanf(fi, "%d %d %d %d %d\n", v_off, v_rst, v_run, v_abort, v_mask);

        while (r == 5) begin
            @(negedge clk);
            #(v_off) rst_n_a = v_rst[0]; run_a = v_run[0]; abort_a = v_abort[0]; mask_a = v_mask[N-1:0];
            @(posedge clk); #1;
            $fdisplay(fo, "%0d %0d %0d %0d %0d", en, bleed_rel, up_ok, idle, clk_lost | bk_done);
            r = $fscanf(fi, "%d %d %d %d %d\n", v_off, v_rst, v_run, v_abort, v_mask);
        end
        $fclose(fo); $finish;
    end
endmodule
