// GTAO step 2 (Jimenez et al., Practical Realtime Strategies for Accurate Indirect Occlusion, with XeGTAO style interleaved slice noise):
// ground truth ambient occlusion from the linear depth. Output: x = visibility (1 = open), yzw = view space bent normal.
import nova.common;

struct Params
{
    DescriptorHandle<Texture2D<float>> viewDepth;
    DescriptorHandle<RWTexture2D<float4>> output;
    uint2 size;
    float2 focal;          // projection scale (proj[0][0], proj[1][1])
    float2 shift;          // proj[0][2], proj[1][2], including jitter
    float radius;          // meters
    float falloff;         // fraction of the radius over which samples fade out
    uint slices;
    uint steps;
    uint frameNumber;
};
ConstantBuffer<Params> p : register(b0);

static const float kAoPi = 3.14159265358979;

float3 viewPosition(Texture2D<float> depthTex, int2 px, float2 invSize, float2 focal, out bool valid)
{
    if (any(px < 0) || any(px >= int2(p.size))) { valid = false; return float3(0); }
    float d = depthTex.Load(int3(px, 0));
    valid = d > 0.0;
    float2 ndc = (float2(px) + 0.5) * invSize * float2(2, -2) + float2(-1, 1);
    return float3((ndc + p.shift) * d / focal, -d);
}

float hash12(uint2 v, uint seed)
{
    uint h = v.x * 1597334677u ^ v.y * 3812015801u ^ seed * 2246822519u;
    h ^= h >> 15; h *= 2246822519u; h ^= h >> 13; h *= 3266489917u; h ^= h >> 16;
    return float(h) * (1.0 / 4294967296.0);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float> depthTex = p.viewDepth;
    RWTexture2D<float4> output = p.output;
    int2 px = int2(id.xy);
    float2 invSize = 1.0 / float2(p.size);
    bool valid;
    float3 P = viewPosition(depthTex, px, invSize, p.focal, valid);
    if (!valid)
    {
        output[id.xy] = float4(1, 0, 0, 1);
        return;
    }
    // Normal from the smaller depth difference on each axis.
    bool vl, vr, vu, vd;
    float3 Pl = viewPosition(depthTex, px + int2(-1, 0), invSize, p.focal, vl);
    float3 Pr = viewPosition(depthTex, px + int2(1, 0), invSize, p.focal, vr);
    float3 Pu = viewPosition(depthTex, px + int2(0, -1), invSize, p.focal, vu);
    float3 Pd = viewPosition(depthTex, px + int2(0, 1), invSize, p.focal, vd);
    float3 dx = ((abs(Pl.z - P.z) < abs(Pr.z - P.z) && vl) || !vr) ? P - Pl : Pr - P;
    float3 dy = ((abs(Pu.z - P.z) < abs(Pd.z - P.z) && vu) || !vd) ? P - Pu : Pd - P;
    // A missing axis carries no slope information. A vector to the origin would produce a
    // grazing normal on a one-pixel line and a zero cross product for an isolated sample.
    if (!vl && !vr) dx = float3(1, 0, 0);
    if (!vu && !vd) dy = float3(0, -1, 0);
    float3 geometric = cross(dx, dy);
    float3 N = dot(geometric, geometric) > 0.0 ? normalize(geometric) : float3(0, 0, 1);
    if (dot(N, -P) < 0.0)
        N = -N;
    float3 V = normalize(-P);

    float2 pixelsPerMeter = p.focal * 0.5 * float2(p.size) / -P.z;
    if (p.radius * max(pixelsPerMeter.x, pixelsPerMeter.y) < 1.5)
    {
        output[id.xy] = float4(1, N);
        return;
    }
    float noiseSlice = hash12(id.xy, p.frameNumber & 63u);
    float noiseStep = hash12(id.xy + 17, (p.frameNumber & 63u) + 91u);
    float visibility = 0.0, openWeight = 0.0;
    float3 bent = N * float(p.slices);
    float falloffRange = max(p.falloff * p.radius, 1e-3);
    for (uint s = 0; s < p.slices; s++)
    {
        float phi = (float(s) + noiseSlice) / float(p.slices) * kAoPi;
        float2 dir = float2(cos(phi), sin(phi));
        float3 dir3 = float3(dir.x, -dir.y, 0.0);   // screen y points down, view y up
        float2 projected = dir * pixelsPerMeter;
        float screenRadius = min(p.radius * length(projected), 256.0);
        float2 screenDir = normalize(projected);
        float3 orthoDir = dir3 - dot(dir3, V) * V;
        float3 axis = normalize(cross(dir3, V));
        float3 projN = N - axis * dot(N, axis);
        float projLen = length(projN);
        float signN = sign(dot(orthoDir, projN));
        float cosN = saturate(dot(projN, V) / max(projLen, 1e-5));
        float n = signN * acos(cosN);
        float lowPlus = cos(n + kAoPi * 0.5);
        float lowMinus = cos(n - kAoPi * 0.5);
        float hPlus = lowPlus, hMinus = lowMinus;
        for (uint k = 0; k < p.steps; k++)
        {
            float t = (float(k) + noiseStep) / float(p.steps);
            float2 off = screenDir * (t * t * screenRadius + 1.0);
            for (int side = 0; side < 2; side++)
            {
                int2 sp = px + int2(round(side == 0 ? off : -off));
                if (any(sp < 0) || any(sp >= int2(p.size)))
                    continue;
                bool sv;
                float3 S = viewPosition(depthTex, sp, invSize, p.focal, sv);
                if (!sv)
                    continue;
                float3 delta = S - P;
                // Pixel rounding moves the sample off the slice. Points in or behind the
                // tangent plane cannot obstruct its upper hemisphere, even at grazing angles.
                // A one-pixel depth derivative extrapolates float rounding error over the offset.
                float slopeError = 4.0e-7 * length(float2(sp - px));
                if (dot(delta, N) <= (1e-6 + slopeError) * -P.z) continue;
                float dist = length(delta);
                float w = saturate((p.radius - dist) / falloffRange);
                float shc = dot(delta / max(dist, 1e-5), V);
                if (side == 0)
                    hPlus = max(hPlus, lerp(lowPlus, shc, w));
                else
                    hMinus = max(hMinus, lerp(lowMinus, shc, w));
            }
        }
        float aMinus = -acos(clamp(hMinus, -1.0, 1.0));
        float aPlus = acos(clamp(hPlus, -1.0, 1.0));
        aMinus = n + clamp(aMinus - n, -kAoPi * 0.5, kAoPi * 0.5);
        aPlus = n + clamp(aPlus - n, -kAoPi * 0.5, kAoPi * 0.5);
        float sinN = sin(n);
        float arcMinus = (cosN + 2.0 * aMinus * sinN - cos(2.0 * aMinus - n)) * 0.25;
        float arcPlus = (cosN + 2.0 * aPlus * sinN - cos(2.0 * aPlus - n)) * 0.25;
        // Evaluate the unoccluded arc over these same slices. A finite set of projected
        // directions does not integrate to exactly one away from the optical axis.
        openWeight += projLen * (cosN + n * sinN);
        visibility += projLen * (arcMinus + arcPlus);
        float mid = (aMinus + aPlus) * 0.5;
        float3 sliceDir = normalize(orthoDir);
        // Only rotate the normal by the change relative to each unblocked slice.
        bent += (V * (cos(mid) - cosN) + sliceDir * (sin(mid) - sinN)) * projLen;
    }
    visibility = openWeight > 1e-6 ? visibility / openWeight : 1.0;
    bent = dot(bent, bent) > 1e-10 ? normalize(bent) : N;
    output[id.xy] = float4(saturate(visibility), bent);
}
