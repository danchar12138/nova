// GPU Eulerian gas simulation (smoke, fire, explosions) on a dense 3D grid: stable fluids (Stam): semi-Lagrangian advection, buoyancy from heat and
// smoke weight, emitters, pressure projection with Jacobi iterations. Cell state: velocity (xyz) in `vel`, scalars in `scalar` = (smoke density,
// temperature 0..1, fuel, unused). Entries: clear, inject, advectVel, divergence, jacobi, project, advectScalar. All textures are rgba16float 3D.
struct Emitter
{
    float4 positionRadius;   // xyz grid-space center (cells), w radius (cells)
    float4 rates;            // x smoke per second, y temperature (0..1), z fuel per second, w active (1/0)
    float4 impulse;          // xyz velocity added at full weight (cells/s)... in m/s (converted by the shader), w unused
    float4 extra;
};

struct Params
{
    DescriptorHandle<Texture3D<float4>> inA;
    DescriptorHandle<Texture3D<float4>> inB;
    DescriptorHandle<RWTexture3D<float4>> outA;
    DescriptorHandle<RWTexture3D<float4>> rwA;      // vel (in place entries)
    DescriptorHandle<RWTexture3D<float4>> rwB;      // scalar (in place entries)
    DescriptorHandle<StructuredBuffer<Emitter>> emitters;
    DescriptorHandle<SamplerState> samp;            // linear clamp
    uint n;                 // cells per side
    uint emitterCount;
    float dt;
    float cell;             // meters per cell
    float time;
    float buoyancy;         // m/s^2 per unit temperature
    float weight;           // m/s^2 per unit smoke density (downward)
    float turbulence;       // m/s^2
    float turbulenceScale;  // 1/m
    float dissipation;      // smoke density decay, 1/s
    float cooling;          // temperature decay, 1/s
    float burnRate;         // fuel burned per second at full temperature
    float heatGain;         // temperature added per fuel burned
    float velocityDamping;  // 1/s
};
ConstantBuffer<Params> p : register(b0);

static const float3 kUp = float3(0, 1, 0);

float hash13(float3 p3)
{
    p3 = frac(p3 * 0.1031);
    p3 += dot(p3, p3.zyx + 31.32);
    return frac((p3.x + p3.y) * p3.z);
}

float vnoise(float3 x)
{
    float3 i = floor(x), f = frac(x);
    f = f * f * (3.0 - 2.0 * f);
    return lerp(lerp(lerp(hash13(i), hash13(i + float3(1, 0, 0)), f.x), lerp(hash13(i + float3(0, 1, 0)), hash13(i + float3(1, 1, 0)), f.x), f.y),
                lerp(lerp(hash13(i + float3(0, 0, 1)), hash13(i + float3(1, 0, 1)), f.x), lerp(hash13(i + float3(0, 1, 1)), hash13(i + float3(1, 1, 1)), f.x), f.y), f.z);
}

float3 flowNoise(float3 x)
{
    return float3(vnoise(x), vnoise(x + float3(31.4, 17.3, 5.2)), vnoise(x + float3(7.7, 63.1, 29.6))) * 2.0 - 1.0;
}

bool inside(uint3 id) { return all(id < p.n); }

float3 uvwOf(float3 gridPos) { return (gridPos + 0.5) / float(p.n); }

[shader("compute")]
[numthreads(4, 4, 4)]
void clear(uint3 id : SV_DispatchThreadID)
{
    if (!inside(id))
        return;
    RWTexture3D<float4> a = p.rwA;
    RWTexture3D<float4> b = p.rwB;
    RWTexture3D<float4> o = p.outA;
    a[id] = float4(0, 0, 0, 0);
    b[id] = float4(0, 0, 0, 0);
    o[id] = float4(0, 0, 0, 0);
}

[shader("compute")]
[numthreads(4, 4, 4)]
void inject(uint3 id : SV_DispatchThreadID)
{
    if (!inside(id))
        return;
    RWTexture3D<float4> velTex = p.rwA;
    RWTexture3D<float4> scalarTex = p.rwB;
    float3 v = velTex[id].xyz;
    float4 s = scalarTex[id];
    float3 c = float3(id) + 0.5;
    for (uint i = 0; i < p.emitterCount; i++)
    {
        Emitter e = p.emitters[i];
        if (e.rates.w < 0.5)
            continue;
        float d = length(c - e.positionRadius.xyz) / max(e.positionRadius.w, 0.5);
        if (d >= 1.0)
            continue;
        float w = 1.0 - d * d;
        w *= w;
        s.x += e.rates.x * p.dt * w;
        s.y = max(s.y, e.rates.y * w);
        s.z += e.rates.z * p.dt * w;
        v += e.impulse.xyz * (w * p.dt * 4.0);
    }
    // Forces: hot gas rises, dense smoke sinks a little, noise stirs the flow.
    float3 pos = c * p.cell;
    v += kUp * ((p.buoyancy * s.y - p.weight * s.x) * p.dt);
    if (p.turbulence > 0.0)
        v += flowNoise(pos * p.turbulenceScale + float3(0, p.time * 0.7, 0)) * (p.turbulence * p.dt) * saturate(s.x * 2.0 + s.y * 2.0);
    v *= exp(-p.velocityDamping * p.dt);
    velTex[id] = float4(v, 0);
    scalarTex[id] = s;
}

[shader("compute")]
[numthreads(4, 4, 4)]
void advectVel(uint3 id : SV_DispatchThreadID)
{
    if (!inside(id))
        return;
    Texture3D<float4> vel = p.inA;
    float3 c = float3(id) + 0.5;
    float3 v = vel.Load(int4(id, 0)).xyz;
    float3 back = c - v * (p.dt / p.cell);
    float3 nv = vel.SampleLevel(p.samp, back / float(p.n), 0).xyz;
    // Open boundaries on the sides: no flow comes in.
    float3 edge = min(c, float(p.n) - c);
    float fade = saturate(min(edge.x, min(edge.y, edge.z)) / 2.0);
    RWTexture3D<float4> o = p.outA;
    o[id] = float4(nv * fade, 0);
}

[shader("compute")]
[numthreads(4, 4, 4)]
void divergence(uint3 id : SV_DispatchThreadID)
{
    if (!inside(id))
        return;
    Texture3D<float4> vel = p.inA;
    int3 n = int3(p.n, p.n, p.n);
    int3 i = int3(id);
    float xp = vel.Load(int4(min(i + int3(1, 0, 0), n - 1), 0)).x, xm = vel.Load(int4(max(i - int3(1, 0, 0), 0), 0)).x;
    float yp = vel.Load(int4(min(i + int3(0, 1, 0), n - 1), 0)).y, ym = vel.Load(int4(max(i - int3(0, 1, 0), 0), 0)).y;
    float zp = vel.Load(int4(min(i + int3(0, 0, 1), n - 1), 0)).z, zm = vel.Load(int4(max(i - int3(0, 0, 1), 0), 0)).z;
    RWTexture3D<float4> o = p.outA;
    o[id] = float4(0.5 * ((xp - xm) + (yp - ym) + (zp - zm)) / p.cell, 0, 0, 0);
}

[shader("compute")]
[numthreads(4, 4, 4)]
void jacobi(uint3 id : SV_DispatchThreadID)
{
    if (!inside(id))
        return;
    Texture3D<float4> pressure = p.inA;
    Texture3D<float4> div = p.inB;
    int3 n = int3(p.n, p.n, p.n);
    int3 i = int3(id);
    float sum = pressure.Load(int4(min(i + int3(1, 0, 0), n - 1), 0)).x + pressure.Load(int4(max(i - int3(1, 0, 0), 0), 0)).x
              + pressure.Load(int4(min(i + int3(0, 1, 0), n - 1), 0)).x + pressure.Load(int4(max(i - int3(0, 1, 0), 0), 0)).x
              + pressure.Load(int4(min(i + int3(0, 0, 1), n - 1), 0)).x + pressure.Load(int4(max(i - int3(0, 0, 1), 0), 0)).x;
    float d = div.Load(int4(i, 0)).x;
    RWTexture3D<float4> o = p.outA;
    o[id] = float4((sum - d * p.cell * p.cell) / 6.0, 0, 0, 0);
}

[shader("compute")]
[numthreads(4, 4, 4)]
void project(uint3 id : SV_DispatchThreadID)
{
    if (!inside(id))
        return;
    Texture3D<float4> pressure = p.inA;
    Texture3D<float4> vel = p.inB;
    int3 n = int3(p.n, p.n, p.n);
    int3 i = int3(id);
    float gx = pressure.Load(int4(min(i + int3(1, 0, 0), n - 1), 0)).x - pressure.Load(int4(max(i - int3(1, 0, 0), 0), 0)).x;
    float gy = pressure.Load(int4(min(i + int3(0, 1, 0), n - 1), 0)).x - pressure.Load(int4(max(i - int3(0, 1, 0), 0), 0)).x;
    float gz = pressure.Load(int4(min(i + int3(0, 0, 1), n - 1), 0)).x - pressure.Load(int4(max(i - int3(0, 0, 1), 0), 0)).x;
    float3 v = vel.Load(int4(i, 0)).xyz - float3(gx, gy, gz) * (0.5 / p.cell);
    RWTexture3D<float4> o = p.outA;
    o[id] = float4(v, 0);
}

[shader("compute")]
[numthreads(4, 4, 4)]
void advectScalar(uint3 id : SV_DispatchThreadID)
{
    if (!inside(id))
        return;
    Texture3D<float4> scalar = p.inA;
    Texture3D<float4> vel = p.inB;
    float3 c = float3(id) + 0.5;
    float3 v = vel.Load(int4(id, 0)).xyz;
    float3 back = c - v * (p.dt / p.cell);
    float4 s = scalar.SampleLevel(p.samp, back / float(p.n), 0);
    // Combustion: hot fuel burns, releasing heat and leaving smoke; everything else cools and thins out.
    float burn = min(s.z, p.burnRate * p.dt) * step(0.25, s.y);
    s.z -= burn;
    s.y = saturate(s.y + burn * p.heatGain);
    s.x += burn * 1.5;
    s.x *= exp(-p.dissipation * p.dt);
    s.y = max(0.0, s.y - p.cooling * p.dt * (0.3 + s.y));
    float3 edge = min(c, float(p.n) - c);
    float fade = saturate(min(edge.x, min(edge.y, edge.z)) / 2.0);
    RWTexture3D<float4> o = p.outA;
    o[id] = float4(s.xyz * fade, 0);
}
