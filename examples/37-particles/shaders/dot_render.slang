// A replacement render stage: every live particle is a single bright dot (one pixel, depth tested), colored by its age. `main` splats into the
// accumulation buffer and `resolve` applies it to the scene (the same two entries the built-in render stage has).
import nova.particledata;
ConstantBuffer<ParticleParams> p : register(b0);

[shader("compute")]
[numthreads(64, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.count)
        return;
    RWStructuredBuffer<Particle> particles = p.particles;
    Particle q = particles[id.x];
    if (q.posAge.w >= q.velLife.w)
        return;
    ParticleSettings s = p.settings[0];
    FrameData f = p.frame[0];
    float4 clip = mul(f.viewProj, float4(q.posAge.xyz, 1));
    if (clip.w < 0.05)
        return;
    int2 pix = int2((clip.xy / clip.w * float2(0.5, -0.5) + 0.5) * float2(p.size));
    if (pix.x < 0 || pix.y < 0 || pix.x >= int(p.size.x) || pix.y >= int(p.size.y))
        return;
    Texture2D<float> depthTex = p.linearDepth;
    float scene = depthTex.Load(int3(pix, 0));
    if (scene > 0.0 && scene < clip.w)
        return;
    float t = q.posAge.w / q.velLife.w;
    float3 color = lerp(s.colorStart.rgb, s.colorEnd.rgb, t) * exposureOf(p, f);
    RWStructuredBuffer<uint> accum = p.accum;
    uint o = (uint(pix.y) * p.size.x + uint(pix.x)) * 4u;
    InterlockedAdd(accum[o + 0], uint(color.r * kAccumScale));
    InterlockedAdd(accum[o + 1], uint(color.g * kAccumScale));
    InterlockedAdd(accum[o + 2], uint(color.b * kAccumScale));
    InterlockedAdd(accum[o + 3], uint(0.3 * kAccumScale));
}

[shader("compute")]
[numthreads(8, 8, 1)]
void resolve(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> inputTex = p.input;
    float4 color = inputTex.Load(int3(id.xy, 0));
    RWStructuredBuffer<uint> accum = p.accum;
    uint o = (id.y * p.size.x + id.x) * 4u;
    uint4 a = uint4(accum[o], accum[o + 1], accum[o + 2], accum[o + 3]);
    if (any(a != 0u))
    {
        float depth = float(a.w) / kAccumScale;
        float t = exp(-depth);
        color.rgb = color.rgb * t + float3(a.rgb) / kAccumScale;
        accum[o] = 0u; accum[o + 1] = 0u; accum[o + 2] = 0u; accum[o + 3] = 0u;
    }
    p.output[id.xy] = color;
}
