// Forward pass module: draws one instance with vertex pulling and shades it with the same lighting as the opaque resolve.
// Raw pixel colors: return forwardColor(p.engine, i, rgba) to also handle the motion draw.
// Used for transparent objects (sorted back to front) and for SlangMaterial. A material is a type implementing IMaterial:
//
//   import nova.forward;
//   struct MaterialParams { float4 tint; }                       // optional, up to 64 bytes, set from SlangMaterial.params
//   struct Params { ForwardParams engine; MaterialParams material; }
//   ConstantBuffer<Params> p : register(b0);
//   struct MyMaterial : IMaterial { Surface evaluate(MaterialInput i) { Surface s = defaultSurface(); /* fill it */ return s; } }
//   [shader("vertex")] VsOut vsMain(uint id : SV_VertexID) { return forwardVertex(p.engine, id); }
//   [shader("pixel")] float4 psMain(VsOut i, bool front : SV_IsFrontFace) : SV_Target { MyMaterial m; return forwardPixel(p.engine, m, i, front); }
//
__exported import nova.common;
import nova.vtex;
__exported import nova.pbr;
__exported import nova.envlight;
__exported import nova.shadowdata;
__exported import nova.lighting;
import nova.lightshadow;

/// Engine-provided parameters of every forward draw (the first field of the pass's root constants).
struct ForwardParams
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<StructuredBuffer<ShadowData>> shadow;
    DescriptorHandle<Texture2D<float4>> dfg;
    DescriptorHandle<SamplerState> linearClamp;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    uint instanceIndex;   // the top bit (kHazeFlag) is set by the engine on blended draws that apply fog and aerial perspective, the next one (kMotionFlag) on the draws of the motion vector pass; read the index with forwardInstance()
};

static const uint kHazeFlag = 0x80000000u;
/// Set by the engine on the second draw of every forward object, which writes its motion vector (see forwardPixel) into the motion target instead of shading.
static const uint kMotionFlag = 0x40000000u;

/// Index of the drawn instance in `ForwardParams.instances`.
uint forwardInstance(ForwardParams fp)
{
    return fp.instanceIndex & ~(kHazeFlag | kMotionFlag);
}

Texture3D<float4> texture3D(uint index) { return DescriptorHandle<Texture3D<float4>>(uint2(NonUniformResourceIndex(index), 0)); }

/// Fog and aerial perspective at a blended surface (opaque ones get them from the post effects, which read the depth buffer; blended surfaces
/// write no depth). The same volumes and formulas as nova/atmo_apply and nova/fog_apply, evaluated at the surface's own depth. `color` is the
/// exposed radiance of the surface, the result too. The table is written by lib/nova/render/haze.ts.
float3 applyHaze(EnvData env, FrameData f, SamplerState samp, float3 color, float3 world, float2 pixel, float exposure)
{
    if (env.haze == kInvalid)
        return color;
    ByteAddressBuffer table = rawBuffer(env.haze);
    float d = -mul(f.view, float4(world, 1.0)).z;   // distance along the view axis, like the linear depth the post effects read
    float2 uv = pixel * f.screen.zw;
    uint scatterIndex = table.Load(4);
    uint transIndex = table.Load(8);
    if (scatterIndex != kInvalid && transIndex != kInvalid)
    {
        float4 aerial = asfloat(table.Load4(32));   // km per meter, last slice km, focal x, focal y
        float3 ray = float3((uv.x * 2.0 - 1.0) / aerial.z, (1.0 - uv.y * 2.0) / aerial.w, -1.0);
        float tKm = d * length(ray) * aerial.x;
        float w = sqrt(saturate(tKm / aerial.y));
        float w0 = 0.5 / 32.0;   // kAerialSize
        float fade = saturate(w / w0);
        float3 coord = float3(uv, max(w, w0));
        float3 inscatter = texture3D(scatterIndex).SampleLevel(samp, coord, 0).rgb * fade;
        float3 t = lerp(float3(1, 1, 1), texture3D(transIndex).SampleLevel(samp, coord, 0).rgb, fade);
        color = color * t + inscatter * exposure;
    }
    uint fogIndex = table.Load(0);
    if (fogIndex != kInvalid)
    {
        float3 range = asfloat(table.Load3(16));   // near, far, slices
        float w = saturate(log(max(d, range.x) / range.x) / log(range.y / range.x));
        Texture3D<float4> volume = texture3D(fogIndex);
        float4 fogSample;
        if (w * range.z < 1.0)
            fogSample = lerp(float4(0, 0, 0, 1), volume.SampleLevel(samp, float3(uv, 0.5 / range.z), 0), w * range.z);
        else
            fogSample = volume.SampleLevel(samp, float3(uv, w - 0.5 / range.z), 0);
        color = color * fogSample.a + fogSample.rgb * exposure;
    }
    return color;
}

struct VsOut
{
    float4 position : SV_Position;
    float3 world : TEXCOORD0;
    float3 normal : TEXCOORD1;
    float4 tangent : TEXCOORD2;
    float2 uv0 : TEXCOORD3;
    float2 uv1 : TEXCOORD4;
    float3 color : TEXCOORD5;
#ifdef NOVA_VERTEX_ALPHA
    float vertexAlpha : TEXCOORD8;
#endif
    float4 tangent1 : TEXCOORD7;  // UV1 triangle frame, interpolated with the normal
    float4 prevClip : TEXCOORD6;   // the point's clip position in the previous frame (unjittered): the motion vector
};

/// Motion pass for a custom surface after the same discard tests as its color pass.
/// Update prevClip along with position when deforming vertices. For alpha blending the
/// motion takes over as the visible surface contribution rises from 40% to 60%.
float4 forwardMotion(ForwardParams fp, VsOut v, float share = 1.0)
{
    FrameData f = fp.frame[0];
    float2 pixelNdc = v.position.xy * f.screen.zw * float2(2, -2) + float2(-1, 1);
    float2 motion = v.prevClip.w > 1e-4 ? motionVector(f, pixelNdc, v.prevClip) : float2(0, 0);
    return float4(motion, 0.0, smoothstep(0.4, 0.6, share));
}

/// For a project psMain returning final linear RGBA instead of calling forwardPixel.
/// A bare RGBA return would also write red and green into the UV motion target.
float4 forwardColor(ForwardParams fp, VsOut v, float4 rgba)
{
    if ((fp.instanceIndex & kMotionFlag) != 0) return forwardMotion(fp, v, rgba.a);
    return rgba;
}

/// What a material sees at the shaded pixel.
struct MaterialInput
{
    float3 position;       // world space, meters
    float3 normal;         // interpolated shading normal, unit, facing the viewer
    float3 viewDir;        // toward the camera
    float4 tangent;        // world-space tangent (xyz) and handedness (w, 0 = none)
    float2 uv0;
    float2 uv1;
    float4 tangent1;        // UV1 tangent and handedness, 0 when no independent frame is needed
    float3 color;          // interpolated vertex color (linear rgb, white without a `color` attribute); the engine's materials apply it when MaterialData.flags has kMatVertexColors
    float2 duvdx;          // screen-space derivatives of uv0
    float2 duvdy;
    float time;            // seconds since the application started
    MaterialData data;     // the engine's material record (base color, texture slots...)
};

interface IMaterial
{
    Surface evaluate(MaterialInput i);
}

/// A Surface with neutral values: grey dielectric, rough 0.5, opaque.
Surface defaultSurface()
{
    return surfaceDefaults();
}

VsOut forwardVertex(ForwardParams fp, uint vertexId)
{
    InstanceData inst = fp.instances[forwardInstance(fp)];
    uint vertexIndex = rawBuffer(inst.indexBuffer).Load(vertexId * 4);
    Vertex v = loadVertex(rawBuffer(inst.vertexBuffer), vertexIndex);
    FrameData f = fp.frame[0];
    float3x3 normalMatrix = float3x3(inst.normalRow0.xyz, inst.normalRow1.xyz, inst.normalRow2.xyz);
    float4 world = mul(inst.world, float4(v.position, 1.0));
    VsOut o;
    o.position = mul(f.viewProj, world);
    o.world = world.xyz;
    o.normal = all(v.normal == 0.0) ? float3(0, 0, 0) : normalize(mul(normalMatrix, v.normal));
    o.tangent = float4(normalize(mul((float3x3)inst.world, v.tangent.xyz)), v.tangent.w);
    o.uv0 = v.uv0;
    o.uv1 = v.uv1;
    o.tangent1 = float4(0);
#ifdef NOVA_MATERIAL_UV1
    MaterialData md = fp.materials[inst.material];
    bool coatUv1 = matHasCoatNormal(md) && matUsesUv1(matCoatNormalData(md), kTexNormal);
    if (matUsesUv1(md, kTexNormal) || matUsesUv1(md, kTexDetailNormal) || matUsesUv1(md, kTexHeight) || coatUv1) {
        ByteAddressBuffer vb = rawBuffer(inst.vertexBuffer), ib = rawBuffer(inst.indexBuffer);
        uint3 indices = ib.Load3((vertexId / 3u) * 12u);
        Vertex a = loadVertex(vb, indices.x), b = loadVertex(vb, indices.y), c = loadVertex(vb, indices.z);
        float3 e1 = mul((float3x3)inst.world, b.position - a.position), e2 = mul((float3x3)inst.world, c.position - a.position);
        float3 n = all(o.normal == 0.0) ? normalize(cross(e1, e2)) : o.normal;
        float3 t, bitangent;
        matTriangleUvFrame(n, e1, e2, b.uv1 - a.uv1, c.uv1 - a.uv1, t, bitangent);
        o.tangent1 = float4(t, dot(cross(n, t), bitangent) < 0.0 ? -1.0 : 1.0);
    }
#endif
    o.color = v.color.rgb;
#ifdef NOVA_VERTEX_ALPHA
    o.vertexAlpha = v.color.a;
#endif
    // Where this point was last frame: tracked CPU edits and GPU deformation retain previous positions, the others only have the world matrix moving.
    float3 prevObject = v.position;
    if (inst.prevVertexBuffer != kInvalid)
        prevObject = asfloat(rawBuffer(inst.prevVertexBuffer).Load3(vertexIndex * 16));
    o.prevClip = mul(f.prevViewProj, mul(inst.prevWorld, float4(prevObject, 1.0)));
    return o;
}

float4 sampleSlotPsRaw(MaterialData m, uint slot, float4 uv, float4 duvdx, float4 duvdy, float4 fallback)
{
    if (m.tex[slot] == kInvalid)
        return fallback;
    if (vtIsVirtual(m.tex[slot]))
        return vtSample(m.tex[slot], m.sampler[slot], matSlotUv(m, slot, uv), matSlotDuv(m, slot, duvdx), matSlotDuv(m, slot, duvdy));
    return texture2D(m.tex[slot]).SampleGrad(samplerState(m.sampler[slot]), matSlotUv(m, slot, uv), matSlotDuv(m, slot, duvdx), matSlotDuv(m, slot, duvdy));
}
float4 sampleSlotPsRaw(MaterialData m, uint slot, float2 uv, float2 duvdx, float2 duvdy, float4 fallback)
{
    return sampleSlotPsRaw(m, slot, float4(uv, uv), float4(duvdx, duvdx), float4(duvdy, duvdy), fallback);
}
float4 sampleSlotPs(MaterialData m, uint slot, float4 uv, float4 duvdx, float4 duvdy, float4 fallback)
{
    float4 value = sampleSlotPsRaw(m, slot, uv, duvdx, duvdy, fallback);
    if (slot == kTexMetalRough)
    {
        float4 metal = value;
        if (matUsesSeparateMetalness(m)) metal = sampleSlotPsRaw(matMetalnessData(m), slot, uv, duvdx, duvdy, fallback);
        return matMetalRoughChannels(m, value, metal, fallback);
    }
    return value;
}
float4 sampleSlotPs(MaterialData m, uint slot, float2 uv, float2 duvdx, float2 duvdy, float4 fallback)
{
    return sampleSlotPs(m, slot, float4(uv, uv), float4(duvdx, duvdx), float4(duvdy, duvdy), fallback);
}


/// The engine's own material model (MeshStandardMaterial and friends): reads MaterialData and its texture slots.
struct StandardMaterial : IMaterial
{
    Surface evaluate(MaterialInput i)
    {
        MaterialData m = i.data;
        Surface s = defaultSurface();
        float4 uvPair = float4(i.uv0, i.uv1), dxPair = float4(i.duvdx, ddx(i.uv1)), dyPair = float4(i.duvdy, ddy(i.uv1));
        float4 baseSample = sampleSlotPs(m, kTexBaseColor, uvPair, dxPair, dyPair, float4(1, 1, 1, 1));
        float4 base = m.baseColor * baseSample;
        float4 mr = sampleSlotPs(m, kTexMetalRough, uvPair, dxPair, dyPair, float4(1, 1, 1, 1));
        float3 n = i.normal;
        if (m.tex[kTexNormal] != kInvalid || matHasCoatNormal(m))
        {
            float3 t, b;
            if (i.tangent.w != 0.0)
            {
                t = normalize(i.tangent.xyz - n * dot(n, i.tangent.xyz));
                b = cross(n, t) * i.tangent.w;
            }
            else
            {
                float3 dpdx = ddx(i.position), dpdy = ddy(i.position);
                float3 dp2perp = cross(dpdy, n);
                float3 dp1perp = cross(n, dpdx);
                t = dp2perp * i.duvdx.x + dp1perp * i.duvdy.x;
                b = dp2perp * i.duvdx.y + dp1perp * i.duvdy.y;
                float invmax = rsqrt(max(max(dot(t, t), dot(b, b)), 1e-20));
                t *= invmax;
                b *= invmax;
            }
            if (matHasCoatNormal(m))
            {
                float3 texel = sampleSlotPs(matCoatNormalData(m), kTexNormal, uvPair, dxPair, dyPair, float4(0.5, 0.5, 1, 1)).xyz;
                float3 coatT = t, coatB = b;
                if (matUsesUv1(matCoatNormalData(m), kTexNormal)) {
                    coatT = normalize(i.tangent1.xyz - n * dot(n, i.tangent1.xyz));
                    coatB = cross(n, coatT) * i.tangent1.w;
                }
                s.coatNormal = coatFrameNormal(m, texel, coatT, coatB, n);
            }
            if (m.tex[kTexNormal] != kInvalid)
            {
                float3 tn = matNormalFromSample(m, sampleSlotPs(m, kTexNormal, uvPair, dxPair, dyPair, float4(0.5, 0.5, 1, 1)).xyz);
                tn.xy *= matNormalScale(m);
                float3 normalT = t, normalB = b;
                if (matUsesUv1(m, kTexNormal)) {
                    normalT = normalize(i.tangent1.xyz - n * dot(n, i.tangent1.xyz));
                    normalB = cross(n, normalT) * i.tangent1.w;
                }
                n = normalize(normalT * tn.x + normalB * tn.y + n * tn.z);
            }
        }
        s.baseColor = base.rgb;
        s.metalness = saturate(m.metalness * mr.b);
        s.roughness = saturate(m.roughness * mr.g);
        s.normal = n;
        s.occlusion = lerp(1.0, sampleSlotPs(m, kTexOcclusion, uvPair, dxPair, dyPair, float4(1, 1, 1, 1)).r, m.occlusionStrength);
        s.emission = m.emission.rgb * sampleSlotPs(m, kTexEmissive, uvPair, dxPair, dyPair, float4(1, 1, 1, 1)).rgb;
#ifdef NOVA_UNLIT_COLOR_MAP
        if ((m.flags & 2u) != 0u) s.emission *= baseSample.rgb;
#endif
        if ((m.flags & kMatVertexColors) != 0u)
        {
            if ((m.flags & 2u) != 0u)
                s.emission *= i.color;
            else
                s.baseColor *= i.color;
        }
        s.coatWeight = m.coatWeight;
        s.coatRoughness = m.coatRoughness;
        s.ior = m.ior;
        s.opacity = base.a;
        float3 tt = float3(1, 0, 0), bb = float3(0, 0, 1);
        if (i.tangent.w != 0.0)
        {
            tt = normalize(i.tangent.xyz - i.normal * dot(i.normal, i.tangent.xyz));
            bb = cross(i.normal, tt) * i.tangent.w;
        }
        else
        {
            tt = normalize(abs(i.normal.y) < 0.99 ? cross(float3(0, 1, 0), i.normal) : cross(float3(1, 0, 0), i.normal));
            bb = cross(i.normal, tt);
        }
        applyMaterialExt(m, tt, bb, s);
#ifdef NOVA_MATERIAL_ANISOTROPY_TEXTURE
        if (m.layerA.y > 0.0 && asuint(m.attenuationColor.w) != 0u)
        {
            MaterialData direction = matFrameView(m, asuint(m.attenuationColor.w));
            float3 texel = sampleSlotPs(direction, kTexNormal, uvPair, dxPair, dyPair, float4(1, 0.5, 1, 1)).rgb;
            applyAnisotropyMap(m, texel, tt, bb, s);
        }
#endif
        s.transmission = applyMaterialLayerTextures(m, uvPair, dxPair, dyPair, s);
        return s;
    }
};

/// Light that reaches the camera through a transmissive surface (screen space refraction): the opaque scene sampled where the refracted
/// ray leaves the object, blurred by roughness, tinted by the base color and the volume attenuation, minus what the surface reflects.
/// Already scaled by the exposure (the scene copy is).
float3 refractedLight(ForwardParams fp, EnvData env, FrameData f, MaterialData md, Surface s, float3 tint, float3 viewDir, float3 position)
{
    float eta = 1.0 / max(s.ior, 1.0);
    float3 refracted = refract(-viewDir, s.normal, eta);
    if (all(refracted == 0.0))
        refracted = reflect(-viewDir, s.normal);   // total internal reflection cannot happen entering from air; guards NaNs
    float thickness = s.transmissionThickness;
    // Thin surfaces (thickness 0) do not bend the ray; thick ones move the exit point along the refracted direction.
    float3 exitPoint = position + refracted * thickness;
    float4 clip = mul(f.viewProj, float4(exitPoint, 1.0));
    float2 uv = clip.xy / max(clip.w, 1e-4) * float2(0.5, -0.5) + 0.5;
    uv = clamp(uv, 0.002, 0.998);
    ByteAddressBuffer table = rawBuffer(env.sceneColor);
    float lod = s.roughness * saturate(s.ior * 2.0 - 2.0) * 5.0;
    uint l0 = (uint)floor(lod);
    uint l1 = min(l0 + 1, 5u);
    SamplerState samp = fp.linearClamp;
    float3 a = texture2D(table.Load(l0 * 4)).SampleLevel(samp, uv, 0).rgb;
    float3 b = texture2D(table.Load(l1 * 4)).SampleLevel(samp, uv, 0).rgb;
    float3 background = lerp(a, b, lod - (float)l0);
    float3 transmitted = background * tint;
    // Beer-Lambert absorption over the path through the volume.
    if (md.transmission.z > 0.0 && thickness > 0.0)
    {
        float3 sigma = volumeAbsorption(md.attenuationColor.rgb, md.transmission.z);
        transmitted *= volumeTransmittance(sigma, thickness);
    }
    float nov = saturate(dot(s.normal, viewDir));
    float f0 = pow((s.ior - 1.0) / (s.ior + 1.0), 2.0);
    float fresnel = f0 + (1.0 - f0) * pow(1.0 - nov, 5.0);
    return transmitted * (1.0 - fresnel);
}

float4 forwardPixel<M : IMaterial>(ForwardParams fp, M material, VsOut v, bool frontFace)
{
    InstanceData inst = fp.instances[forwardInstance(fp)];
    bool doubleSided = (inst.flags & kInstanceDoubleSided) != 0;
    bool mirrored = (inst.flags & kInstanceMirrored) != 0;
    bool backSide = (inst.flags & kInstanceBackSide) != 0;
    bool facing = (frontFace != mirrored);
    if (!doubleSided && (backSide ? facing : !facing))
        discard;
    FrameData f = fp.frame[0];
    MaterialData md = fp.materials[inst.material];

    MaterialInput mi;
    mi.position = v.world;
    mi.viewDir = normalize(f.cameraPosition.xyz - v.world);
    float3 n = v.normal;
    if (all(n == 0.0))
        n = normalize(cross(ddy(v.world), ddx(v.world)));
    if (dot(n, mi.viewDir) < 0.0 && doubleSided)
        n = -n;
    mi.normal = n;
    mi.tangent = v.tangent;
    mi.uv0 = v.uv0;
    mi.uv1 = v.uv1;
    mi.tangent1 = v.tangent1;
    mi.color = v.color;
    mi.duvdx = ddx(v.uv0);
    mi.duvdy = ddy(v.uv0);
    mi.time = asfloat(f.pad0);
    mi.data = md;

    Surface s = material.evaluate(mi);
#ifdef NOVA_VERTEX_ALPHA
    if (matUsesVertexAlpha(md)) s.opacity *= v.vertexAlpha;
#endif
    s.geometricNormal = n;
    if (md.alphaCutoff > 0.0 && s.opacity < md.alphaCutoff)
        discard;
    if ((fp.instanceIndex & kMotionFlag) != 0)
    {
        float share = s.opacity;
        if (s.transmission > 0.0 && fp.env[0].sceneColor != kInvalid)
            share *= 1.0 - s.transmission;   // the transmitted share is the scene behind the glass
        return forwardMotion(fp, v, share);
    }
    float exposure = sceneExposure(f, fp.exposureState);
    bool haze = (fp.instanceIndex & kHazeFlag) != 0;
    if ((md.flags & 2u) != 0)
    {
        float3 unlit = s.emission * exposure;
        if (haze)
            unlit = applyHaze(fp.env[0], f, fp.linearClamp, unlit, v.world, v.position.xy, exposure);
        return float4(unlit, s.opacity);
    }
    LightingResources res;
    res.lights = fp.lights; res.env = fp.env; res.shadow = fp.shadow; res.dfg = fp.dfg; res.linearClamp = fp.linearClamp;
    float transmission = s.transmission;
    s.transmission = 0.0; // This pass accounts for the transmitted share below, not a second time in the BSDF.
    EnvData env = fp.env[0];
    float3 tint = s.baseColor;
    if (transmission > 0.0 && env.sceneColor != kInvalid)
        s.baseColor *= 1.0 - transmission;   // the transmitted share replaces the diffuse reflection
    else
        transmission = 0.0;
    float3 color = shadeSurface(s, mi.viewDir, v.world, (inst.flags & kInstanceReceiveShadow) != 0, uint2(v.position.xy), f, res, float4(0, 0, 0, 0), emptyShadowSet(), -1.0);
    float3 result = color * exposure;
    // The refracted background below comes from the copy of the scene that is already fogged at its own depth: only the surface's own light is hazed.
    if (haze)
        result = applyHaze(env, f, fp.linearClamp, result, v.world, v.position.xy, exposure);
    if (transmission > 0.0)
        result += transmission * refractedLight(fp, env, f, md, s, tint, mi.viewDir, v.world);
    return float4(result, s.opacity);
}
