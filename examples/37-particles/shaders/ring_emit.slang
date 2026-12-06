// A replacement emit stage: particles are born on a horizontal ring (radius = user[0].x around the emitter position) and circle it (tangential
// speed user[0].y). The rest of the system (update, render) is the built-in one.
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
    uint rng = pcgHash(uint(s.misc.y) * 7919u + uint(s.timing.z) * 104729u + id.x * 15485863u + 3u);
    float angle = rand01(rng) * 6.2831853;
    float radius = s.user[0].x;
    float3 offset = float3(cos(angle) * radius, 0, sin(angle) * radius);
    float3 tangent = float3(-sin(angle), 0, cos(angle));
    Particle q;
    q.posAge = float4(s.emitPos.xyz + offset, 0.0);
    q.velLife = float4(tangent * s.user[0].y, lerp(s.emitRange.z, s.emitRange.w, rand01(rng)));
    q.attr = float4(1.0, angle, rand01(rng), 0.0);
    RWStructuredBuffer<Particle> particles = p.particles;
    particles[slot] = q;
}
