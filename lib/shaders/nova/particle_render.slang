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

[shader("compute")]
[numthreads(64, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.count)
        return;
    RWStructuredBuffer<Particle> particles = p.particles;
    Particle q = particles[id.x];
    float life = q.velLife.w;
    if (q.posAge.w >= life)
        return;
    ParticleSettings s = p.settings[0];
    FrameData f = p.frame[0];
    float4 clip = mul(f.viewProj, float4(q.posAge.xyz, 1));
    if (clip.w < 0.05)
        return;
    float t = q.posAge.w / life;
    float2 screen = float2(p.size);
    float2 center = (clip.xy / clip.w * float2(0.5, -0.5) + 0.5) * screen;
    float size = lerp(s.sizeA.x, s.sizeA.y, t) * q.attr.x;
    float radiusPx = size * 0.5 * s.camera.y * screen.y * 0.5 / clip.w;
    float4 c = lerp(s.colorStart, s.colorEnd, t);
    float fade = smoothstep(0.0, max(s.renderA.w, 1e-3), t);
    float opacity = c.a * fade;
    float3 color = c.rgb * s.renderA.y;
    if (s.misc.w > 0.5)
        color *= particleLight(p, f);
    float exposure = exposureOf(p, f);
    Texture2D<float> depthTex = p.linearDepth;
    float soft = max(s.renderA.x, 1e-3);
    float maxRadius = s.renderA.z;
    // A tiny particle keeps its energy: it is drawn with at least a pixel's footprint and its weight falls with the area ratio.
    float effective = clamp(radiusPx, 0.75, maxRadius);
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
    int r = int(ceil(effective));
    for (int sIdx = 0; sIdx < steps; sIdx++)
    {
        float2 cpos = center + stepVec * float(sIdx);
        int2 base = int2(floor(cpos));
        for (int dy = -r; dy <= r; dy++)
        {
            for (int dx = -r; dx <= r; dx++)
            {
                int2 pix = base + int2(dx, dy);
                if (pix.x < 0 || pix.y < 0 || pix.x >= int(p.size.x) || pix.y >= int(p.size.y))
                    continue;
                float2 dd = float2(pix) + 0.5 - cpos;
                float dist = length(dd) / effective;
                if (dist >= 1.0)
                    continue;
                float falloff = 1.0 - dist * dist;
                falloff *= falloff;
                float scene = depthTex.Load(int3(pix, 0));
                float visible = 1.0;
                if (scene > 0.0)
                    visible = saturate((scene - clip.w) / soft + 0.5) * step(clip.w, scene + soft * 0.5);
                float w = falloff * visible * energy;
                if (w <= 0.0)
                    continue;
                splat(uint2(pix), color * (opacity * w * exposure), opacity * w);
            }
        }
    }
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
