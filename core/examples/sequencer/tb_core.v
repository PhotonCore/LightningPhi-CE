// stagger_core 逐 tick 对拍：stim 每行 "run abort mask"（十进制），每个 clk 周期一行，ce = 1。输出每行 "en bleed_rel up_ok idle state"。
`timescale 1ns/1ps
module tb_core;
    parameter N = 16;
    parameter D = 2;
    reg clk = 0;
    reg rst_n = 0;
    reg run = 0, abort_i = 0;
    reg [N-1:0] mask = 0;
    wire [N-1:0] en;
    wire bleed_rel, up_ok, idle;
    stagger_core #(.N(N), .D(D)) dut (.clk(clk), .rst_n(rst_n), .ce(1'b1), .run(run), .abort_i(abort_i), .mask(mask),
                                       .en(en), .bleed_rel(bleed_rel), .up_ok(up_ok), .idle(idle));
    always #5 clk = ~clk;
    integer fi, fo, r, v_run, v_abort, v_mask;
    reg [1023:0] fin, fout;
    initial begin
        if (!$value$plusargs("stim=%s", fin) || !$value$plusargs("out=%s", fout)) begin $display("need +stim= +out="); $finish; end
        fi = $fopen(fin, "r"); fo = $fopen(fout, "w");
        #12 rst_n = 1;
        r = $fscanf(fi, "%d %d %d\n", v_run, v_abort, v_mask);
        while (r == 3) begin
            @(negedge clk);
            run = v_run[0]; abort_i = v_abort[0]; mask = v_mask[N-1:0];
            @(posedge clk); #1;
            $fdisplay(fo, "%0d %0d %0d %0d %0d", en, bleed_rel, up_ok, idle, dut.state);
            r = $fscanf(fi, "%d %d %d\n", v_run, v_abort, v_mask);
        end
        $fclose(fo); $finish;
    end
endmodule
