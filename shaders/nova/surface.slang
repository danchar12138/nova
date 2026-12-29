// nova/surface: the material surface of a visibility buffer pixel (instance, triangle) rebuilt with perspective-correct barycentrics. Shared by
// the resolve pass (shading) and the hybrid G-buffer pass (guides for ray traced lighting and denoisers), so both see the same normals, albedo and roughness.
import nova.common;
import nova.footprint;
import nova.pbr;
import nova.envlight;
import nova.decals;
import nova.vgeo;
import nova.matfx;
import nova.vtex;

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

float4 sampleSlotRaw(MaterialData m, uint slot, float4 uv, float4 duvdx, float4 duvdy, float4 fallback)
{
    if (m.tex[slot] == kInvalid)
        return fallback;
    if (vtIsVirtual(m.tex[slot]))
        return vtSample(m.tex[slot], m.sampler[slot], matSlotUv(m, slot, uv), matSlotDuv(m, slot, duvdx), matSlotDuv(m, slot, duvdy));
    return texture2D(m.tex[slot]).SampleGrad(samplerState(m.sampler[slot]), matSlotUv(m, slot, uv), matSlotDuv(m, slot, duvdx), matSlotDuv(m, slot, duvdy));
}
float4 sampleSlotRaw(MaterialData m, uint slot, float2 uv, float2 duvdx, float2 duvdy, float4 fallback)
{
    return sampleSlotRaw(m, slot, float4(uv, uv), float4(duvdx, duvdx), float4(duvdy, duvdy), fallback);
}
float4 sampleSlot(MaterialData m, uint slot, float4 uv, float4 duvdx, float4 duvdy, float4 fallback)
{
    float4 value = sampleSlotRaw(m, slot, uv, duvdx, duvdy, fallback);
    if (slot == kTexMetalRough)
    {
        float4 metal = value;
        if (matUsesSeparateMetalness(m)) metal = sampleSlotRaw(matMetalnessData(m), slot, uv, duvdx, duvdy, fallback);
        return matMetalRoughChannels(m, value, metal, fallback);
    }
    return value;
}
float4 sampleSlot(MaterialData m, uint slot, float2 uv, float2 duvdx, float2 duvdy, float4 fallback)
{
    return sampleSlot(m, slot, float4(uv, uv), float4(duvdx, duvdx), float4(duvdy, duvdy), fallback);
}


/// Everything the passes need to know about the surface of one pixel.
struct SurfaceSample
{
    Surface s;             // base color (decals applied), metalness, roughness, normal (normal mapped), emission, occlusion, ...
    float3 position;       // world space
    float3 viewDir;        // unit, from the surface toward the camera
#ifdef NOVA_MIRROR_MOTION
    float4 previousPlane;
#endif
    float2 motion;         // uv units, previous = current + motion
    uint instanceFlags;
    uint materialFlags;    // MaterialData.flags (bit 1: unlit)
#ifdef NOVA_LOOK_DATA
    uint materialIndex;
#endif
    uint instanceId;       // visibility x
    uint triangle;         // visibility y
    float2 uv;
    float3 dpdx;
    float3 dpdy;
    float4 baseSample;     // base color with alpha, before decals
};

/// The pixel shows a virtual geometry cluster (the visibility value's top bit). A pipeline compiled with NOVA_NO_VG (a scene that never had a virtual mesh, the resolve
/// pass, renderer.ts) has none: the cluster pool fetch is compiled out. Likewise NOVA_NO_DECAL for decals.
bool isVirtualGeometryPixel(uint x)
{
#ifdef NOVA_NO_VG
    return false;
#else
    return (x & 0x80000000u) != 0;
#endif
}

bool decalsPossible(uint decalTable)
{
#ifdef NOVA_NO_DECAL
    return false;
#else
    return decalTable != kInvalid;
#endif
}

/// Primary motion and secondary visibility hits share the same geometry and perspective weights.
struct SurfaceTriangle
{
    InstanceData inst;
    Vertex v0, v1, v2;
    float3 w0, w1, w2;
    Barycentrics bary;
    float3 previous0, previous1, previous2; // object space, including tracked CPU edits and GPU deformation
};

SurfaceTriangle surfaceTriangle(uint2 vis, FrameData f, float2 pixelNdc, StructuredBuffer<InstanceData> instances, uint virtualGeometryTable)
{
    InstanceData inst;
    Vertex v0, v1, v2;
    uint3 idx = uint3(0, 0, 0);
    if (isVirtualGeometryPixel(vis.x))
    {
        // Virtual geometry: the triangle lives in a streamed page of the cluster pool.
        vgFetchTriangle(virtualGeometryTable, vis.x, vis.y, inst, v0, v1, v2);
    }
    else
    {
        inst = instances[vis.x - 1];
        ByteAddressBuffer vbuf = rawBuffer(inst.vertexBuffer);
        ByteAddressBuffer ibuf = rawBuffer(inst.indexBuffer);
        idx = ibuf.Load3(vis.y * 12);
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

    SurfaceTriangle t = {inst, v0, v1, v2, w0, w1, w2, bary, v0.position, v1.position, v2.position};
    if (inst.prevVertexBuffer != kInvalid)
    {
        ByteAddressBuffer pbuf = rawBuffer(inst.prevVertexBuffer);
        t.previous0 = asfloat(pbuf.Load3(idx.x * 16));
        t.previous1 = asfloat(pbuf.Load3(idx.y * 16));
        t.previous2 = asfloat(pbuf.Load3(idx.z * 16));
    }
    return t;
}

float4 previousClip(SurfaceTriangle t, FrameData f, float3 position)
{
    return mul(f.prevViewProj, mul(t.inst.prevWorld, float4(position, 1.0)));
}

/// Rebuilds the surface of pixel `id` from its visibility value `vis` (non-zero). `decalTable` is EnvData.decals (kInvalid: none).
SurfaceSample evalSurface(uint2 vis, uint2 id, FrameData f, float2 pixelNdc, StructuredBuffer<InstanceData> instances, StructuredBuffer<MaterialData> materials,
                          uint virtualGeometryTable, uint decalTable, float pixelVariance = 1.0)
{
    SurfaceSample o;
    SurfaceTriangle tri = surfaceTriangle(vis, f, pixelNdc, instances, virtualGeometryTable);
    InstanceData inst = tri.inst;
    Vertex v0 = tri.v0, v1 = tri.v1, v2 = tri.v2;
    float3 w0 = tri.w0, w1 = tri.w1, w2 = tri.w2;
    Barycentrics bary = tri.bary;
    float3 prevObject = interp3(tri.previous0, tri.previous1, tri.previous2, bary.lambda);
    o.motion = motionVector(f, pixelNdc, previousClip(tri, f, prevObject));
#ifdef NOVA_MIRROR_MOTION
    float3 e1 = mul(inst.prevWorld, float4(tri.previous1 - tri.previous0, 0)).xyz;
    float3 e2 = mul(inst.prevWorld, float4(tri.previous2 - tri.previous0, 0)).xyz;
    float3 planeN = normalize(cross(e1, e2));
    o.previousPlane = float4(planeN, -dot(planeN, mul(inst.prevWorld, float4(prevObject, 1)).xyz));
#endif
    float3 position = interp3(w0, w1, w2, bary.lambda);
    float3 dpdx = interp3(w0, w1, w2, bary.ddx);
    float3 dpdy = interp3(w0, w1, w2, bary.ddy);
    float2 uv = interp2(v0.uv0, v1.uv0, v2.uv0, bary.lambda);
    float2 duvdx = interp2(v0.uv0, v1.uv0, v2.uv0, bary.ddx);
    float2 duvdy = interp2(v0.uv0, v1.uv0, v2.uv0, bary.ddy);
    float2 uv1 = interp2(v0.uv1, v1.uv1, v2.uv1, bary.lambda);
    float2 dx1 = interp2(v0.uv1, v1.uv1, v2.uv1, bary.ddx);
    float2 dy1 = interp2(v0.uv1, v1.uv1, v2.uv1, bary.ddy);
    // Upscalers want textures sampled as if rendering at display resolution (mip bias log2(render / display)).
    float lodScale = f.ambientGround.w;

    float3x3 normalMatrix = float3x3(inst.normalRow0.xyz, inst.normalRow1.xyz, inst.normalRow2.xyz);
    float3 nObject = interp3(v0.normal, v1.normal, v2.normal, bary.lambda);
    float3 geometricNormal = normalize(cross(w1 - w0, w2 - w0));
    if ((inst.flags & kInstanceMirrored) != 0)
        geometricNormal = -geometricNormal;
    float3 n = all(nObject == 0.0) ? geometricNormal : normalize(mul(normalMatrix, nObject));
    float3 viewDir = cameraViewDirection(f, position);
    bool twoSided = (inst.flags & (kInstanceDoubleSided | kInstanceBackSide)) != 0;
    if (twoSided && dot(geometricNormal, viewDir) < 0.0)
    {
        n = -n;
        geometricNormal = -geometricNormal;
    }

    MaterialData m = materials[inst.material];
    // The tangent frame, when a normal map, a height map, anisotropy or a shading model needs it.
    float3 t = float3(1, 0, 0), bt = float3(0, 0, 1);
    float2 eyeOffset = float2(0, 0);
    float eyeHanded = 1.0;
    bool needFrame = matHasCoatNormal(m) || m.tex[kTexNormal] != kInvalid || m.tex[kTexHeight] != kInvalid || m.tex[kTexDetailNormal] != kInvalid || m.layerA.y > 0.0 || m.model != 0u;
    if (needFrame)
    {
        float3 tangent = interp3(v0.tangent.xyz, v1.tangent.xyz, v2.tangent.xyz, bary.lambda);
        float handed = v0.tangent.w;
        if (handed != 0.0)
        {
            t = normalize(mul((float3x3)inst.world, tangent));
            t = normalize(t - n * dot(n, t));
            bt = cross(n, t) * handed * (((inst.flags & kInstanceMirrored) != 0) ? -1.0 : 1.0);
        }
        else
        {
            // Cotangent frame from screen-space derivatives (Schueler).
            float3 dp2perp = cross(dpdy, n);
            float3 dp1perp = cross(n, dpdx);
            t = dp2perp * duvdx.x + dp1perp * duvdy.x;
            bt = dp2perp * duvdx.y + dp1perp * duvdy.y;
            float invmax = rsqrt(max(max(dot(t, t), dot(bt, bt)), 1e-20));
            t *= invmax;
            bt *= invmax;
        }
        float3 viewTS = float3(dot(viewDir, t), dot(viewDir, bt), dot(viewDir, n));
        if (m.tex[kTexHeight] != kInvalid && m.detail.x != 0.0)
        {
            if (matUsesUv1(m, kTexHeight)) {
                float3 heightT, heightB;
                matUvFrame(n, dpdx, dpdy, dx1, dy1, heightT, heightB);
                uv1 = matParallaxUv(m, uv1, dx1 * lodScale, dy1 * lodScale, float3(dot(viewDir, heightT), dot(viewDir, heightB), dot(viewDir, n)));
            } else uv = matParallaxUv(m, uv, duvdx * lodScale, duvdy * lodScale, viewTS);
        }
        if (isEyeModel(m.model))
        {
            eyeOffset = uv - float2(0.5, 0.5);
            eyeHanded = v0.tangent.w != 0.0 ? v0.tangent.w * (((inst.flags & kInstanceMirrored) != 0) ? -1.0 : 1.0) : 1.0;
            uv = matEyeUv(m, uv, viewTS);
        }
    }
    float4 uvPair = float4(uv, uv1);
    float4 dxPair = float4(duvdx, dx1) * lodScale;
    float4 dyPair = float4(duvdy, dy1) * lodScale;
    float4 baseSample;
#ifdef NOVA_ANTITILE
    if ((m.flags & kMatAntiTile) != 0u)
        baseSample = antiTileAlbedo(m, matUv(m, kTexBaseColor, uvPair), matUv(m, kTexBaseColor, dxPair), matUv(m, kTexBaseColor, dyPair), false);
    else
#endif
        baseSample = sampleSlot(m, kTexBaseColor, uvPair, dxPair, dyPair, float4(1, 1, 1, 1));
    float4 base = m.baseColor * baseSample;
#ifdef NOVA_VERTEX_ALPHA
    base.a *= matInterpolatedAlpha(m, v0.color.a, v1.color.a, v2.color.a, bary.lambda.yz);
#endif
    float4 mr = sampleSlot(m, kTexMetalRough, uvPair, dxPair, dyPair, float4(1, 1, 1, 1));
    float occlusion = lerp(1.0, sampleSlot(m, kTexOcclusion, uvPair, dxPair, dyPair, float4(1, 1, 1, 1)).r, m.occlusionStrength);
    float3 emission = m.emission.rgb * sampleSlot(m, kTexEmissive, uvPair, dxPair, dyPair, float4(1, 1, 1, 1)).rgb;
#ifdef NOVA_UNLIT_COLOR_MAP
    if ((m.flags & 2u) != 0u) emission *= baseSample.rgb;
#endif
    if ((m.flags & kMatVertexColors) != 0u)
    {
        // Vertex colors (Material.vertexColors) multiply the base color; unlit materials carry their color in the emission.
        float3 vc = interp3(v0.color.rgb, v1.color.rgb, v2.color.rgb, bary.lambda);
        if ((m.flags & 2u) != 0u)
            emission *= vc;
        else
            base.rgb *= vc;
    }

    float3 frameNormal = n;
    o.s = surfaceDefaults();
    float2 mapVariance = 0.0;
    float3 normalT = t, normalB = bt;
    if (matUsesUv1(m, kTexNormal))
        matUvFrame(n, dpdx, dpdy, dxPair.zw, dyPair.zw, normalT, normalB);
    if (m.tex[kTexNormal] != kInvalid || m.tex[kTexDetailNormal] != kInvalid)
    {
        float3 tn = float3(0, 0, 1);
        if (m.tex[kTexNormal] != kInvalid)
        {
            float4 normalSample = sampleSlot(m, kTexNormal, uvPair, dxPair, dyPair, float4(0.5, 0.5, 1, 1));
            mapVariance.x = mapFootprint(m, uvPair, dxPair, dyPair, normalT, normalB, matNormalScale(m), normalSample.w, m.extensionViews.w & 3u, o.s.baseAxis);
            tn = matNormalFromSample(m, normalSample.xyz);
            tn.xy *= matNormalScale(m);
        }
        tn = normalize(tn);
        float3 mapped = normalT * tn.x + normalB * tn.y + n * tn.z;
        if (m.tex[kTexDetailNormal] != kInvalid) {
            float3 detailT = t, detailB = bt;
            if (matUsesUv1(m, kTexDetailNormal))
                matUvFrame(n, dpdx, dpdy, dxPair.zw, dyPair.zw, detailT, detailB);
            float3 detail = matDetailSample(m, matUv(m, kTexDetailNormal, uvPair), matUv(m, kTexDetailNormal, dxPair), matUv(m, kTexDetailNormal, dyPair));
            mapped += (detailT * detail.x + detailB * detail.y) * m.detail.y;
        }
        n = normalize(mapped);
    }

    float roughness = saturate(m.roughness * mr.g);
    float metalness = saturate(m.metalness * mr.b);
    if ((m.flags & 2u) == 0 && decalsPossible(decalTable))
    {
        DecalSurface ds;
        ds.baseColor = base.rgb; ds.normal = n; ds.roughness = roughness; ds.metalness = metalness; ds.emission = emission;
        applyDecals(decalTable, id, position, dpdx, dpdy, geometricNormal, ds);
        base.rgb = ds.baseColor; n = ds.normal; roughness = ds.roughness; metalness = ds.metalness; emission = ds.emission;
    }

    float curvature = 0.0;
    if ((m.flags & kMatSpecularAA) != 0u)
    {
        // Analytic normal derivatives on this triangle only. Project the derivative
        // onto the tangent plane before dividing by the unnormalized normal length.
        float3 raw = mul(normalMatrix, nObject);
        float norm2 = dot(raw, raw);
        if (norm2 > 1e-16)
        {
            float invLength = rsqrt(norm2);
            float3 dx = mul(normalMatrix, interp3(v0.normal, v1.normal, v2.normal, bary.ddx)) * invLength;
            float3 dy = mul(normalMatrix, interp3(v0.normal, v1.normal, v2.normal, bary.ddy)) * invLength;
            curvature = normalFootprintVariance(dx - frameNormal * dot(frameNormal, dx), dy - frameNormal * dot(frameNormal, dy));
        }
    }
    o.s.baseColor = base.rgb;
    o.s.metalness = metalness;
    o.s.roughness = roughness;
    o.s.normal = n;
    if (matHasCoatNormal(m))
    {
        float4 texel = sampleSlot(matCoatNormalData(m), kTexNormal, uvPair, dxPair, dyPair, float4(0.5, 0.5, 1, 1));
        float3 coatT = t, coatB = bt;
        if (matUsesUv1(matCoatNormalData(m), kTexNormal))
            matUvFrame(frameNormal, dpdx, dpdy, dxPair.zw, dyPair.zw, coatT, coatB);
        mapVariance.y = mapFootprint(matCoatNormalData(m), uvPair, dxPair, dyPair, coatT, coatB, m.uvRot[2].ww, texel.w, (m.extensionViews.w >> 2u) & 3u, o.s.coatAxis);
        o.s.coatNormal = coatFrameNormal(m, texel.xyz, coatT, coatB, frameNormal);
    }
    o.s.geometricNormal = geometricNormal;
    o.s.occlusion = occlusion;
    o.s.emission = emission;
    o.s.coatWeight = m.coatWeight;
    o.s.coatRoughness = m.coatRoughness;
    o.s.ior = m.ior;
    o.s.opacity = base.a;
    applyMaterialExt(m, t, bt, o.s);
#ifdef NOVA_MATERIAL_ANISOTROPY_TEXTURE
    if (m.layerA.y > 0.0 && asuint(m.attenuationColor.w) != 0u)
    {
        MaterialData direction = matFrameView(m, asuint(m.attenuationColor.w));
        float3 texel = sampleSlot(direction, kTexNormal, uvPair, dxPair, dyPair, float4(1, 0.5, 1, 1)).rgb;
        applyAnisotropyMap(m, texel, t, bt, o.s);
    }
#endif
    applyGroundContact(inst, m, position.y, o.s);
    if (isEyeModel(m.model))
        o.s.eyeInfo = float4(eyeOffset, eyeHanded, 0);
    if (isHairModel(m.model))
        o.s.modelParams.w = interp2(v0.uv1, v1.uv1, v2.uv1, bary.lambda).x;   // the fibre radius (HairStrands writes it into uv1.x)
    float layerTransmission = applyMaterialLayerTextures(m, uvPair, dxPair, dyPair, o.s);
    filterPrimaryLobes(m, curvature * pixelVariance, mapVariance, o.s);
    o.s.transmission = layerTransmission;
    o.position = position;
    o.viewDir = viewDir;
    o.instanceFlags = inst.flags;
    o.materialFlags = m.flags;
#ifdef NOVA_LOOK_DATA
    o.materialIndex = inst.material;
#endif
    o.instanceId = vis.x;
    o.triangle = vis.y;
    o.uv = uv;
    o.dpdx = dpdx;
    o.dpdy = dpdy;
    o.baseSample = base;
    return o;
}

// The visibility guide and its environment must describe the same projection in both DI passes.
SurfaceSample rsReceiver(uint2 vis, uint2 id, FrameData f, StructuredBuffer<InstanceData> instances,
                         StructuredBuffer<MaterialData> materials, EnvData env)
{
    float2 ndc = (float2(id) + 0.5) * f.screen.zw * float2(2, -2) + float2(-1, 1);
    return evalSurface(vis, id, f, ndc, instances, materials, env.virtualGeometry, env.decals, residualPixelVariance(f));
}
