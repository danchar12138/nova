// Ribbon trail render stage (lib/nova/fx/trails.ts). Entry `main` rasterizes one segment of a ribbon per thread group: a camera facing strip between two
// points whose width and color change along the ribbon, splatted into the accumulation buffer (nova/particlesplat) with the scene depth test and the
// motion of the points; entry `resolve` applies the buffer to the scene color and the motion vectors. Points are `Particle` records laid out ribbon by
// ribbon, newest first: posAge = world position and age (s), velLife.w = lifetime (s) (age >= lifetime: the slot is empty). Settings (ParticleSettings):
// sizeA.x/y = width at the head / at the end of life (m), colorStart / colorEnd = radiance and opacity at the head / at the end of life,
// renderA = soft fade distance, brightness, max half width (px), misc.x = points per ribbon, misc.w = blend (0 additive, 1 alpha), user[0].x = edge softness.
import nova.particlesplat;
ConstantBuffer<ParticleParams> p : register(b0);

/// Additive trails add radiance and (almost) no optical depth: the scene shows through at full strength.
static const float kAdditiveDepth = 0.004;

struct End
{
    float2 px;       // screen position, pixels
    float2 tangent;  // unit direction of the ribbon at this point (screen space)
    float radius;    // half width, pixels
    float4 color;    // radiance + opacity
    float clipW;
    float2 motion;
};

bool loadEnd(uint index, out End e, out float3 world)
{
    RWStructuredBuffer<Particle> pts = p.particles;
    Particle q = pts[index];
    ParticleSettings s = p.settings[0];
    FrameData f = p.frame[0];
    e = (End)0;
    world = q.posAge.xyz;
    if (q.posAge.w >= q.velLife.w)
        return false;
    float4 clip = mul(f.viewProj, float4(world, 1));
    if (clip.w < 0.05)
        return false;
    float u = saturate(q.posAge.w / q.velLife.w);
    float2 screen = float2(p.size);
    e.px = (clip.xy / clip.w * float2(0.5, -0.5) + 0.5) * screen;
    float width = lerp(s.sizeA.x, s.sizeA.y, u) * q.attr.x;
    e.radius = min(width * 0.5 * s.camera.y * screen.y * 0.5 / clip.w, s.renderA.z);
    e.color = lerp(s.colorStart, s.colorEnd, u);
    e.clipW = clip.w;
    e.motion = particleMotion(f, clip, world);   // the points of a ribbon do not move: only the camera does
    return true;
}

[shader("compute")]
[numthreads(64, 1, 1)]
void main(uint3 gid : SV_GroupID, uint gi : SV_GroupIndex)
{
    ParticleSettings s = p.settings[0];
    uint perRibbon = uint(s.misc.x);
    uint seg = gid.x;
    uint ribbon = gid.y;
    if (seg + 1u >= perRibbon || ribbon * perRibbon >= p.count)
        return;
    uint b = ribbon * perRibbon + seg;
    End a, c, before, after;
    float3 wa, wc, wb, wn;
    if (!loadEnd(b, a, wa) || !loadEnd(b + 1u, c, wc))
        return;
    float2 d = c.px - a.px;
    float len = length(d);
    if (len < 0.01)
        return;
    float2 dir = d / len;
    // The ribbon's direction at the two joints (the average of the neighbouring segments): the plane through a joint, perpendicular to it, is the boundary
    // between two segments, so neighbouring segments neither overlap nor leave a gap (an additive overlap would be a bright bead at every joint).
    float2 t0 = dir, t1 = dir;
    if (seg > 0u && loadEnd(b - 1u, before, wb) && length(a.px - before.px) > 0.01)
        t0 = normalize(dir + normalize(a.px - before.px));
    if (seg + 2u < perRibbon && loadEnd(b + 2u, after, wn) && length(after.px - c.px) > 0.01)
        t1 = normalize(dir + normalize(after.px - c.px));

    float2 screen = float2(p.size);
    float reach = max(a.radius, c.radius) + 1.5;
    float2 lo = max(min(a.px, c.px) - reach, float2(0, 0));
    float2 hi = min(max(a.px, c.px) + reach, screen - 1.0);
    int2 ilo = int2(floor(lo)), ihi = int2(floor(hi));
    int2 extent = ihi - ilo + 1;
    if (extent.x <= 0 || extent.y <= 0)
        return;
    int total = extent.x * extent.y;
    FrameData f = p.frame[0];
    Texture2D<float> depthTex = p.linearDepth;
    float exposure = exposureOf(p, f);
    float soft = max(s.renderA.x, 1e-3);
    float edge = max(s.user[0].x, 0.01);
    bool alphaBlend = s.misc.w > 0.5;
    float2 n = float2(-dir.y, dir.x);
    for (int k = int(gi); k < total; k += 64)
    {
        int2 pix = ilo + int2(k % extent.x, k / extent.x);
        float2 pc = float2(pix) + 0.5;
        if (dot(pc - a.px, t0) < 0.0 || dot(pc - c.px, t1) >= 0.0)
            continue;
        float along = saturate(dot(pc - a.px, d) / (len * len));
        float r = lerp(a.radius, c.radius, along);
        float rEff = max(r, 0.75);
        float v = abs(dot(pc - a.px, n)) / rEff;
        if (v >= 1.0)
            continue;
        float profile = smoothstep(0.0, 1.0, saturate((1.0 - v) / edge));
        float energy = max(min(r / 0.75, 1.0), 0.02);
        float clipW = lerp(a.clipW, c.clipW, along);
        float scene = depthTex.Load(int3(pix, 0));
        float visible = 1.0;
        if (scene > 0.0)
            visible = saturate((scene - clipW) / soft + 0.5) * step(clipW, scene + soft * 0.5);
        float w = profile * visible * energy;
        if (w <= 0.0)
            continue;
        float4 col = lerp(a.color, c.color, along);
        float3 rgb = col.rgb * s.renderA.y;
        float depth = alphaBlend ? col.a * w : kAdditiveDepth * w;
        float3 radiance = rgb * (col.a * w * exposure);
        particleSplat(p, uint2(pix), radiance, depth);
        particleSplatMotion(p, uint2(pix), lerp(a.motion, c.motion, along), depth);
    }
}

[shader("compute")]
[numthreads(8, 8, 1)]
void resolve(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    p.output[id.xy] = particleResolve(p, id.xy);
}
