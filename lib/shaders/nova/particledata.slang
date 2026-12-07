// nova/particledata: the contract of the GPU particle system (lib/nova/fx/particles.ts). Every stage of a ParticleSystem (emit, update, render
// splat) is a compute shader that imports this module and declares `ConstantBuffer<ParticleParams> p : register(b0);`. A project can replace any
// stage with its own shader (ParticleSystem `shaders` option) as long as it keeps this parameter block; see examples/37-particles.
__exported import nova.common;
__exported import nova.envlight;

/// One particle: 48 bytes. A particle is alive while age < life.
struct Particle
{
    float4 posAge;     // xyz world position, w age (s)
    float4 velLife;    // xyz velocity (m/s), w lifetime (s)
    float4 attr;       // x size (m), y rotation / spin state, z random seed in [0, 1), w user value (written by custom stages)
};

/// Everything the stages read besides the particle pool (StructuredBuffer<ParticleSettings>[0]); the CPU side packs it in particles.ts.
struct ParticleSettings
{
    float4 emitPos;      // xyz world position, w shape: 0 point, 1 sphere, 2 box, 3 disc (xz plane), 4 cone (same as point with `emitSize.w`)
    float4 emitSize;     // xyz half extents (box) / radius in x (sphere, disc), w direction spread half angle (radians, pi = every direction)
    float4 emitDir;      // xyz emission axis (unit), w velocity taken from the emitter's own motion (unused by the built-in emit)
    float4 emitRange;    // speed min, speed max, life min, life max
    float4 sizeA;        // size start, size end, size randomness (fraction), spin speed (rad/s)
    float4 colorStart;   // rgb radiance (scene units), a opacity (optical depth per pixel at the center)
    float4 colorEnd;
    float4 force;        // xyz acceleration (gravity), w linear drag (1/s)
    float4 turbulence;   // x strength (m/s^2), y scale (1/m), z speed (field scrolls), w buoyancy (m/s^2 up)
    float4 wind;         // xyz wind velocity (m/s) the particles drag toward, w wind weight
    float4 collide;      // x depth buffer collision 0/1, y restitution, z friction, w depth thickness (m)
    float4 ground;       // x plane height (m), y plane collision 0/1, z sphere count, w kill on collision 0/1
    float4 spheres[4];   // collision spheres: xyz center, w radius
    float4 timing;       // x dt (s), y time (s), z emit start slot, w emit count
    float4 misc;         // x capacity, y seed, z streak length (s of velocity drawn as a line; 0 = sprite), w lit 0/1
    float4 renderA;      // x soft fade distance (m), y brightness, z max radius (px), w fade in fraction of the life
    float4 camera;       // x focal x, y focal y, z 1 when the camera is perspective, w exposure multiplier when there is no auto exposure
    float4 user[4];      // free for custom stages
    float4 meshInfo;     // mesh particles (particle_mesh.slang): x triangle count of the particle mesh (0 = sprites), y 1 when the mesh is drawn lit
};

struct ParticleParams
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<ParticleSettings>> settings;
    DescriptorHandle<RWStructuredBuffer<Particle>> particles;
    DescriptorHandle<Texture2D<float>> linearDepth;       // distance along the view axis in meters, 0 = sky
    DescriptorHandle<RWStructuredBuffer<uint>> accum;     // splat accumulation: 4 uint per pixel (r, g, b, optical depth) in 1/1024 units
    DescriptorHandle<RWStructuredBuffer<int>> motionAccum;   // motion of the splats: 3 int per pixel (weighted motion x, y, weight), see nova/particlesplat
    DescriptorHandle<RWTexture2D<float2>> motion;         // motion vectors of the frame (uv units), resolve stage
    DescriptorHandle<StructuredBuffer<float4>> mesh;      // mesh particles: per triangle 6 float4 (position, normal of each vertex), unit radius
    DescriptorHandle<Texture2D<float4>> input;            // scene color (resolve stage)
    DescriptorHandle<RWTexture2D<float4>> output;         // scene color with the particles (resolve stage)
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    uint2 size;                                           // render target size, pixels
    uint count;                                           // threads to run (emit: particles to emit, update / splat: capacity)
};

static const float kAccumScale = 1024.0;

// ---- random numbers and noise --------------------------------------------------------------------------------------------
uint pcgHash(uint v)
{
    uint state = v * 747796405u + 2891336453u;
    uint word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
    return (word >> 22u) ^ word;
}

float rand01(inout uint state)
{
    state = pcgHash(state);
    return float(state >> 8) * (1.0 / 16777216.0);
}

float3 randomUnitVector(inout uint state)
{
    float z = rand01(state) * 2.0 - 1.0;
    float a = rand01(state) * 6.2831853;
    float r = sqrt(max(0.0, 1.0 - z * z));
    return float3(r * cos(a), z, r * sin(a));
}

float particleHash3(float3 p)
{
    p = frac(p * 0.3183099 + 0.1);
    p *= 17.0;
    return frac(p.x * p.y * p.z * (p.x + p.y + p.z));
}

float particleNoise3(float3 x)
{
    float3 i = floor(x);
    float3 f = frac(x);
    f = f * f * (3.0 - 2.0 * f);
    return lerp(lerp(lerp(particleHash3(i + float3(0, 0, 0)), particleHash3(i + float3(1, 0, 0)), f.x),
                     lerp(particleHash3(i + float3(0, 1, 0)), particleHash3(i + float3(1, 1, 0)), f.x), f.y),
                lerp(lerp(particleHash3(i + float3(0, 0, 1)), particleHash3(i + float3(1, 0, 1)), f.x),
                     lerp(particleHash3(i + float3(0, 1, 1)), particleHash3(i + float3(1, 1, 1)), f.x), f.y), f.z);
}

/// A smooth vector field in [-1, 1]^3 (three decorrelated noise lookups).
float3 particleTurbulence(float3 p)
{
    return float3(particleNoise3(p), particleNoise3(p + float3(31.4, 17.3, 5.2)), particleNoise3(p + float3(7.7, 63.1, 29.6))) * 2.0 - 1.0;
}

float exposureOf(ParticleParams p, FrameData f)
{
    return f.environment.z > 0.5 ? p.exposureState[0].x * f.environment.w : f.environment.w;
}

/// Radiance multiplier of a lit particle (times its albedo): (sun + sky) / pi, isotropic.
float3 particleLight(ParticleParams p, FrameData f)
{
    EnvData e = p.env[0];
    float3 sky = e.present != 0 ? envIrradiance(e, float3(0, 1, 0)) : f.ambient.rgb * (1.0 / 3.14159265);
    return f.sunRadiance.rgb * (0.6 / 3.14159265) + sky * 0.9;
}
