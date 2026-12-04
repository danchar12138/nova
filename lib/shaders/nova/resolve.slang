// Visibility-buffer resolve: one thread per pixel reads (instance, triangle), rebuilds perspective-correct barycentrics
// and their screen-space derivatives analytically, evaluates the material and lights, and writes exposed HDR radiance.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.shadowdata;

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<Texture2D<uint2>> visibility;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<Texture2D<float4>> dfg;
    DescriptorHandle<SamplerState> linearClamp;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<StructuredBuffer<ShadowData>> shadow;
    uint2 size;
};
ConstantBuffer<Params> p : register(b0);

struct Barycentrics
{
    float3 lambda;
    float3 ddx;   // d lambda / d pixel x
    float3 ddy;   // d lambda / d pixel y
};

Barycentrics computeBarycentrics(float4 c0, float4 c1, float4 c2, float2 pixelNdc, float2 pixelSizeNdc)
{
    float3 invW = rcp(float3(c0.w, c1.w, c2.w));
    float2 n0 = c0.xy * invW.x;
    float2 n1 = c1.xy * invW.y;
    float2 n2 = c2.xy * invW.z;
    float invDet = rcp(determinant(float3x3(float3(n0, 1), float3(n1, 1), float3(n2, 1))));
    float3 ddx = float3(n1.y - n2.y, n2.y - n0.y, n0.y - n1.y) * invDet * invW;
    float3 ddy = float3(n2.x - n1.x, n0.x - n2.x, n1.x - n0.x) * invDet * invW;
    float sx = ddx.x + ddx.y + ddx.z;
    float sy = ddy.x + ddy.y + ddy.z;
    float2 d = pixelNdc - n0;
    float interpInvW = invW.x + d.x * sx + d.y * sy;
    float interpW = rcp(interpInvW);
    Barycentrics b;
    b.lambda = interpW * (float3(invW.x, 0, 0) + d.x * ddx + d.y * ddy);
    b.ddx = interpW * (ddx - b.lambda * sx) * pixelSizeNdc.x;
    b.ddy = interpW * (ddy - b.lambda * sy) * pixelSizeNdc.y;
    return b;
}

float3 interp3(float3 a, float3 b, float3 c, float3 lambda) { return a * lambda.x + b * lambda.y + c * lambda.z; }
float2 interp2(float2 a, float2 b, float2 c, float3 lambda) { return a * lambda.x + b * lambda.y + c * lambda.z; }

float4 sampleSlot(MaterialData m, uint slot, float2 uv, float2 duvdx, float2 duvdy, float4 fallback)
{
    if (m.tex[slot] == kInvalid)
        return fallback;
    float4 t = m.uvTransform[slot];
    return texture2D(m.tex[slot]).SampleGrad(samplerState(m.sampler[slot]), uv * t.xy + t.zw, duvdx * t.xy, duvdy * t.xy);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    FrameData f = p.frame[0];
    float exposure = f.environment.z > 0.5 ? p.exposureState[0].x * f.environment.w : f.environment.w;
    uint2 vis = p.visibility.Load(int3(id.xy, 0));
    float2 pixelNdc = (float2(id.xy) + 0.5) * f.screen.zw * float2(2, -2) + float2(-1, 1);
    float3 viewRay = normalize(mul(f.invViewProj, float4(pixelNdc, 0.001, 1.0)).xyz / mul(f.invViewProj, float4(pixelNdc, 0.001, 1.0)).w - f.cameraPosition.xyz);

    if (vis.x == 0)
    {
        // Sky: ambient radiance (the environment replaces this when one is set).
        EnvData skyEnv = p.env[0];
        float3 sky = f.background.a > 1.5 && skyEnv.present != 0 ? envSpecular(skyEnv, viewRay, 0.0)
                   : f.background.a > 0.0 ? f.background.rgb : f.ambient.rgb / kPi;
        p.output[id.xy] = float4(sky * exposure, 1.0);
        return;
    }

    InstanceData inst = p.instances[vis.x - 1];
    ByteAddressBuffer vbuf = rawBuffer(inst.vertexBuffer);
    ByteAddressBuffer ibuf = rawBuffer(inst.indexBuffer);
    uint3 idx = ibuf.Load3(vis.y * 12);
    Vertex v0 = loadVertex(vbuf, idx.x);
    Vertex v1 = loadVertex(vbuf, idx.y);
    Vertex v2 = loadVertex(vbuf, idx.z);

    float3 w0 = mul(inst.world, float4(v0.position, 1)).xyz;
    float3 w1 = mul(inst.world, float4(v1.position, 1)).xyz;
    float3 w2 = mul(inst.world, float4(v2.position, 1)).xyz;
    float4 c0 = mul(f.viewProj, float4(w0, 1));
    float4 c1 = mul(f.viewProj, float4(w1, 1));
    float4 c2 = mul(f.viewProj, float4(w2, 1));
    Barycentrics bary = computeBarycentrics(c0, c1, c2, pixelNdc, f.screen.zw * float2(2, -2));

    float3 position = interp3(w0, w1, w2, bary.lambda);
    float3 dpdx = interp3(w0, w1, w2, bary.ddx);
    float3 dpdy = interp3(w0, w1, w2, bary.ddy);
    float2 uv = interp2(v0.uv0, v1.uv0, v2.uv0, bary.lambda);
    float2 duvdx = interp2(v0.uv0, v1.uv0, v2.uv0, bary.ddx);
    float2 duvdy = interp2(v0.uv0, v1.uv0, v2.uv0, bary.ddy);

    float3x3 normalMatrix = float3x3(inst.normalRow0.xyz, inst.normalRow1.xyz, inst.normalRow2.xyz);
    float3 nObject = interp3(v0.normal, v1.normal, v2.normal, bary.lambda);
    float3 geometricNormal = normalize(cross(w1 - w0, w2 - w0));
    if ((inst.flags & kInstanceMirrored) != 0)
        geometricNormal = -geometricNormal;
    float3 n = all(nObject == 0.0) ? geometricNormal : normalize(mul(normalMatrix, nObject));
    float3 viewDir = normalize(f.cameraPosition.xyz - position);
    bool twoSided = (inst.flags & (kInstanceDoubleSided | kInstanceBackSide)) != 0;
    if (twoSided && dot(geometricNormal, viewDir) < 0.0)
    {
        n = -n;
        geometricNormal = -geometricNormal;
    }

    MaterialData m = p.materials[inst.material];
    float4 baseSample = sampleSlot(m, kTexBaseColor, uv, duvdx, duvdy, float4(1, 1, 1, 1));
    float4 base = m.baseColor * baseSample;
    float4 mr = sampleSlot(m, kTexMetalRough, uv, duvdx, duvdy, float4(1, 1, 1, 1));
    float occlusion = lerp(1.0, sampleSlot(m, kTexOcclusion, uv, duvdx, duvdy, float4(1, 1, 1, 1)).r, m.occlusionStrength);
    float3 emission = m.emission.rgb * sampleSlot(m, kTexEmissive, uv, duvdx, duvdy, float4(1, 1, 1, 1)).rgb;

    if (m.tex[kTexNormal] != kInvalid)
    {
        float3 tn = sampleSlot(m, kTexNormal, uv, duvdx, duvdy, float4(0.5, 0.5, 1, 1)).xyz * 2.0 - 1.0;
        tn.xy *= m.normalScale;
        float3 t, b;
        float3 tangent = interp3(v0.tangent.xyz, v1.tangent.xyz, v2.tangent.xyz, bary.lambda);
        float handed = v0.tangent.w;
        if (handed != 0.0)
        {
            t = normalize(mul((float3x3)inst.world, tangent));
            t = normalize(t - n * dot(n, t));
            b = cross(n, t) * handed * (((inst.flags & kInstanceMirrored) != 0) ? -1.0 : 1.0);
        }
        else
        {
            // Cotangent frame from screen-space derivatives (Schueler).
            float3 dp2perp = cross(dpdy, n);
            float3 dp1perp = cross(n, dpdx);
            t = dp2perp * duvdx.x + dp1perp * duvdy.x;
            b = dp2perp * duvdx.y + dp1perp * duvdy.y;
            float invmax = rsqrt(max(dot(t, t), dot(b, b)));
            t *= invmax;
            b *= invmax;
        }
        n = normalize(t * tn.x + b * tn.y + n * tn.z);
    }

    // Debug views (Renderer.debugView): 1 normal, 2 base color, 3 roughness/metalness/occlusion, 4 world position, 5 uv, 6 instance, 7 triangle, 8 geometric normal.
    uint view = f.flags & 15u;
    if (view != 0)
    {
        float3 c = float3(0, 0, 0);
        if (view == 1) c = n * 0.5 + 0.5;
        else if (view == 2) c = base.rgb;
        else if (view == 3) c = float3(m.roughness * mr.g, m.metalness * mr.b, occlusion);
        else if (view == 4) c = frac(position);
        else if (view == 5) c = float3(frac(uv), 0);
        else if (view == 6) c = float3(frac(sin(float(vis.x) * float3(12.9898, 78.233, 37.719)) * 43758.5453));
        else if (view == 7) c = float3(frac(sin(float(vis.y) * float3(12.9898, 78.233, 37.719)) * 43758.5453));
        else if (view == 8) c = geometricNormal * 0.5 + 0.5;
        p.output[id.xy] = float4(c * exposure, 1.0);
        return;
    }
    if ((m.flags & 2u) != 0)
    {
        p.output[id.xy] = float4(emission * exposure, 1.0);
        return;
    }

    Surface s;
    s.baseColor = base.rgb;
    s.metalness = saturate(m.metalness * mr.b);
    s.roughness = saturate(m.roughness * mr.g);
    s.normal = n;
    s.geometricNormal = geometricNormal;
    s.occlusion = occlusion;
    s.emission = emission;
    s.coatWeight = m.coatWeight;
    s.coatRoughness = m.coatRoughness;
    s.ior = m.ior;
    s.opacity = base.a;

    Texture2D<float4> dfgTable = p.dfg;
    SamplerState dfgSampler = p.linearClamp;
    BsdfInputs b = makeBsdf(s, viewDir, dfgTable, dfgSampler);

    float3 color = float3(0, 0, 0);
    // Sun.
    if (f.sunRadiance.w > 0.0)
    {
        float visibility = 1.0;
        if ((inst.flags & kInstanceReceiveShadow) != 0)
            visibility = sunShadow(p.shadow[0], position, geometricNormal, -mul(f.view, float4(position, 1.0)).z, float2(id.xy), f.frameIndex);
        color += evalDirect(b, f.sunDirection.xyz, f.sunRadiance.rgb) * visibility;
    }
    // Local lights.
    for (uint i = 0; i < f.lightCount; i++)
    {
        LightData light = p.lights[i];
        float3 l = light.direction;   // directional lights: direction toward the light
        float atten = 1.0;
        if (light.type != 2)
        {
            float3 toLight = light.position - position;
            float dist2 = max(dot(toLight, toLight), 1e-4);
            float dist = sqrt(dist2);
            l = toLight / dist;
            atten = rangeWindow(dist, light.range) / dist2;
            if (light.type == 1)
            {
                float cd = dot(-l, light.direction);
                atten *= smoothstep(light.spotCosOuter, light.spotCosInner, cd);
            }
        }
        if (atten > 0.0)
            color += evalDirect(b, l, light.color * atten);
    }
    // Uniform ambient / environment placeholder (radiance = illuminance / pi).
    float3 ambientRadiance = f.ambient.rgb / kPi;
    float3 fssEss = b.f0 * b.dfg.x + b.dfg.y;
    color += ambientRadiance * (b.diffuse + fssEss + b.fmsEms) * occlusion;
    EnvData env = p.env[0];
    if (env.present != 0)
    {
        float3 irradiance = envIrradiance(env, n);
        float3 reflected = reflect(-viewDir, n);
        float3 specular = envSpecular(env, reflected, s.roughness);
        float specOcc = specularOcclusion(b.nov, occlusion, s.roughness);
        color += (irradiance * (b.diffuse + b.fmsEms) * occlusion) + specular * fssEss * specOcc;
    }
    color += emission;
    p.output[id.xy] = float4(color * exposure, 1.0);
}
