// 丢钟监测 + 备用时钟 abort 引擎。整个模块在独立的备用时钟 clk_bk 域，不依赖 clk_ref。
//   监测：clk_ref 域每个 tick 翻转一次的 tg_a 经 2 级同步器进来，连续 LOSS_CYC 个 clk_bk 周期没有翻转 = clk_ref 丢失。
//   接管：丢失后把序列机的输出（en_a / bleed_a，clk_ref 已停所以是静态的）抓成快照，输出由顶层改为“快照 AND-OR 清除”：
//         先接通泄放（bleed_bk 清零），等 BK_LEAD 个备用 tick，再按后进先出每个备用 tick 关一个通道，最后一个通道关断后再等 1 个 tick 置 done。
//   不含任何“同时清零”：en_bk 每个 tick 只落一位，bleed_bk 先于第一个关断 (BK_LEAD + 1) 个 tick 落下。
//   lost / done 是粘住的，只有 rst_n_a（上电 / 1.2 V 监控；此时输出已经全部安全）能清除。
//   通道向量按“序列位置”（ORDER 映射之前），与 stagger_core 的 en 同口径。
module stagger_bk #(
    parameter N = 16,
    parameter DIV_BK = 8,       // 每个备用 tick 的 clk_bk 周期数（>= 1）
    parameter LOSS_CYC = 32,    // 无翻转超过这么多个 clk_bk 周期即判丢失（>= 4）
    parameter BK_LEAD = 4       // 泄放接通到第一个关断的备用 tick 数（实际 BK_LEAD + 1）
) (
    input  wire         clk_bk,
    input  wire         rst_n_a,    // 异步入口，低有效，异步置位同步释放
    input  wire         tg_a,       // clk_ref 域的存活翻转（异步入口）
    input  wire [N-1:0] en_a,       // 序列机 en（clk_ref 域寄存器；丢失判定时已静止）
    input  wire         bleed_a,    // 序列机 bleed_rel
    output reg          lost,       // 1 = 已判 clk_ref 丢失（顶层据此屏蔽序列机输出）
    output reg  [N-1:0] en_bk,      // 备用侧的使能（丢失前恒 0；丢失时 = 快照，之后逐位清零）
    output reg          bleed_bk,   // 备用侧的 bleed_rel（丢失前恒 0；快照后清零 = 泄放接通）
    output reg          done        // 备用 abort 完成
);
    reg q1, q2;
    always @(posedge clk_bk or negedge rst_n_a)
        if (!rst_n_a) begin q1 <= 1'b0; q2 <= 1'b0; end
        else          begin q1 <= 1'b1; q2 <= q1;   end
    wire rst_n = q2;

    reg [2:0]    tg_s;
    reg [N-1:0]  en_s1, en_s2;
    reg          b_s1, b_s2;
    always @(posedge clk_bk or negedge rst_n)
        if (!rst_n) begin tg_s <= 3'b000; en_s1 <= {N{1'b0}}; en_s2 <= {N{1'b0}}; b_s1 <= 1'b0; b_s2 <= 1'b0; end
        else begin
            tg_s <= {tg_s[1:0], tg_a};
            en_s1 <= en_a; en_s2 <= en_s1;
            b_s1 <= bleed_a; b_s2 <= b_s1;
        end

    localparam MW = $clog2(LOSS_CYC + 1);
    localparam [MW-1:0] LOSS = LOSS_CYC;
    reg [MW-1:0] mcnt;
    wire         tg_edge = tg_s[2] ^ tg_s[1];
    wire         det = (mcnt == LOSS);
    always @(posedge clk_bk or negedge rst_n)
        if (!rst_n) mcnt <= {MW{1'b0}};
        else if (tg_edge) mcnt <= {MW{1'b0}};
        else if (!det) mcnt <= mcnt + 1'b1;

    localparam BW = (DIV_BK > 1) ? $clog2(DIV_BK) : 1;
    localparam KW = (BK_LEAD > 1) ? $clog2(BK_LEAD) : 1;
    localparam integer BL = DIV_BK - 1;
    localparam integer KL = BK_LEAD - 1;
    localparam [BW-1:0] BLAST = BL[BW-1:0];
    localparam [KW-1:0] KLAST = KL[KW-1:0];
    localparam B_WAIT = 3'd0, B_ARM = 3'd1, B_LEAD = 3'd2, B_DN = 3'd3, B_DONE = 3'd4;
    reg [2:0]    st;
    reg [BW-1:0] bt;
    reg [KW-1:0] kc;
    wire         bce = (bt == BLAST);
    wire [N-1:0] top;
    stagger_hi #(.N(N)) u_hi (.x(en_bk), .y(top));

    always @(posedge clk_bk or negedge rst_n)
        if (!rst_n) begin
            st <= B_WAIT; lost <= 1'b0; en_bk <= {N{1'b0}}; bleed_bk <= 1'b0; done <= 1'b0;
            bt <= {BW{1'b0}}; kc <= {KW{1'b0}};
        end else begin
            case (st)
            B_WAIT:
                if (det) begin en_bk <= en_s2; bleed_bk <= b_s2; st <= B_ARM; end
            B_ARM: begin
                lost <= 1'b1; bleed_bk <= 1'b0; bt <= {BW{1'b0}}; kc <= {KW{1'b0}}; st <= B_LEAD;
            end
            B_LEAD: begin
                bt <= bce ? {BW{1'b0}} : bt + 1'b1;
                if (bce) begin
                    if (kc == KLAST) begin st <= B_DN; kc <= {KW{1'b0}}; end
                    else kc <= kc + 1'b1;
                end
            end
            B_DN: begin
                bt <= bce ? {BW{1'b0}} : bt + 1'b1;
                if (bce) begin
                    if (en_bk == {N{1'b0}}) begin st <= B_DONE; done <= 1'b1; end
                    else en_bk <= en_bk & ~top;
                end
            end
            default: ;
            endcase
        end
endmodule
