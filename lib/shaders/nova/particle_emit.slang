// Particle emit stage: initializes `count` particles in the ring of the pool from the emitter shape. Replace it with your own shader of the
// same parameter block (nova/particledata) to emit other shapes or initial states.
import nova.particledata;
ConstantBuffer<ParticleParams> p : register(b0);

[shader("compute")]
[numthreads(64, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.count)
        return;
    ParticleSettings s = p.settings[0];
    uint capacity = uint(s.misc.x);
    uint slot = (uint(s.timing.z) + id.x) % capacity;
    uint rng = pcgHash(uint(s.misc.y) * 9781u + uint(s.timing.z) * 6271u + id.x * 26699u + 911u);

    float3 pos = s.emitPos.xyz;
    int shape = int(s.emitPos.w + 0.5);
    if (shape == 1)
        pos += randomUnitVector(rng) * pow(rand01(rng), 1.0 / 3.0) * s.emitSize.x;
    else if (shape == 2)
        pos += (float3(rand01(rng), rand01(rng), rand01(rng)) * 2.0 - 1.0) * s.emitSize.xyz;
    else if (shape == 3)
    {
        float a = rand01(rng) * 6.2831853;
        float r = sqrt(rand01(rng)) * s.emitSize.x;
        pos += float3(cos(a) * r, 0, sin(a) * r);
    }

    // Direction: the emitter axis spread within a cone of half angle `emitSize.w`.
    float3 axis = normalize(s.emitDir.xyz);
    float3 dir = axis;
    float spread = s.emitSize.w;
    if (spread > 1e-4)
    {
        float3 t = abs(axis.y) < 0.99 ? normalize(cross(axis, float3(0, 1, 0))) : float3(1, 0, 0);
        float3 b = cross(axis, t);
        float cosMax = cos(min(spread, 3.14159265));
        float cz = lerp(cosMax, 1.0, rand01(rng));
        float sz = sqrt(max(0.0, 1.0 - cz * cz));
        float a = rand01(rng) * 6.2831853;
        dir = t * (sz * cos(a)) + b * (sz * sin(a)) + axis * cz;
    }
    float speed = lerp(s.emitRange.x, s.emitRange.y, rand01(rng));
    float life = max(1e-3, lerp(s.emitRange.z, s.emitRange.w, rand01(rng)));

    Particle q;
    q.posAge = float4(pos, 0.0);
    q.velLife = float4(dir * speed, life);
    float sizeScale = 1.0 + (rand01(rng) * 2.0 - 1.0) * s.sizeA.z;
    q.attr = float4(sizeScale, rand01(rng) * 6.2831853, rand01(rng), 0.0);
    RWStructuredBuffer<Particle> particles = p.particles;
    particles[slot] = q;
}
