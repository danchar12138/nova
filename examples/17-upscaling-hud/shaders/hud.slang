// Paints a small heads-up display into an rgba8unorm texture: sRGB colours with straight alpha, transparent where nothing is drawn.
// A panel with a border, a bar graph that scrolls with the frame number, a crosshair and a seven segment frame counter.
struct Params
{
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    uint frame;
};
ConstantBuffer<Params> p : register(b0);

// Seven segment digit: segments a..g as bits 0..6.
static const uint kDigits[10] = { 0x3F, 0x06, 0x5B, 0x4F, 0x66, 0x6D, 0x7D, 0x07, 0x7F, 0x6F };

bool box(float2 q, float2 lo, float2 hi) { return all(q >= lo) && all(q < hi); }

bool segment(uint mask, float2 q)   // q in digit cells: x 0..4, y 0..8
{
    if ((mask & 1) != 0 && box(q, float2(1, 0), float2(3, 1))) return true;     // a (top)
    if ((mask & 2) != 0 && box(q, float2(3, 1), float2(4, 4))) return true;     // b
    if ((mask & 4) != 0 && box(q, float2(3, 4), float2(4, 7))) return true;     // c
    if ((mask & 8) != 0 && box(q, float2(1, 7), float2(3, 8))) return true;     // d (bottom)
    if ((mask & 16) != 0 && box(q, float2(0, 4), float2(1, 7))) return true;    // e
    if ((mask & 32) != 0 && box(q, float2(0, 1), float2(1, 4))) return true;    // f
    if ((mask & 64) != 0 && box(q, float2(1, 3.5), float2(3, 4.5))) return true;// g
    return false;
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size)) return;
    float2 px = float2(id.xy);
    float4 color = float4(0, 0, 0, 0);

    // Panel in the top left corner.
    float2 panelLo = float2(24, 24), panelHi = float2(344, 144);
    if (box(px, panelLo, panelHi))
    {
        color = float4(0.04, 0.06, 0.10, 0.55);
        bool border = !box(px, panelLo + 2, panelHi - 2);
        if (border) color = float4(0.55, 0.85, 1.0, 0.95);

        // Bar graph: 40 bars of width 6 with heights from a hash of (bar index + frame / 4).
        float2 g = px - float2(40, 40);
        if (box(g, float2(0, 0), float2(240, 40)))
        {
            uint bar = uint(g.x) / 6;
            uint h = (bar + p.frame / 4) * 2654435761u;
            float height = 6.0 + float((h >> 16) % 30);
            if (g.x - float(bar) * 6.0 < 5.0 && (40.0 - g.y) <= height) color = float4(0.35, 1.0, 0.55, 1.0);
        }

        // Seven segment frame counter (4 digits, cell size 4 px).
        float2 d = (px - float2(40, 92)) / 4.0;
        if (d.y >= 0 && d.y < 8 && d.x >= 0 && d.x < 4 * 5.0)
        {
            uint index = uint(d.x) / 5;
            float2 cell = float2(d.x - float(index) * 5.0, d.y);
            uint value = p.frame;
            for (uint i = 0; i < 3 - index; ++i) value /= 10;
            if (segment(kDigits[value % 10], cell)) color = float4(1.0, 0.8, 0.3, 1.0);
        }
    }

    // Crosshair in the middle of the screen.
    float2 c = px - float2(p.size) * 0.5;
    if ((abs(c.x) < 1.5 && abs(c.y) > 6 && abs(c.y) < 16) || (abs(c.y) < 1.5 && abs(c.x) > 6 && abs(c.x) < 16))
        color = float4(1, 1, 1, 0.9);

    p.output[id.xy] = color;
}
