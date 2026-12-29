// stagger_bk 逐 clk_bk 周期对拍：stim 每行 "off rst_n tg en bleed"（十进制），每个 clk_bk 周期一行；off = 下降沿后输入翻转的时刻（ns，1…2，落在两个上升沿之间）。
// 输出每行 "lost en_bk bleed_bk done"，在对应时钟沿后 0.1 ns 采样。
`timescale 1ns/1ps
module tb_bk;
    parameter N = 16;
    parameter DIV_BK = 8;
    parameter LOSS_CYC = 32;
    parameter BK_LEAD = 4;
    reg clk = 0;
    reg rst_n_a = 0, tg = 0, bleed = 0;
    reg [N-1:0] en = 0;
    wire lost, bleed_bk, done;
    wire [N-1:0] en_bk;
    stagger_bk #(.N(N), .DIV_BK(DIV_BK), .LOSS_CYC(LOSS_CYC), .BK_LEAD(BK_LEAD)) dut (
        .clk_bk(clk), .rst_n_a(rst_n_a), .tg_a(tg), .en_a(en), .bleed_a(bleed), .lost(lost), .en_bk(en_bk), .bleed_bk(bleed_bk), .done(done));
    always #5 clk = ~clk;
    integer fi, fo, r, v_off, v_rst, v_tg, v_en, v_bleed;
    reg [1023:0] fin, fout;
    initial begin
        if (!$value$plusargs("stim=%s", fin) || !$value$plusargs("out=%s", fout)) begin $display("need +stim= +out="); $finish; end
        fi = $fopen(fin, "r"); fo = $fopen(fout, "w");
        r = $fscanf(fi, "%d %d %d %d %d\n", v_off, v_rst, v_tg, v_en, v_bleed);
        while (r == 5) begin
            @(negedge clk);
            #(v_off) rst_n_a = v_rst[0]; tg = v_tg[0]; en = v_en[N-1:0]; bleed = v_bleed[0];
            @(posedge clk); #0.1;
            $fdisplay(fo, "%0d %0d %0d %0d", lost, en_bk, bleed_bk, done);
            r = $fscanf(fi, "%d %d %d %d %d\n", v_off, v_rst, v_tg, v_en, v_bleed);
        end
        $fclose(fo); $finish;
    end
endmodule
