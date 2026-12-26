// Particle update stage (one thread per pool slot): forces, drag, turbulence, wind, buoyancy and collisions (ground plane, spheres, the depth
// buffer of the frame). Entry `clear` kills every particle (used once when the pool is created). Replace this file with your own shader of the
// same parameter block (nova/particledata) to change how particles move.
import nova.particledata;
ConstantBuffer<ParticleParams> p : register(b0);

[shader("compute")]
[numthreads(64, 1, 1)]
void clear(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.count)
        return;
    Particle q;
    q.posAge = float4(0, 0, 0, 1e9);
    q.velLife = float4(0, 0, 0, 0);
    q.attr = float4(0, 0, 0, 0);
    RWStructuredBuffer<Particle> particles = p.particles;
    particles[id.x] = q;
}

float3 viewPosAt(float2 focal, int2 pix, float depth, uint2 size)
{
    float2 ndc = (float2(pix) + 0.5) / float2(size) * float2(2, -2) + float2(-1, 1);
    return float3(ndc.x * depth / focal.x, ndc.y * depth / focal.y, -depth);
}

[shader("compute")]
[numthreads(64, 1, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.count)
        return;
    RWStructuredBuffer<Particle> particles = p.particles;
    Particle q = particles[id.x];
    ParticleSettings s = p.settings[0];
    float life = q.velLife.w;
    if (q.posAge.w >= life)
        return;
    float dt = s.timing.x;
    float3 pos = q.posAge.xyz;
    float3 vel = q.velLife.xyz;
    float age = q.posAge.w + dt;

    // Forces.
    float3 accel = s.force.xyz;
    accel.y += s.turbulence.w;
    if (s.turbulence.x != 0.0)
        accel += particleTurbulence(pos * s.turbulence.y + float3(0, 0, s.timing.y * s.turbulence.z)) * s.turbulence.x;
    vel += accel * dt;
    vel += (s.wind.xyz - vel) * saturate(s.wind.w * dt);
    vel *= exp(-s.force.w * dt);
    float3 next = pos + vel * dt;

    bool kill = false;
    // Ground plane.
    if (s.ground.y > 0.5 && next.y < s.ground.x && vel.y < 0.0)
    {
        if (s.ground.w > 0.5)
            kill = true;
        next.y = s.ground.x + (s.ground.x - next.y) * s.collide.y;
        float3 tangential = float3(vel.x, 0, vel.z) * (1.0 - s.collide.z);
        vel = float3(tangential.x, -vel.y * s.collide.y, tangential.z);
    }
    // Spheres.
    for (int i = 0; i < int(s.ground.z); i++)
    {
        float3 d = next - s.spheres[i].xyz;
        float r = s.spheres[i].w;
        float len = length(d);
        if (len < r)
        {
            if (s.ground.w > 0.5)
                kill = true;
            float3 n = len > 1e-5 ? d / len : float3(0, 1, 0);
            next = s.spheres[i].xyz + n * r;
            float vn = dot(vel, n);
            if (vn < 0.0)
                vel = (vel - n * vn) * (1.0 - s.collide.z) - n * vn * s.collide.y;
        }
    }
    // Depth buffer: a particle that moved behind the visible surface within `thickness` bounces off it. The surface normal comes from the depth gradient.
    if (s.collide.x > 0.5 && s.camera.z > 0.5)
    {
        FrameData f = p.frame[0];
        float4 clip = mul(f.viewProj, float4(next, 1));
        if (clip.w > 0.05)
        {
            float2 uv = clip.xy / clip.w * float2(0.5, -0.5) + 0.5;
            if (all(uv > 0.0) && all(uv < 1.0))
            {
                int2 pix = int2(uv * float2(p.size));
                int2 last = int2(p.size) - 1;
                Texture2D<float> depthTex = p.linearDepth;
                float d = depthTex.Load(int3(pix, 0));
                if (d > 0.0 && clip.w > d && clip.w < d + s.collide.w)
                {
                    float2 focal = s.camera.xy;
                    int2 px = min(pix + int2(1, 0), last);
                    int2 py = min(pix + int2(0, 1), last);
                    float dx = depthTex.Load(int3(px, 0));
                    float dy = depthTex.Load(int3(py, 0));
                    float3 v0 = viewPosAt(focal, pix, d, p.size);
                    float3 vx = viewPosAt(focal, px, dx > 0.0 ? dx : d, p.size);
                    float3 vy = viewPosAt(focal, py, dy > 0.0 ? dy : d, p.size);
                    float3 nView = cross(vy - v0, vx - v0);
                    float nl = length(nView);
                    // View space to world: the rotation part of `view` is orthonormal, so its transpose is the inverse.
                    float3 n = nl > 1e-9 ? normalize(mul(nView / nl, (float3x3)f.view)) : float3(0, 1, 0);
                    if (dot(n, vel) > 0.0)
                        n = -n;
                    if (s.ground.w > 0.5)
                        kill = true;
                    float vn = dot(vel, n);
                    vel = (vel - n * vn) * (1.0 - s.collide.z) - n * vn * s.collide.y;
                    next = pos;
                }
            }
        }
    }
    if (kill)
        age = life;
    q.posAge = float4(next, age);
    q.velLife.xyz = vel;
    q.attr.y += s.sizeA.w * dt;
    particles[id.x] = q;
}
