// Composes the application's user interface layer over the tone mapped scene (the scene alone is the "HUD-less" image that frame
// generation interpolates). The UI texture is rgba8unorm, sRGB encoded, straight (non-premultiplied) alpha.
// output 0: SDR sRGB image, 1: scRGB (linear Rec.709, 1.0 = 80 nit; the UI is linearised and scaled to the paper white),
// 3: SDR sRGB image with linear-light mixing, 2: HDR10 (the scene holds PQ code values of Rec.2020; both are decoded to nits, blended in linear light, and encoded again: UI white = paper white).
import nova.common;
import nova.hdr;

struct Params
{
    DescriptorHandle<Texture2D<float4>> scene;
    DescriptorHandle<Texture2D<float4>> ui;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    uint outputMode;
    float paperWhiteNits;
};
ConstantBuffer<Params> p : register(b0);

[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (any(id.xy >= p.size)) return;
    float4 base = p.scene[id.xy];
    float4 ui = p.ui[id.xy];
    // A transparent layer must not re-encode the scene (in particular PQ black).
    if (ui.a == 0.0)
    {
        p.output[id.xy] = float4(base.rgb, 1.0);
        return;
    }
    // Mode 3: sRGB storage with linear-light blending. Preserve exact endpoints.
    if (p.outputMode == 3)
    {
        float3 color = ui.rgb;
        if (ui.a < 1.0)
            color = linearToSrgb(lerp(srgbToLinear(base.rgb), srgbToLinear(ui.rgb), ui.a));
        p.output[id.xy] = float4(round(saturate(color) * 255.0) / 255.0, 1.0);
        return;
    }
    float3 rgb = ui.rgb;
    if (p.outputMode == 1) rgb = srgbToLinear(rgb) * (p.paperWhiteNits / 80.0);
    if (p.outputMode == 2)
    {
        float3 sceneNits = pqDecode(base.rgb);
        float3 uiNits = rec709ToRec2020(srgbToLinear(rgb) * p.paperWhiteNits);
        p.output[id.xy] = float4(pqEncode(lerp(sceneNits, uiNits, ui.a)), 1.0);
        return;
    }
    float3 mixed = lerp(base.rgb, rgb, ui.a);
    if (p.outputMode == 0) mixed = round(saturate(mixed) * 255.0) / 255.0;
    p.output[id.xy] = float4(mixed, 1.0);
}
