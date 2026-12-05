// Draws the sky where nothing was drawn (reversed z depth == 0): sky view LUT, sun disc, moon and stars. Runs between the resolve and the
// forward pass, so transparent objects blend over the sky. Writes exposed radiance, like the resolve pass.
import nova.common;
import nova.atmosphere;

struct Params
{
    DescriptorHandle<StructuredBuffer<AtmosphereData>> atm;
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<Texture2D<float4>> depth;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<Texture2D<float4>> lutT;
    DescriptorHandle<Texture2D<float4>> skyView;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<SamplerState> samp;
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> depthTex = p.depth;
    if (depthTex.Load(int3(id.xy, 0)).r > 0.0)
        return;
    AtmosphereData a = p.atm[0];
    FrameData f = p.frame[0];
    float exposure = f.environment.z > 0.5 ? p.exposureState[0].x * f.environment.w : f.environment.w;
    float2 pixelNdc = (float2(id.xy) + 0.5) * f.screen.zw * float2(2, -2) + float2(-1, 1);
    float4 wp = mul(f.invViewProj, float4(pixelNdc, 0.001, 1.0));
    float3 V = normalize(wp.xyz / wp.w - f.cameraPosition.xyz);

    AtmoLuts luts;
    luts.transmittance = p.lutT;
    luts.multiScatter = p.lutT;
    luts.samp = p.samp;
    float viewHeight = observerRadius(a, f.cameraPosition.y);
    float3 P = float3(0, viewHeight, 0);
    float3 sky = skyViewLookup(p.skyView, p.samp, a, viewHeight, V);
    bool hitsGround = raySphereNearest(P, V, a.radii.x) >= 0.0;
    float3 tView = sampleTransmittance(luts, a, viewHeight, V.y);
    float3 extra = a.night.rgb;   // night sky glow
    float3 disc = float3(0, 0, 0);
    if (!hitsGround)
    {
        // Stars fade in when the sun is well below the horizon and out toward the horizon (they are seen through the atmosphere).
        float nightFade = saturate((0.05 - a.sun.y) / 0.2);
        nightFade *= nightFade;
        if (nightFade > 0.0 && a.moonE.w > 0.0)
            extra += starField(V, a.moonE.w) * tView * nightFade * smoothstep(0.0, 0.15, V.y);
        float cosSun = dot(V, a.sun.xyz);
        if (cosSun > a.sun.w)
        {
            float solid = 2.0 * kAtmPi * (1.0 - a.sun.w);
            float edge = saturate((cosSun - a.sun.w) / (0.3 * (1.0 - a.sun.w)));
            disc += a.sunE.rgb * tView / solid * edge;
        }
        if (a.moon.w < 1.0)
        {
            float cosMoon = dot(V, a.moon.xyz);
            if (cosMoon > a.moon.w)
            {
                float edge = saturate((cosMoon - a.moon.w) / (0.3 * (1.0 - a.moon.w)));
                disc += a.moonE.rgb * tView * edge;
            }
        }
    }
    // The disc is limited after exposure so the half float image (and the temporal filter) never sees an infinite value.
    float3 discExposed = min(disc * exposure, float3(a.sunE.w, a.sunE.w, a.sunE.w));
    p.output[id.xy] = float4((sky + extra) * exposure + discExposed, 1.0);
}
