// Forward pass module: draws one instance with vertex pulling and shades it with the same lighting as the opaque resolve.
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
// See docs/architecture/render.md and examples/09-slang-material.
__exported import nova.common;
__exported import nova.pbr;
__exported import nova.envlight;
__exported import nova.shadowdata;
__exported import nova.lighting;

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
    uint instanceIndex;
};

struct VsOut
{
    float4 position : SV_Position;
    float3 world : TEXCOORD0;
    float3 normal : TEXCOORD1;
    float4 tangent : TEXCOORD2;
    float2 uv0 : TEXCOORD3;
    float2 uv1 : TEXCOORD4;
};

/// What a material sees at the shaded pixel.
struct MaterialInput
{
    float3 position;       // world space, meters
    float3 normal;         // interpolated shading normal, unit, facing the viewer
    float3 viewDir;        // toward the camera
    float4 tangent;        // world-space tangent (xyz) and handedness (w, 0 = none)
    float2 uv0;
    float2 uv1;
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
    Surface s;
    s.baseColor = float3(0.8, 0.8, 0.8);
    s.metalness = 0.0;
    s.roughness = 0.5;
    s.normal = float3(0, 1, 0);
    s.geometricNormal = float3(0, 1, 0);
    s.occlusion = 1.0;
    s.emission = float3(0, 0, 0);
    s.coatWeight = 0.0;
    s.coatRoughness = 0.0;
    s.ior = 1.5;
    s.opacity = 1.0;
    return s;
}

VsOut forwardVertex(ForwardParams fp, uint vertexId)
{
    InstanceData inst = fp.instances[fp.instanceIndex];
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
    return o;
}

float4 sampleSlotPs(MaterialData m, uint slot, float2 uv, float2 duvdx, float2 duvdy, float4 fallback)
{
    if (m.tex[slot] == kInvalid)
        return fallback;
    float4 t = m.uvTransform[slot];
    return texture2D(m.tex[slot]).SampleGrad(samplerState(m.sampler[slot]), uv * t.xy + t.zw, duvdx * t.xy, duvdy * t.xy);
}

/// The engine's own material model (MeshStandardMaterial and friends): reads MaterialData and its texture slots.
struct StandardMaterial : IMaterial
{
    Surface evaluate(MaterialInput i)
    {
        MaterialData m = i.data;
        Surface s = defaultSurface();
        float4 base = m.baseColor * sampleSlotPs(m, kTexBaseColor, i.uv0, i.duvdx, i.duvdy, float4(1, 1, 1, 1));
        float4 mr = sampleSlotPs(m, kTexMetalRough, i.uv0, i.duvdx, i.duvdy, float4(1, 1, 1, 1));
        float3 n = i.normal;
        if (m.tex[kTexNormal] != kInvalid)
        {
            float3 tn = sampleSlotPs(m, kTexNormal, i.uv0, i.duvdx, i.duvdy, float4(0.5, 0.5, 1, 1)).xyz * 2.0 - 1.0;
            tn.xy *= m.normalScale;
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
            n = normalize(t * tn.x + b * tn.y + n * tn.z);
        }
        s.baseColor = base.rgb;
        s.metalness = saturate(m.metalness * mr.b);
        s.roughness = saturate(m.roughness * mr.g);
        s.normal = n;
        s.occlusion = lerp(1.0, sampleSlotPs(m, kTexOcclusion, i.uv0, i.duvdx, i.duvdy, float4(1, 1, 1, 1)).r, m.occlusionStrength);
        s.emission = m.emission.rgb * sampleSlotPs(m, kTexEmissive, i.uv0, i.duvdx, i.duvdy, float4(1, 1, 1, 1)).rgb;
        s.coatWeight = m.coatWeight;
        s.coatRoughness = m.coatRoughness;
        s.ior = m.ior;
        s.opacity = base.a;
        return s;
    }
};

float4 forwardPixel<M : IMaterial>(ForwardParams fp, M material, VsOut v, bool frontFace)
{
    InstanceData inst = fp.instances[fp.instanceIndex];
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
    mi.duvdx = ddx(v.uv0);
    mi.duvdy = ddy(v.uv0);
    mi.time = asfloat(f.pad0);
    mi.data = md;

    Surface s = material.evaluate(mi);
    s.geometricNormal = n;
    if (md.alphaCutoff > 0.0 && s.opacity < md.alphaCutoff)
        discard;
    float exposure = f.environment.z > 0.5 ? fp.exposureState[0].x * f.environment.w : f.environment.w;
    if ((md.flags & 2u) != 0)
        return float4(s.emission * exposure, s.opacity);
    LightingResources res;
    res.lights = fp.lights; res.env = fp.env; res.shadow = fp.shadow; res.dfg = fp.dfg; res.linearClamp = fp.linearClamp;
    float3 color = shadeSurface(s, mi.viewDir, v.world, (inst.flags & kInstanceReceiveShadow) != 0, uint2(v.position.xy), f, res, float4(0, 0, 0, 0), float4(1, 1, 1, 1), float4(1, 1, 1, 1));
    return float4(color * exposure, s.opacity);
}
