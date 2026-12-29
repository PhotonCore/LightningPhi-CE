// 最高位 one-hot：x 非空时 y = x 的最高置位位（后进先出的“下一个关断通道”），否则 0。
module stagger_hi #(parameter N = 16) (
    input  wire [N-1:0] x,
    output reg  [N-1:0] y
);
    integer i;
    reg found;
    always @* begin
        y = {N{1'b0}};
        found = 1'b0;
        for (i = N - 1; i >= 0; i = i - 1)
            if (x[i] && !found) begin y[i] = 1'b1; found = 1'b1; end
    end
endmodule
