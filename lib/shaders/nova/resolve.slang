// Visibility-buffer resolve: one thread per pixel reads (instance, triangle), rebuilds perspective-correct barycentrics
// and their screen-space derivatives analytically, evaluates the material and lights, and writes exposed HDR radiance.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.shadowdata;
import nova.lighting;
import nova.ddgidata;
import nova.decals;
import nova.ssr;
import nova.vgeo;
#ifdef NOVA_RT
import nova.rtscene;
import nova.rtreflect;
#endif

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<Texture2D<uint2>> visibility;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<RWTexture2D<float2>> motion;
    DescriptorHandle<Texture2D<float4>> dfg;
    DescriptorHandle<SamplerState> linearClamp;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<StructuredBuffer<ShadowData>> shadow;
    DescriptorHandle<Texture2D<float4>> ao;   // GTAO result (x = visibility)
#ifdef NOVA_RT
    DescriptorHandle<RaytracingAccelerationStructure> tlas;
#else
    uint2 tlas;
#endif
    uint flags;   // bit 0: ambient occlusion on, bit 1: ray traced reflections on, bit 2: ray traced local light shadows on, bit 3: ray traced sun shadows on, bit 4: screen space reflections on
    float aoPower;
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

// Motion in uv units (where this pixel was in the previous frame = uv + motion). Both frames are compared without jitter.
float2 motionVector(FrameData f, float2 pixelNdc, float4 prevClip)
{
    float2 currentNdc = pixelNdc - f.jitter.xy * f.screen.zw * float2(2, -2);
    return (prevClip.xy / prevClip.w - currentNdc) * float2(0.5, -0.5);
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
        // Sky: the scene background color, or the environment map; black when neither is set (as in Three.js).
        EnvData skyEnv = p.env[0];
        float3 sky = f.background.a > 1.5 && skyEnv.present != 0 ? envSpecular(skyEnv, viewRay, 0.0)
                   : f.background.a > 0.0 ? f.background.rgb : float3(0.0, 0.0, 0.0);
        p.output[id.xy] = float4(sky * exposure, 1.0);
        p.motion[id.xy] = motionVector(f, pixelNdc, mul(f.prevViewProj, float4(viewRay, 0.0)));
        return;
    }

    InstanceData inst;
    Vertex v0, v1, v2;
    if ((vis.x & 0x80000000u) != 0)
    {
        // Virtual geometry: the triangle lives in a streamed page of the cluster pool.
        vgFetchTriangle(p.env[0].virtualGeometry, vis.x, vis.y, inst, v0, v1, v2);
    }
    else
    {
        inst = p.instances[vis.x - 1];
        ByteAddressBuffer vbuf = rawBuffer(inst.vertexBuffer);
        ByteAddressBuffer ibuf = rawBuffer(inst.indexBuffer);
        uint3 idx = ibuf.Load3(vis.y * 12);
        v0 = loadVertex(vbuf, idx.x);
        v1 = loadVertex(vbuf, idx.y);
        v2 = loadVertex(vbuf, idx.z);
    }

    float3 w0 = mul(inst.world, float4(v0.position, 1)).xyz;
    float3 w1 = mul(inst.world, float4(v1.position, 1)).xyz;
    float3 w2 = mul(inst.world, float4(v2.position, 1)).xyz;
    float4 c0 = mul(f.viewProj, float4(w0, 1));
    float4 c1 = mul(f.viewProj, float4(w1, 1));
    float4 c2 = mul(f.viewProj, float4(w2, 1));
    Barycentrics bary = computeBarycentrics(c0, c1, c2, pixelNdc, f.screen.zw * float2(2, -2));

    float3 position = interp3(w0, w1, w2, bary.lambda);
    float2 motionUv = motionVector(f, pixelNdc, mul(f.prevViewProj, mul(inst.prevWorld, float4(interp3(v0.position, v1.position, v2.position, bary.lambda), 1.0))));
    p.motion[id.xy] = motionUv;
    float3 dpdx = interp3(w0, w1, w2, bary.ddx);
    float3 dpdy = interp3(w0, w1, w2, bary.ddy);
    float2 uv = interp2(v0.uv0, v1.uv0, v2.uv0, bary.lambda);
    float2 duvdx = interp2(v0.uv0, v1.uv0, v2.uv0, bary.ddx);
    float2 duvdy = interp2(v0.uv0, v1.uv0, v2.uv0, bary.ddy);
    // Upscalers want textures sampled as if rendering at display resolution (mip bias log2(render / display)).
    float lodScale = f.ambientGround.w;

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
    float4 baseSample = sampleSlot(m, kTexBaseColor, uv, duvdx * lodScale, duvdy * lodScale, float4(1, 1, 1, 1));
    float4 base = m.baseColor * baseSample;
    float4 mr = sampleSlot(m, kTexMetalRough, uv, duvdx * lodScale, duvdy * lodScale, float4(1, 1, 1, 1));
    float occlusion = lerp(1.0, sampleSlot(m, kTexOcclusion, uv, duvdx * lodScale, duvdy * lodScale, float4(1, 1, 1, 1)).r, m.occlusionStrength);
    float3 emission = m.emission.rgb * sampleSlot(m, kTexEmissive, uv, duvdx * lodScale, duvdy * lodScale, float4(1, 1, 1, 1)).rgb;

    if (m.tex[kTexNormal] != kInvalid)
    {
        float3 tn = sampleSlot(m, kTexNormal, uv, duvdx * lodScale, duvdy * lodScale, float4(0.5, 0.5, 1, 1)).xyz * 2.0 - 1.0;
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

    float roughness = saturate(m.roughness * mr.g);
    float metalness = saturate(m.metalness * mr.b);
    if ((m.flags & 2u) == 0 && p.env[0].decals != kInvalid)
    {
        DecalSurface ds;
        ds.baseColor = base.rgb; ds.normal = n; ds.roughness = roughness; ds.metalness = metalness; ds.emission = emission;
        applyDecals(p.env[0].decals, id.xy, position, dpdx, dpdy, geometricNormal, ds);
        base.rgb = ds.baseColor; n = ds.normal; roughness = ds.roughness; metalness = ds.metalness; emission = ds.emission;
    }

    // Debug views (Renderer.debugView): 1 normal, 2 base color, 3 roughness/metalness/occlusion, 4 world position, 5 uv, 6 instance, 7 triangle, 8 geometric normal.
    uint view = f.flags & 63u;
    if (view != 0)
    {
        float3 c = float3(0, 0, 0);
        if (view == 1) c = n * 0.5 + 0.5;
        else if (view == 2) c = base.rgb;
        else if (view == 3) c = float3(roughness, metalness, occlusion);
        else if (view == 4) c = frac(position);
        else if (view == 5) c = float3(frac(uv), 0);
        else if (view == 6) c = float3(frac(sin(float(vis.x) * float3(12.9898, 78.233, 37.719)) * 43758.5453));
        else if (view == 7) c = float3(frac(sin(float(vis.y) * float3(12.9898, 78.233, 37.719)) * 43758.5453));
        else if (view == 8) c = geometricNormal * 0.5 + 0.5;
        else if (view == 12) c = emission;
        else if (view == 13) c = float3(1.0 - exp(-length(f.cameraPosition.xyz - position) / 40.0), 0, 0) + float3(0, 0.5 * frac(length(f.cameraPosition.xyz - position)), 0);
        else if (view == 14) c = float3(motionUv * float2(1, -1) * 60.0 + 0.5, 0.5);
        else if (view == 15)
        {
            uint n = p.env[0].decals != kInvalid ? decalTileCount(p.env[0].decals, id.xy) : 0;
            c = n == 0 ? float3(0, 0, 0) : lerp(float3(0, 0.3, 1), float3(1, 0.2, 0), saturate(float(n - 1) / 7.0));
        }
        else if (view == 16) c = roughness.xxx;
        else if (view == 17) c = metalness.xxx;
        else if (view >= 9 && view <= 11)
        {
            // 9: diffuse indirect light from the probes (white surface), 10: probe coverage, 11: ambient occlusion.
            StructuredBuffer<DdgiData> ddgiBuffer = DescriptorHandle<StructuredBuffer<DdgiData>>(uint2(p.env[0].ddgi, 0));
            DdgiData dd = ddgiBuffer[0];
            float4 gi = dd.head.x != 0 ? ddgiIrradiance(dd, position, n, viewDir) : float4(0, 0, 0, 0);
            Texture2D<float4> aoTex = p.ao;
            float3 flat = (p.flags & 1u) != 0 ? aoTex.Load(int3(id.xy, 0)).xxx : float3(1, 1, 1);
            c = view == 9 ? gi.rgb * 3.14159 : (view == 10 ? float3(gi.a, gi.a, gi.a) : flat) / max(exposure, 1e-9);
        }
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
    s.metalness = metalness;
    s.roughness = roughness;
    s.normal = n;
    s.geometricNormal = geometricNormal;
    s.occlusion = occlusion;
    s.emission = emission;
    s.coatWeight = m.coatWeight;
    s.coatRoughness = m.coatRoughness;
    s.ior = m.ior;
    s.opacity = base.a;

    if ((p.flags & 1u) != 0)
    {
        Texture2D<float4> aoTex = p.ao;
        float ao = pow(max(aoTex.Load(int3(id.xy, 0)).x, 1e-3), p.aoPower);
        // Multi bounce approximation (Jimenez et al.): bright surfaces receive light bounced between the occluders.
        float albedo = luminance(s.baseColor);
        float ga = 2.0404 * albedo - 0.3324, gb = -4.7951 * albedo + 0.6417, gc = 2.7552 * albedo + 0.6903;
        s.occlusion *= max(ao, ((ao * ga + gb) * ao + gc) * ao);
    }
    float4 reflection = float4(0, 0, 0, 0);
    float4 lightShadowA = float4(1, 1, 1, 1), lightShadowB = float4(1, 1, 1, 1);
    float sunRay = -1.0;
#ifdef NOVA_RT
    if ((p.flags & 12u) != 0)
    {
        RtScene shadowScene;
        shadowScene.instances = p.instances;
        shadowScene.materials = p.materials;
        shadowScene.lights = p.lights;
        shadowScene.env = p.env;
        shadowScene.tlas = p.tlas;
        shadowScene.linearClamp = p.linearClamp;
        if ((p.flags & 4u) != 0)
            traceLocalShadows(shadowScene, position, geometricNormal, id.xy, f, lightShadowA, lightShadowB);
        if ((p.flags & 8u) != 0 && f.sunRadiance.w > 0.0 && (inst.flags & kInstanceReceiveShadow) != 0)
            sunRay = traceSunShadow(shadowScene, position, geometricNormal, id.xy, f);
    }
    if ((p.flags & 2u) != 0 && s.roughness < 0.65)
    {
        RtScene sc;
        sc.instances = p.instances;
        sc.materials = p.materials;
        sc.lights = p.lights;
        sc.env = p.env;
        sc.tlas = p.tlas;
        sc.linearClamp = p.linearClamp;
        StructuredBuffer<DdgiData> rtDdgi = DescriptorHandle<StructuredBuffer<DdgiData>>(uint2(p.env[0].ddgi, 0));
        Texture2D<float4> rtDfg = p.dfg;
        SamplerState rtSampler = p.linearClamp;
        reflection = traceReflection(sc, position, geometricNormal, s.normal, viewDir, s.roughness, id.xy, f, rtDdgi[0], rtDfg, rtSampler);
        reflection.a *= 1.0 - smoothstep(0.5, 0.65, s.roughness);   // rough surfaces fade to the probes and the environment
    }
#endif
    if ((p.flags & 16u) != 0 && reflection.a == 0.0 && s.roughness < 0.65 && p.env[0].ssr != kInvalid)
    {
        SamplerState ssrSampler = p.linearClamp;
        SsrResult hit = ssrReflection(p.env[0].ssr, f, position, geometricNormal, s.normal, viewDir, s.roughness, id.xy, ssrSampler);
        reflection = float4(hit.color.rgb / max(exposure, 1e-9) * 1.0, hit.color.a);
        reflection.a *= 1.0 - smoothstep(0.5, 0.65, s.roughness);
    }
    LightingResources res;
    res.lights = p.lights; res.env = p.env; res.shadow = p.shadow; res.dfg = p.dfg; res.linearClamp = p.linearClamp;
    float3 color = shadeSurface(s, viewDir, position, (inst.flags & kInstanceReceiveShadow) != 0, id.xy, f, res, reflection, lightShadowA, lightShadowB, sunRay);
    p.output[id.xy] = float4(color * exposure, 1.0);
}
