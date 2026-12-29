// 错开序列发生器 RTL。行为参照 seq_model.py 的 Sequencer（周期精确）。
// 时钟 / 复位约定：序列机在单一 clk_ref 域，上升沿；丢钟监测与备用 abort（stagger_bk）在独立的 clk_bk 域，二者只在 tg / en / bleed 单向交叉（clk_ref -> clk_bk）并在输出处汇合；所有状态寄存器异步低有效复位（复位值全为 0），复位由 rst_n_a 经 2 级同步器“异步置位、同步释放”后给出；
// en_bleed 以反相形式 bleed_rel 存储与输出（0 = 泄放接通），所以复位值与 1.2 V 域掉电后读到的 0 都对应“泄放接通”。
// 1 MHz 的 tick 由 clk_ref 的计数分频产生，作为时钟使能 ce，不产生派生时钟；序列机只在 ce 为 1 的那个 clk_ref 周期推进。

// 顶层：异步入口同步化、tick 分频、通道顺序映射。
//   DIV   clk_ref / 1 MHz（>= 2）
//   DIV_BK / LOSS_CYC / BK_LEAD  备用时钟侧的参数（见 stagger_bk.v）
//   ORDER 序列位置 i 的通道号 = ORDER[i*CW +: CW]（必须是 0…N-1 的排列；缺省恒等；需要别的上电顺序时只改这个参数）
module stagger_seq #(
    parameter N = 16,
    parameter D = 2,
    parameter DIV = 50,
    parameter DIV_BK = 8,
    parameter LOSS_CYC = 32,
    parameter BK_LEAD = 4,
    parameter CW = (N > 1) ? $clog2(N) : 1,
    parameter [N*CW-1:0] ORDER = ident(N, CW)
) (
    input  wire         clk_ref,
    input  wire         clk_bk,       // 独立的备用时钟（片上自由振荡器，不由 clk_ref 派生）：只用于丢钟监测与停钟后的备用 abort
    input  wire         rst_n_a,      // 异步入口（上电复位 / 监控）；断言时 en 同时清零，不是有序关断
    input  wire         run_a,        // 异步入口，电平
    input  wire         abort_a,      // 异步入口，电平；有效宽度 >= 2 个 clk_ref 周期
    input  wire [N-1:0] mask_a,       // 准静态配置，在 run_a 上升前稳定 >= 3 个 clk_ref 周期
    output wire [N-1:0] en,
    output wire         bleed_rel,    // 1 = 泄放释放，0 = 泄放接通（en_bleed = ~bleed_rel）
    output wire         up_ok,
    output wire         idle,
    output wire         clk_lost,     // 粘住：判定 clk_ref 丢失；只有 rst_n_a 能清除
    output wire         bk_done       // 备用 abort 完成（此时 en 全 0、bleed_rel = 0）
);
    function [N*CW-1:0] ident(input integer n, input integer cw);
        integer i;
        begin
            ident = {(N*CW){1'b0}};
            for (i = 0; i < n; i = i + 1) ident[i*cw +: CW] = i[CW-1:0];
        end
    endfunction

`ifndef SYNTHESIS
    integer ci, cj, oi;
    initial begin
        if (DIV < 2) begin $display("stagger_seq: DIV must be >= 2"); $finish; end
        if (D != 1 && D != 2 && D != 4) begin $display("stagger_seq: D must be 1, 2 or 4"); $finish; end
        for (ci = 0; ci < N; ci = ci + 1) begin
            oi = {{(32-CW){1'b0}}, ORDER[ci*CW +: CW]};
            if (oi >= N) begin $display("stagger_seq: ORDER entry %0d out of range", ci); $finish; end
            for (cj = ci + 1; cj < N; cj = cj + 1)
                if (ORDER[ci*CW +: CW] == ORDER[cj*CW +: CW]) begin $display("stagger_seq: ORDER is not a permutation"); $finish; end
        end
    end
`endif

    // 复位：异步置位、同步释放
    reg r1, r2;
    always @(posedge clk_ref or negedge rst_n_a)
        if (!rst_n_a) begin r1 <= 1'b0; r2 <= 1'b0; end
        else          begin r1 <= 1'b1; r2 <= r1;   end
    wire rst_n = r2;

    wire [1:0]   ra_s;
    wire [N-1:0] mask_s;
    stagger_sync2 #(.W(2))  u_sync_ctl  (.clk(clk_ref), .rst_n(rst_n), .d_a({run_a, abort_a}), .q(ra_s));
    stagger_sync2 #(.W(N))  u_sync_mask (.clk(clk_ref), .rst_n(rst_n), .d_a(mask_a), .q(mask_s));
    wire run_s = ra_s[1], abort_s = ra_s[0];

    // tick 分频；abort 锁存到下一个 tick（保证短于 1 tick 的 abort 不丢）
    localparam TW = $clog2(DIV);
    reg [TW-1:0] tcnt;
    reg          abort_l;
    localparam integer DL = DIV - 1;
    wire [TW-1:0] tlast = DL[TW-1:0];
    wire         ce = (tcnt == tlast);
    wire         abort_seen = abort_s | abort_l;
    always @(posedge clk_ref or negedge rst_n)
        if (!rst_n) begin tcnt <= {TW{1'b0}}; abort_l <= 1'b0; end
        else begin
            tcnt <= ce ? {TW{1'b0}} : tcnt + 1'b1;
            abort_l <= abort_seen & ~ce;
        end

    // 存活翻转：每个 tick 翻转一次，只受 rst_n 控制（丢钟后无翻转 = 备用侧判丢失）
    reg tg;
    always @(posedge clk_ref or negedge rst_n)
        if (!rst_n) tg <= 1'b0;
        else if (ce) tg <= ~tg;

    // 通道顺序映射
    wire [N-1:0] mask_o, en_c, en_o, en_bk;
    wire         bleed_c, bleed_bk, up_c, idle_c, lost;
    genvar g;
    generate
        for (g = 0; g < N; g = g + 1) begin : map
            assign mask_o[g] = mask_s[ORDER[g*CW +: CW]];
            assign en[ORDER[g*CW +: CW]] = en_o[g];
        end
    endgenerate

    stagger_core #(.N(N), .D(D)) u_core (
        .clk(clk_ref), .rst_n(rst_n), .ce(ce), .run(run_s), .abort_i(abort_seen), .mask(mask_o),
        .en(en_c), .bleed_rel(bleed_c), .up_ok(up_c), .idle(idle_c)
    );

    // 备用侧：丢钟后 en_bk / bleed_bk 接管输出。输出 = (序列机 AND NOT lost) OR 备用侧：快照时二者相等（OR 的一个输入稳定为 1，不产生毛刺），
    // lost 之后序列机输出被屏蔽，备用侧每个备用 tick 只落一位。丢失前 en_bk / bleed_bk 恒为 0，输出 = 序列机输出。
    stagger_bk #(.N(N), .DIV_BK(DIV_BK), .LOSS_CYC(LOSS_CYC), .BK_LEAD(BK_LEAD)) u_bk (
        .clk_bk(clk_bk), .rst_n_a(rst_n_a), .tg_a(tg), .en_a(en_c), .bleed_a(bleed_c),
        .lost(lost), .en_bk(en_bk), .bleed_bk(bleed_bk), .done(bk_done)
    );
    assign en_o      = (en_c & {N{~lost}}) | en_bk;
    assign bleed_rel = (bleed_c & ~lost) | bleed_bk;
    assign up_ok     = up_c & ~lost;
    assign idle      = (idle_c & ~lost) | bk_done;
    assign clk_lost  = lost;
endmodule
