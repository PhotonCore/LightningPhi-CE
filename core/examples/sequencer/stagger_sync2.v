// 2 级同步器（异步入口 d_a -> clk_ref 域）；rst_n 为同步释放后的复位
module stagger_sync2 #(parameter W = 1) (
    input  wire         clk,
    input  wire         rst_n,
    input  wire [W-1:0] d_a,
    output wire [W-1:0] q
);
    reg [W-1:0] s1, s2;
    always @(posedge clk or negedge rst_n)
        if (!rst_n) begin s1 <= {W{1'b0}}; s2 <= {W{1'b0}}; end
        else        begin s1 <= d_a;       s2 <= s1;        end
    assign q = s2;
endmodule
