// 序列机核心：通道已按“序列顺序”排好（第 i 位 = 序列里第 i 个通道），顺序映射在顶层做。run / abort_i / mask 已同步到 clk，ce = tick。
module stagger_core #(
    parameter N = 16,
    parameter D = 2            // 错开 tick 数，1 / 2 / 4（取模用低位）
) (
    input  wire         clk,
    input  wire         rst_n,
    input  wire         ce,
    input  wire         run,
    input  wire         abort_i,
    input  wire [N-1:0] mask,
    output reg  [N-1:0] en,
    output reg          bleed_rel,   // 1 = 泄放释放（en_bleed = ~bleed_rel）
    output reg          up_ok,
    output wire         idle
);
    localparam W = $clog2(N * D + 1) + 1;
    localparam S_IDLE = 3'd0, S_UP = 3'd1, S_ON = 3'd2, S_PRE = 3'd3, S_DN = 3'd4, S_TAIL = 3'd5;
    localparam [W-1:0] BLEED_AFTER = 3;    // UP：en_bleed 在第一个使能后第 3 tick 释放（R3 要求 >= 2）
    localparam [W-1:0] BLEED_BEFORE = 2;   // PRE：en_bleed 置高后再等 2 tick 进入 DN（R4 要求 >= 1）

    reg [2:0]   state;
    reg [W-1:0] cnt;
    reg [N-1:0] mask_q;
    reg         fast;                      // abort_i：D_ABORT = 1 tick，粘住直到回 IDLE

    assign idle = (state == S_IDLE);

    function [N-1:0] lowest(input [N-1:0] x);
        lowest = x & (~x + 1'b1);
    endfunction

    function [W-1:0] popcount(input [N-1:0] x);
        integer i;
        begin
            popcount = {W{1'b0}};
            for (i = 0; i < N; i = i + 1) popcount = popcount + {{(W-1){1'b0}}, x[i]};
        end
    endfunction

    wire [W-1:0] len    = popcount(mask_q);
    localparam integer DI = D;
    wire [W-1:0] DW = DI[W-1:0];
    wire [W-1:0] full   = len * DW;
    wire [W-1:0] th     = (full > BLEED_AFTER) ? full : BLEED_AFTER;   // max(n*D, 3)
    wire [W-1:0] cnt_n  = cnt + 1'b1;
    wire         stop   = abort_i | ~run;
    wire         fast_n = fast | abort_i;
    wire [N-1:0] pending = mask_q & ~en;
    wire         slot   = (D == 1) ? 1'b1 : (D == 2) ? (cnt_n[0] == 1'b0) : (cnt_n[1:0] == 2'b00);
    wire         off_slot = fast_n | slot;
    wire [N-1:0] top;
    stagger_hi #(.N(N)) u_hi (.x(en), .y(top));
    wire         last_off = ((en & ~top) == {N{1'b0}});

    always @(posedge clk or negedge rst_n) begin
        if (!rst_n) begin
            state <= S_IDLE; cnt <= {W{1'b0}}; mask_q <= {N{1'b0}}; fast <= 1'b0;
            en <= {N{1'b0}}; bleed_rel <= 1'b0; up_ok <= 1'b0;
        end else if (ce) begin
            case (state)
            S_IDLE:
                if (run && !abort_i && (mask != {N{1'b0}})) begin
                    mask_q <= mask; state <= S_UP; cnt <= {W{1'b0}}; fast <= 1'b0;
                    en <= lowest(mask);
                end
            S_UP:
                if (stop) begin
                    state <= S_PRE; cnt <= {{(W-1){1'b0}}, 1'b1}; bleed_rel <= 1'b0; up_ok <= 1'b0; fast <= abort_i;
                end else begin
                    cnt <= cnt_n;
                    if (slot && pending != {N{1'b0}}) en <= en | lowest(pending);
                    if (cnt_n == BLEED_AFTER) bleed_rel <= 1'b1;
                    if (cnt_n >= th) begin state <= S_ON; up_ok <= 1'b1; end
                end
            S_ON:
                if (stop) begin
                    state <= S_PRE; cnt <= {{(W-1){1'b0}}, 1'b1}; bleed_rel <= 1'b0; up_ok <= 1'b0; fast <= abort_i;
                end
            S_PRE: begin
                fast <= fast_n;
                if (cnt_n > BLEED_BEFORE) begin
                    cnt <= {W{1'b0}}; state <= S_DN; en <= en & ~top;
                    if (last_off) state <= S_TAIL;
                end else cnt <= cnt_n;
            end
            S_DN: begin
                fast <= fast_n;
                cnt <= cnt_n;
                if (off_slot) begin
                    en <= en & ~top;
                    if (last_off) begin state <= S_TAIL; cnt <= {W{1'b0}}; end
                end
            end
            S_TAIL: state <= S_IDLE;
            default: state <= S_IDLE;
            endcase
        end
    end
endmodule
