// Particle render stage. Entry `main` splats every live particle into the accumulation buffer (additive, order independent: radiance and optical
// depth, depth tested against the scene with a soft fade); entry `resolve` applies it to the scene color (color * exp(-depth) + radiance) and clears
// the buffer for the next system. Replace this file (both entries) to draw particles differently, e.g. as another shape.
import nova.particledata;
ConstantBuffer<ParticleParams> p : register(b0);

void splat(uint2 pix, float3 color, float opticalDepth)
{
    RWStructuredBuffer<uint> accum = p.accum;
    uint o = (pix.y * p.size.x + pix.x) * 4u;
    InterlockedAdd(accum[o + 0], uint(color.r * kAccumScale + 0.5));
    InterlockedAdd(accum[o + 1], uint(color.g * kAccumScale + 0.5));
    InterlockedAdd(accum[o + 2], uint(color.b * kAccumScale + 0.5));
    InterlockedAdd(accum[o + 3], uint(opticalDepth * kAccumScale + 0.5));
}

/// Sprites whose radius (pixels) is above this are splatted by `splatBig` (a 64 thread group per particle) instead of by one thread of `main`; the CPU side
/// (particles.ts, BIG_SPLAT_RADIUS) only dispatches `splatBig` when `maxRadius` is above it. Keep both in step.
static const float kBigSplatRadius = 12.0;

/// One particle ready to be splatted: its screen footprint and the color it adds.
struct Splat
{
    float3 color;      // radiance of the particle (before opacity and exposure)
    float opacity;     // optical depth added at full weight
    float exposure;
    float2 center;     // pixels
    float2 stepVec;    // pixels between the sprites of a streak
    float clipW;       // view depth, meters
    float soft;        // soft fade distance, meters
    float effective;   // footprint radius, pixels
    float energy;      // weight of tiny particles that keep their energy
    int steps;         // sprites along the streak (1 for a round sprite)
};

/// Reads particle `index` and works out its footprint; false when it is dead, behind the camera or belongs to the other entry (`bigPass`: `splatBig` takes the sprites above kBigSplatRadius).
bool prepareSplat(uint index, bool bigPass, out Splat o)
{
    o = (Splat)0;
    RWStructuredBuffer<Particle> particles = p.particles;
    Particle q = particles[index];
    float life = q.velLife.w;
    if (q.posAge.w >= life)
        return false;
    ParticleSettings s = p.settings[0];
    FrameData f = p.frame[0];
    float4 clip = mul(f.viewProj, float4(q.posAge.xyz, 1));
    if (clip.w < 0.05)
        return false;
    float t = q.posAge.w / life;
    float2 screen = float2(p.size);
    float2 center = (clip.xy / clip.w * float2(0.5, -0.5) + 0.5) * screen;
    float size = lerp(s.sizeA.x, s.sizeA.y, t) * q.attr.x;
    float radiusPx = size * 0.5 * s.camera.y * screen.y * 0.5 / clip.w;
    float maxRadius = s.renderA.z;
    // A tiny particle keeps its energy: it is drawn with at least a pixel's footprint and its weight falls with the area ratio.
    float effective = clamp(radiusPx, 0.75, maxRadius);
    bool splitBig = maxRadius > kBigSplatRadius && s.misc.z <= 0.0;
    if ((splitBig && effective > kBigSplatRadius) != bigPass)
        return false;
    float4 c = lerp(s.colorStart, s.colorEnd, t);
    float fade = smoothstep(0.0, max(s.renderA.w, 1e-3), t);
    float opacity = c.a * fade;
    float3 color = c.rgb * s.renderA.y;
    if (s.misc.w > 0.5)
        color *= particleLight(p, f);
    float exposure = exposureOf(p, f);
    float energy = radiusPx < 0.75 ? (radiusPx * radiusPx) / (0.75 * 0.75) : 1.0;
    energy = max(energy, 0.02);
    int steps = 1;
    float2 stepVec = float2(0, 0);
    if (s.misc.z > 0.0)
    {
        // Streak: the segment from the particle back along its velocity (screen space line).
        float3 tail = q.posAge.xyz - q.velLife.xyz * s.misc.z;
        float4 clipTail = mul(f.viewProj, float4(tail, 1));
        if (clipTail.w > 0.05)
        {
            float2 tailPx = (clipTail.xy / clipTail.w * float2(0.5, -0.5) + 0.5) * screen;
            float2 d = tailPx - center;
            float len = length(d);
            steps = clamp(int(ceil(len)), 1, 64);
            stepVec = d / float(steps);
            energy /= float(max(1, steps / max(1, int(effective * 2.0))));
        }
    }
    o.color = color;
    o.opacity = opacity;
    o.exposure = exposure;
    o.center = center;
    o.stepVec = stepVec;
    o.clipW = clip.w;
    o.soft = max(s.renderA.x, 1e-3);
    o.effective = effective;
    o.energy = energy;
    o.steps = steps;
    return true;
}

/// Adds the contribution of the sprite at `cpos` to pixel `pix` (inside the target).
void splatPixel(Splat sp, Texture2D<float> depthTex, float2 cpos, int2 pix)
{
    float2 dd = float2(pix) + 0.5 - cpos;
    float dist = length(dd) / sp.effective;
    if (dist >= 1.0)
        return;
    float falloff = 1.0 - dist * dist;
    falloff *= falloff;
    float scene = depthTex.Load(int3(pix, 0));
    float visible = 1.0;
    if (scene > 0.0)
        visible = saturate((scene - sp.clipW) / sp.soft + 0.5) * step(sp.clipW, scene + sp.soft * 0.5);
    float w = falloff * visible * sp.energy;
    if (w <= 0.0)
        return;
    splat(uint2(pix), sp.color * (sp.opacity * w * sp.exposure), sp.opacity * w);
}

[shader("compute")]
[numthreads(64, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.count)
        return;
    Splat sp;
    if (!prepareSplat(id.x, false, sp))
        return;
    Texture2D<float> depthTex = p.linearDepth;
    int r = int(ceil(sp.effective));
    int2 size = int2(p.size);
    for (int sIdx = 0; sIdx < sp.steps; sIdx++)
    {
        float2 cpos = sp.center + sp.stepVec * float(sIdx);
        int2 base = int2(floor(cpos));
        int2 lo = max(base - r, int2(0, 0));
        int2 hi = min(base + r, size - 1);
        for (int y = lo.y; y <= hi.y; y++)
            for (int x = lo.x; x <= hi.x; x++)
                splatPixel(sp, depthTex, cpos, int2(x, y));
    }
}

/// Big sprites (radius above kBigSplatRadius): one 64 thread group per particle slot walks the footprint together, so a screen filling puff costs
/// footprint / 64 steps instead of one thread's footprint. Groups are laid out 4096 wide; the integer sums make the result identical to `main`'s.
[shader("compute")]
[numthreads(64, 1, 1)]
void splatBig(uint3 gid : SV_GroupID, uint gi : SV_GroupIndex)
{
    uint index = gid.y * 4096u + gid.x;
    if (index >= p.count)
        return;
    Splat sp;
    if (!prepareSplat(index, true, sp))
        return;
    Texture2D<float> depthTex = p.linearDepth;
    int r = int(ceil(sp.effective));
    int2 size = int2(p.size);
    int2 base = int2(floor(sp.center));
    int2 lo = max(base - r, int2(0, 0));
    int2 hi = min(base + r, size - 1);
    int2 extent = hi - lo + 1;
    if (extent.x <= 0 || extent.y <= 0)
        return;
    int total = extent.x * extent.y;
    for (int k = int(gi); k < total; k += 64)
        splatPixel(sp, depthTex, sp.center, lo + int2(k % extent.x, k / extent.x));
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
        float3 radiance = float3(a.rgb) / kAccumScale;
        float depth = float(a.w) / kAccumScale;
        // A medium of optical depth T lit by sources L_i: radiance = sum(L_i tau_i) / T * (1 - exp(-T)); for small T that is the plain sum (emissive particles).
        float t = exp(-depth);
        color.rgb = color.rgb * t + radiance * ((1.0 - t) / max(depth, 1e-6));
        accum[o] = 0u;
        accum[o + 1] = 0u;
        accum[o + 2] = 0u;
        accum[o + 3] = 0u;
    }
    p.output[id.xy] = color;
}
