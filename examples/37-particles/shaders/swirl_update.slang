// A replacement update stage for a ParticleSystem (`shaders: { update: "swirl_update.slang" }`): the particles circle the point user[0].xyz at the
// radius user[0].w with the angular speed user[1].x, are pulled toward that orbit, and keep a little vertical wobble. It only needs the shared
// parameter block of nova/particledata; the built-in emit and render stages keep working with it.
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
    ParticleSettings s = p.settings[0];
    if (q.posAge.w >= q.velLife.w)
        return;
    float dt = s.timing.x;
    float3 center = s.user[0].xyz;
    float radius = s.user[0].w;
    float speed = s.user[1].x;
    float3 d = q.posAge.xyz - center;
    float2 radial = d.xz;
    float len = max(length(radial), 1e-3);
    float2 toward = radial / len;
    float2 tangent = float2(-toward.y, toward.x);
    // Target velocity: tangential flow plus a pull toward the orbit radius; the height follows a slow wave per particle.
    float2 target = tangent * speed * (0.6 + 0.8 * q.attr.z) + toward * (radius - len) * 1.5;
    float targetY = sin(s.timing.y * 0.8 + q.attr.z * 6.2831853) * 0.6 - d.y;
    float3 targetVel = float3(target.x, targetY * 1.2, target.y);
    q.velLife.xyz += (targetVel - q.velLife.xyz) * saturate(3.0 * dt);
    q.posAge.xyz += q.velLife.xyz * dt;
    q.posAge.w += dt;
    particles[id.x] = q;
}
