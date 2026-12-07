// nova/particlesplat: the accumulation helpers shared by the splat based stages (particle_render.slang, trail_render.slang): radiance and optical depth go
// into `ParticleParams.accum` (4 uint per pixel), the motion of what was drawn goes into `ParticleParams.motionAccum` (3 int per pixel: weighted motion x, y,
// weight); `particleResolve` applies both to the scene color and to the motion vectors of the frame (so DLSS and TAA follow the particles instead of the
// surface behind them). See docs/architecture/environment.md.
__exported import nova.particledata;

static const float kMotionScale = 16384.0;   // fixed point of the weighted motion sums (motion in uv units, |motion| clamped to 0.25)

/// Adds `color` (radiance already multiplied by opacity and exposure) and `opticalDepth` to pixel `pix`.
void particleSplat(ParticleParams p, uint2 pix, float3 color, float opticalDepth)
{
    RWStructuredBuffer<uint> accum = p.accum;
    uint o = (pix.y * p.size.x + pix.x) * 4u;
    InterlockedAdd(accum[o + 0], uint(color.r * kAccumScale + 0.5));
    InterlockedAdd(accum[o + 1], uint(color.g * kAccumScale + 0.5));
    InterlockedAdd(accum[o + 2], uint(color.b * kAccumScale + 0.5));
    InterlockedAdd(accum[o + 3], uint(opticalDepth * kAccumScale + 0.5));
}

/// Adds the motion `mv` (uv units, previous = current + mv) of something drawn with `weight` (its share of the optical depth) to pixel `pix`.
void particleSplatMotion(ParticleParams p, uint2 pix, float2 mv, float weight)
{
    RWStructuredBuffer<int> macc = p.motionAccum;
    uint o = (pix.y * p.size.x + pix.x) * 3u;
    int2 m = int2(round(clamp(mv, -0.25, 0.25) * (weight * kMotionScale)));
    InterlockedAdd(macc[o + 0], m.x);
    InterlockedAdd(macc[o + 1], m.y);
    InterlockedAdd(macc[o + 2], int(weight * kAccumScale + 0.5));
}

/// Motion in uv units of a point that is at `world` now (`clip` = its jittered clip position) and was at `prevWorld` last frame (same convention as nova/surface motionVector).
float2 particleMotion(FrameData f, float4 clip, float3 prevWorld)
{
    float4 prevClip = mul(f.prevViewProj, float4(prevWorld, 1.0));
    if (prevClip.w < 0.05)
        return float2(0, 0);
    float2 currentNdc = clip.xy / clip.w - f.jitter.xy * f.screen.zw * float2(2, -2);
    return (prevClip.xy / prevClip.w - currentNdc) * float2(0.5, -0.5);
}

/// Applies the accumulated splats of pixel `id` to `input` and clears them; returns the new scene color. The motion vector of the pixel moves toward the motion of what was drawn.
float4 particleResolve(ParticleParams p, uint2 id)
{
    Texture2D<float4> inputTex = p.input;
    float4 color = inputTex.Load(int3(id, 0));
    RWStructuredBuffer<uint> accum = p.accum;
    uint o = (id.y * p.size.x + id.x) * 4u;
    uint4 a = uint4(accum[o], accum[o + 1], accum[o + 2], accum[o + 3]);
    if (any(a != 0u))
    {
        float3 radiance = float3(a.rgb) / kAccumScale;
        float depth = float(a.w) / kAccumScale;
        // A medium of optical depth T lit by sources L_i: radiance = sum(L_i tau_i) / T * (1 - exp(-T)); for small T that is the plain sum (emissive particles).
        float t = exp(-depth);
        float3 added = radiance * (depth > 1e-3 ? (1.0 - t) / depth : 1.0);   // the limit for depth -> 0 is the plain sum
        float3 kept = color.rgb * t;
        color.rgb = kept + added;
        accum[o] = 0u;
        accum[o + 1] = 0u;
        accum[o + 2] = 0u;
        accum[o + 3] = 0u;

        RWStructuredBuffer<int> macc = p.motionAccum;
        uint m = (id.y * p.size.x + id.x) * 3u;
        int3 ms = int3(macc[m], macc[m + 1], macc[m + 2]);
        if (ms.z > 0)
        {
            macc[m] = 0;
            macc[m + 1] = 0;
            macc[m + 2] = 0;
            float weight = float(ms.z) / kAccumScale;
            float2 mv = float2(ms.xy) / kMotionScale / max(weight, 1e-6);
            // How much of the pixel is the particles: the share of the light they add or the opacity they put in front of the scene, whichever is larger
            // (a bright spark on a dark scene is the spark even when its optical depth is small), and only as far as the stages that report motion drew it.
            float3 luma = float3(0.2126, 0.7152, 0.0722);
            float share = dot(added, luma) / (dot(added, luma) + dot(kept, luma) + 1e-4);
            float own = saturate(weight / max(depth, 1e-6));
            float amount = saturate(max(1.0 - t, share)) * own;
            RWTexture2D<float2> motion = p.motion;
            motion[id] = lerp(motion[id], mv, amount);
        }
    }
    return color;
}
