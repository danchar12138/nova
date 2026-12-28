// Mesh particle render stage (ParticleOptions.mesh): every live particle of the pool is a small mesh (unit radius, scaled by the particle size, spun by
// `spin`) drawn by a software rasterizer. `depthPass` writes the nearest surface of each pixel into accum[pixel * 4] (the key is the inverse view depth, so
// larger = nearer; atomic max), `shadePass` runs the same triangles again and the surface that owns the key writes its color to accum[1..3] and its motion
// vector to the motion texture, `resolve` copies the scene color and puts the mesh pixels over it (and clears the buffer). Opaque; depth tested against the scene.
import nova.particlesplat;
ConstantBuffer<ParticleParams> p : register(b0);

static const float kPi = 3.14159265;

struct MeshParticle
{
    float3 position;
    float3 prevPosition;
    float3x3 rotation;
    float3x3 prevRotation;
    float scale;       // meters (radius)
    float prevScale;
    float t;           // age / lifetime
    float4 color;
};

float3x3 axisAngle(float3 axis, float angle)
{
    float c = cos(angle), s = sin(angle), k = 1.0 - c;
    return float3x3(
        k * axis.x * axis.x + c,          k * axis.x * axis.y - s * axis.z, k * axis.x * axis.z + s * axis.y,
        k * axis.x * axis.y + s * axis.z, k * axis.y * axis.y + c,          k * axis.y * axis.z - s * axis.x,
        k * axis.x * axis.z - s * axis.y, k * axis.y * axis.z + s * axis.x, k * axis.z * axis.z + c);
}

/// Reads particle `index`; false when it is dead.
bool loadMeshParticle(uint index, out MeshParticle o)
{
    o = (MeshParticle)0;
    RWStructuredBuffer<Particle> particles = p.particles;
    Particle q = particles[index];
    float life = q.velLife.w;
    if (q.posAge.w >= life)
        return false;
    ParticleSettings s = p.settings[0];
    float dt = s.timing.x;
    float age = q.posAge.w;
    float t = age / life;
    float tPrev = max(age - dt, 0.0) / life;
    uint rng = pcgHash(uint(q.attr.z * 16777216.0) + 977u);
    float3 axis = randomUnitVector(rng);
    float spin = s.sizeA.w * (rand01(rng) * 0.5 + 0.75);
    o.rotation = axisAngle(axis, q.attr.y + spin * age);
    o.prevRotation = axisAngle(axis, q.attr.y + spin * max(age - dt, 0.0));
    o.position = q.posAge.xyz;
    o.prevPosition = q.posAge.xyz - q.velLife.xyz * dt;
    o.scale = lerp(s.sizeA.x, s.sizeA.y, t) * q.attr.x * 0.5;
    o.prevScale = lerp(s.sizeA.x, s.sizeA.y, tPrev) * q.attr.x * 0.5;
    o.t = t;
    o.color = lerp(s.colorStart, s.colorEnd, t);
    return true;
}

struct Corner
{
    float3 world;
    float3 normal;
    float4 clip;
    float4 prevClip;
};

Corner cornerOf(MeshParticle m, FrameData f, uint tri, uint k)
{
    StructuredBuffer<float4> mesh = p.mesh;
    float3 v = mesh[tri * 6u + k * 2u].xyz;
    float3 n = mesh[tri * 6u + k * 2u + 1u].xyz;
    Corner c;
    c.world = m.position + mul(m.rotation, v) * m.scale;
    c.normal = mul(m.rotation, n);
    c.clip = mul(f.viewProj, float4(c.world, 1.0));
    c.prevClip = mul(f.prevViewProj, float4(m.prevPosition + mul(m.prevRotation, v) * m.prevScale, 1.0));
    return c;
}

/// Rasterizes the triangles of one particle (a thread group per particle slot, a thread per triangle, strided); `shade` selects the second pass.
void rasterize(uint index, uint gi, bool shade)
{
    MeshParticle m;
    if (!loadMeshParticle(index, m))
        return;
    ParticleSettings s = p.settings[0];
    FrameData f = p.frame[0];
    uint triangles = uint(s.meshInfo.x);
    float2 screen = float2(p.size);
    RWStructuredBuffer<uint> accum = p.accum;
    Texture2D<float> depthTex = p.linearDepth;
    float exposure = exposureOf(p, f);
    float3 albedo = m.color.rgb * s.renderA.y;
    for (uint tri = gi; tri < triangles; tri += 64u)
    {
        Corner c0 = cornerOf(m, f, tri, 0u);
        Corner c1 = cornerOf(m, f, tri, 1u);
        Corner c2 = cornerOf(m, f, tri, 2u);
        if (c0.clip.w < 0.05 || c1.clip.w < 0.05 || c2.clip.w < 0.05)
            continue;
        float2 a = (c0.clip.xy / c0.clip.w * float2(0.5, -0.5) + 0.5) * screen;
        float2 b = (c1.clip.xy / c1.clip.w * float2(0.5, -0.5) + 0.5) * screen;
        float2 c = (c2.clip.xy / c2.clip.w * float2(0.5, -0.5) + 0.5) * screen;
        float area = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
        if (abs(area) < 1e-4)
            continue;
        int2 lo = max(int2(floor(min(a, min(b, c)))), int2(0, 0));
        int2 hi = min(int2(floor(max(a, max(b, c)))), int2(p.size) - 1);
        float3 invW = float3(1.0 / c0.clip.w, 1.0 / c1.clip.w, 1.0 / c2.clip.w);
        float3 fn = normalize(cross(c1.world - c0.world, c2.world - c0.world));
        for (int y = lo.y; y <= hi.y; y++)
        {
            for (int x = lo.x; x <= hi.x; x++)
            {
                float2 pc = float2(x, y) + 0.5;
                float w0 = ((b.x - pc.x) * (c.y - pc.y) - (b.y - pc.y) * (c.x - pc.x)) / area;
                float w1 = ((c.x - pc.x) * (a.y - pc.y) - (c.y - pc.y) * (a.x - pc.x)) / area;
                float w2 = 1.0 - w0 - w1;
                if (w0 < 0.0 || w1 < 0.0 || w2 < 0.0)
                    continue;
                float3 l = float3(w0, w1, w2);
                float inv = dot(l, invW);   // 1 / view depth, linear in screen space
                float viewDepth = 1.0 / inv;
                float scene = depthTex.Load(int3(x, y, 0));
                if (scene > 0.0 && viewDepth > scene)
                    continue;
                uint o = (uint(y) * p.size.x + uint(x)) * 4u;
                uint key = asuint(inv);
                if (!shade)
                {
                    InterlockedMax(accum[o], key);
                    continue;
                }
                if (accum[o] != key)
                    continue;
                // This surface owns the pixel: color it.
                float3 persp = l * invW / inv;   // perspective correct barycentrics
                float3 radiance = albedo;
                if (s.meshInfo.y > 0.5)
                {
                    float3 n = normalize(c0.normal * persp.x + c1.normal * persp.y + c2.normal * persp.z);
                    float3 world = c0.world * persp.x + c1.world * persp.y + c2.world * persp.z;
                    float3 faceN = dot(fn, cameraViewDirection(f, world)) < 0.0 ? -fn : fn;
                    if (dot(n, faceN) < 0.0)
                        n = -n;   // open shapes (shards) are lit from both sides: the normal faces the camera
                    EnvData e = p.env[0];
                    float3 ambient = lerp(f.ambientGround.rgb, f.ambient.rgb, n.y * 0.5 + 0.5) / kPi;
                    if (e.present != 0)
                        ambient += envIrradiance(e, n);
                    float3 light = f.sunRadiance.rgb * (max(dot(n, f.sunDirection.xyz), 0.0) / kPi) + ambient;
                    radiance = albedo * light;
                }
                radiance *= exposure;
                accum[o + 1u] = asuint(radiance.r);
                accum[o + 2u] = asuint(radiance.g);
                accum[o + 3u] = asuint(radiance.b);
                float2 currentNdc = (pc / screen * 2.0 - 1.0) * float2(1, -1) - f.jitter.xy * f.screen.zw * float2(2, -2);
                float4 prev = c0.prevClip * persp.x + c1.prevClip * persp.y + c2.prevClip * persp.z;
                RWTexture2D<float2> motion = p.motion;
                motion[int2(x, y)] = prev.w > 0.05 ? clamp((prev.xy / prev.w - currentNdc) * float2(0.5, -0.5), -0.25, 0.25) : float2(0, 0);
            }
        }
    }
}

[shader("compute")]
[numthreads(64, 1, 1)]
void depthPass(uint3 gid : SV_GroupID, uint gi : SV_GroupIndex)
{
    uint index = gid.y * 4096u + gid.x;
    if (index < p.count)
        rasterize(index, gi, false);
}

[shader("compute")]
[numthreads(64, 1, 1)]
void shadePass(uint3 gid : SV_GroupID, uint gi : SV_GroupIndex)
{
    uint index = gid.y * 4096u + gid.x;
    if (index < p.count)
        rasterize(index, gi, true);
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
    if (accum[o] != 0u)
    {
        color.rgb = float3(asfloat(accum[o + 1u]), asfloat(accum[o + 2u]), asfloat(accum[o + 3u]));
        accum[o] = 0u;
        accum[o + 1u] = 0u;
        accum[o + 2u] = 0u;
        accum[o + 3u] = 0u;
    }
    p.output[id.xy] = color;
}
