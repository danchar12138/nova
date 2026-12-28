// nova/common: GPU scene data shared by every built-in pass (and available to user shaders: `import nova.common;`).
// The CPU side is engine/render/gpuscene.ts; keep the two in sync (sizes are asserted there).
static const uint kInvalid = 0xffffffffu;

// ---- bindless access by heap index -----------------------------------------------------------------------------------
// Resources are reached through indices into the shader-visible descriptor heap (GpuBuffer.srvIndex, GpuTexture.srvIndex).
ByteAddressBuffer rawBuffer(uint index) { return DescriptorHandle<ByteAddressBuffer>(uint2(NonUniformResourceIndex(index), 0)); }
Texture2D<float4> texture2D(uint index) { return DescriptorHandle<Texture2D<float4>>(uint2(NonUniformResourceIndex(index), 0)); }
SamplerState samplerState(uint index) { return DescriptorHandle<SamplerState>(uint2(NonUniformResourceIndex(index), 0)); }

// ---- per-frame constants (StructuredBuffer<FrameData>[0]) ------------------------------------------------------------
struct FrameData
{
    float4x4 view;
    float4x4 proj;
    float4x4 viewProj;
    float4x4 invViewProj;
    float4x4 prevViewProj;
    float4 cameraPosition;  // xyz meters, w = near plane
    float4 screen;          // width, height, 1/width, 1/height (pixels)
    float4 jitter;          // xy = this frame's projection jitter in pixels, zw = previous
    float4 sunDirection;    // xyz = direction TOWARD the sun (unit), w = angular radius (radians)
    float4 sunRadiance;     // rgb = illuminance (lux), w = shadow enabled
    float4 ambient;         // rgb = uniform ambient illuminance (lux)
    float4 environment;     // x = intensity, y = realtime ray sample luminance limit (0 = off), z = automatic exposure enabled, w = fixed exposure
    float4 background;      // rgb = radiance shown where nothing is drawn, a = 1 when set (else black)
    uint lightCount;
    uint frameIndex;
    uint flags;             // low 6: data view, bits 8..23: fraction of pixel variance covered by spatial shifts
    uint pad0;
    float4 ambientGround;   // rgb = ambient illuminance arriving from below (the ambient term blends ground -> sky by normal.y); w = texture LOD scale (min(1, render / display width))
};

// Parallel projections share a direction, pinhole projections share an origin.
bool parallelProjection(FrameData f) { return f.proj[3][3] != 0.0; }

float3 cameraViewDirection(FrameData f, float3 position)
{
    return parallelProjection(f) ? normalize(f.view[2].xyz) : normalize(f.cameraPosition.xyz - position);
}

float3 cameraRayOrigin(FrameData f, float2 pixelNdc)
{
    if (!parallelProjection(f)) return f.cameraPosition.xyz;
    float4 nearPoint = mul(f.invViewProj, float4(pixelNdc, 1.0, 1.0));
    return nearPoint.xyz / nearPoint.w;
}

float3 cameraRayDirection(FrameData f, float2 pixelNdc)
{
    float4 point = mul(f.invViewProj, float4(pixelNdc, 0.001, 1.0));
    return -cameraViewDirection(f, point.xyz / point.w);
}

float residualPixelVariance(FrameData f)
{
    return 1.0 - float((f.flags >> 8u) & 65535u) / 65535.0;
}

// Linear scene radiance to exposed RGB. Before histogram metering x is the automatic
// factor of this frame. After metering x targets the next frame and w retains this one.
float sceneExposure(FrameData f, DescriptorHandle<StructuredBuffer<float4>> state)
{
    return f.environment.z > 0.5 ? state[0].x * f.environment.w : f.environment.w;
}

// ---- scene instances (StructuredBuffer<InstanceData>) ----------------------------------------------------------------
struct InstanceData
{
    float4x4 world;
    float4x4 prevWorld;
    float4 normalRow0;      // xyz: inverse-transpose of the upper-left 3x3 of `world`; w: contact elevation in m
    float4 normalRow1;      // xyz: normal matrix; w: contact depth in m, zero disables
    float4 normalRow2;      // xyz: normal matrix; w: packed linear contact RGB 10:10:10
    float4 bounds;          // world-space bounding sphere: xyz center, w radius
    uint vertexBuffer;      // srv index of the vertex ByteAddressBuffer
    uint indexBuffer;       // srv index of the uint32 index ByteAddressBuffer
    uint material;
    uint indexCount;
    uint flags;             // bit 0: double sided, bit 1: mirrored (negative determinant), bit 2: back side only
    uint pad0;              // ray cutout buffer SRV + 1, zero for original geometry. Virtual records store scale here.
    uint prevVertexBuffer;  // srv index of the previous frame's deformed positions (float4 per vertex) of a tracked CPU or GPU deformation; kInvalid: none (motion = prevWorld x current position)
    uint instanceKey;       // stable project key within the mesh, or the local slot when unkeyed
};
static const uint kInstanceDoubleSided = 1u;
static const uint kInstanceMirrored = 2u;
static const uint kInstanceReceiveShadow = 8u;
static const uint kInstanceSkipLocalShadow = 512u;   // 64: virtual geometry; 128/256: sun caster routing
static const uint kInstanceCaster = 16u;   // draws into the shadow maps
static const uint kInstanceMain = 32u;     // drawn by the visibility pass (opaque)
static const uint kInstanceBackSide = 4u;

// ---- vertices: 64 bytes, read with ByteAddressBuffer loads -----------------------------------------------------------
static const uint kVertexStride = 64u;
struct Vertex
{
    float3 position;
    float3 normal;
    float4 tangent;
    float2 uv0;
    float2 uv1;
    float4 color;   // vertex color (linear rgb + alpha); white when the geometry has no `color` attribute
};

Vertex loadVertex(ByteAddressBuffer buf, uint index)
{
    uint o = index * kVertexStride;
    float4 a = asfloat(buf.Load4(o));       // position.xyz, normal.x
    float4 b = asfloat(buf.Load4(o + 16));  // normal.yz, uv0.xy
    float4 c = asfloat(buf.Load4(o + 32));  // tangent
    float4 d = asfloat(buf.Load4(o + 48));  // uv1.xy, vertex color (rg and ba as half2; all zero = none)
    Vertex v;
    v.position = a.xyz;
    v.normal = float3(a.w, b.x, b.y);
    v.uv0 = b.zw;
    v.tangent = c;
    v.uv1 = d.xy;
    uint2 cw = asuint(d.zw);
    v.color = (cw.x | cw.y) == 0u ? float4(1, 1, 1, 1) : float4(f16tof32(cw.x & 0xffffu), f16tof32(cw.x >> 16), f16tof32(cw.y & 0xffffu), f16tof32(cw.y >> 16));
    return v;
}

// ---- materials (StructuredBuffer<MaterialData>) ----------------------------------------------------------------------
// Texture slots hold srv indices (kInvalid = none); `samplers` packs one sampler heap index per slot.
struct MaterialData
{
    float4 baseColor;        // rgb linear, a = opacity
    float4 emission;         // rgb = emitted radiance (nit), a = project ray program number (0: built-in)
    float roughness;
    float metalness;
    float normalScale;
    float occlusionStrength;
    float alphaCutoff;       // > 0: alpha test
    float coatWeight;
    float coatRoughness;
    float ior;
    uint flags;              // bit 0: alpha blend, bit 1: unlit, bit 2: multiply by the vertex color (kMatVertexColors)
    uint model;              // shading model: 0 standard, 1 skin, 2 hair, 3 eye, 4 cloth, 5 leaf (see kModel*)
    float normalScaleY;     // independent normal-map Y scale, used by NOVA_NORMAL_SCALE_XY
    uint metalnessDescriptor; // optional 32-byte view, or kInvalid
    uint tex[10];            // baseColor, metalRoughness, normal, occlusion, emissive, coat, height, detail normal, transmission, sheen color
    uint sampler[10];
    float4 uvTransform[10];  // scale.xy, offset.xy per slot (rotation baked into the matrix below when needed)
    float4 transmission;     // x: transmission weight, y: thickness (m), z: attenuation distance (m, 0 = none), w: dispersion (20 / Abbe number)
    float4 attenuationColor; // rgb: color the light takes on after the attenuation distance; w: one-based anisotropy texture view (bits)
    float4 sheen;            // rgb: fuzz (sheen) color, w: weight
    float4 layerA;           // x: sheen roughness, y: specular anisotropy (0..1), z: anisotropy direction (radians in the uv plane), w: thin film weight
    float4 layerB;           // x: thin film ior, y: thin film thickness min (nm), z: max (nm), w: specular weight
    float4 specColorSss;     // rgb: specular color, w: subsurface weight
    float4 sssColor;         // rgb: subsurface (multiple scattering) color, w: subsurface radius (m, mean free path)
    float4 detail;           // x: height scale (uv units at full height), y: detail normal scale, z: detail uv tiling, w: coat ior
    float4 modelParams;      // shading model specific (hair: x shift, y azimuthal roughness; eye: x iris depth, y iris radius, z cornea ior)
    float4 uvRot[3];         // last zw: coat view + 1 (uint bits), scale; KHR_texture_transform rotation (radians) of slot s in uvRot[s / 4][s % 4]; 0 = none
    uint4 layerViews;        // one-based texture views: coat roughness, iridescence, specular weight, sheen roughness
    uint4 extensionViews;    // one-based texture views: volume thickness, specular color, iridescence thickness, then base/coat filter modes (2 bits each) and one-based direction SRV in bits 8..31
};
// Compile-time selection preserves declared scalar behavior in existing playable variants.
float2 matNormalScale(MaterialData m)
{
#ifdef NOVA_NORMAL_SCALE_XY
    return float2(m.normalScale, m.normalScaleY);
#else
    return float2(m.normalScale, m.normalScale);
#endif
}
static const uint kTexBaseColor = 0u, kTexMetalRough = 1u, kTexNormal = 2u, kTexOcclusion = 3u, kTexEmissive = 4u, kTexCoat = 5u, kTexHeight = 6u, kTexDetailNormal = 7u, kTexTransmission = 8u, kTexSheenColor = 9u;
// Individual roughness/metalness inputs use the existing slot for roughness and an optional bindless view for metalness.
static const uint kMatSeparateMetalRough = 64u, kMatMetalOnly = 128u, kMatRedScalars = 1024u;
bool matUsesMetalOnly(MaterialData m)
{
#ifdef NOVA_INDEPENDENT_METALNESS_MAP
    return (m.flags & kMatMetalOnly) != 0u;
#else
    return false;
#endif
}
bool matUsesSeparateMetalness(MaterialData m)
{
#ifdef NOVA_INDEPENDENT_METALNESS_MAP
    return (m.flags & kMatSeparateMetalRough) != 0u;
#else
    return false;
#endif
}
// Resolve independent scalar maps without resampling, repacking or changing texture storage.
float4 matMetalRoughChannels(MaterialData m, float4 first, float4 metal, float4 fallback)
{
    bool red = (m.flags & kMatRedScalars) != 0u;
    first.g = matUsesMetalOnly(m) ? fallback.g : (red ? first.r : first.g);
    first.b = red ? metal.r : metal.b;
    return first;
}
MaterialData matMetalnessData(MaterialData m)
{
#ifdef NOVA_INDEPENDENT_METALNESS_MAP
    if (m.metalnessDescriptor == kInvalid)
    {
        m.tex[kTexMetalRough] = kInvalid;
        return m;
    }
    ByteAddressBuffer view = rawBuffer(m.metalnessDescriptor);
    m.tex[kTexMetalRough] = view.Load(0);
    m.sampler[kTexMetalRough] = view.Load(4);
    m.uvTransform[kTexMetalRough] = asfloat(view.Load4(8));
    m.uvRot[0][1] = asfloat(view.Load(24));
#ifdef NOVA_MATERIAL_UV1
    m.flags = (m.flags & ~(1u << (16u + kTexMetalRough))) | ((view.Load(28) & 1u) << (16u + kTexMetalRough));
#endif
#endif
    return m;
}
// The ten slot rotations occupy words 116-125. A zero view means no independent coat frame.
bool matHasCoatNormal(MaterialData m)
{
#ifdef NOVA_COAT_NORMAL
    return m.coatWeight > 0.0 && asuint(m.uvRot[2].z) != 0u;
#else
    return false;
#endif
}
// Project an optional view onto the normal slot of a local copy, preserving the caller's material.
MaterialData matFrameView(MaterialData m, uint oneBased)
{
    ByteAddressBuffer view = rawBuffer(oneBased - 1u);
    m.tex[kTexNormal] = view.Load(0);
    m.sampler[kTexNormal] = view.Load(4);
    m.uvTransform[kTexNormal] = asfloat(view.Load4(8));
    m.uvRot[0][2] = asfloat(view.Load(24));
    m.extensionViews.w = (m.extensionViews.w & 255u) | (view.Load(28) & ~255u);
#ifdef NOVA_MATERIAL_UV1
    m.flags = (m.flags & ~(1u << (16u + kTexNormal))) | ((view.Load(28) & 1u) << (16u + kTexNormal));
#endif
    return m;
}
MaterialData matCoatNormalData(MaterialData m)
{
#ifdef NOVA_COAT_NORMAL
    return matFrameView(m, asuint(m.uvRot[2].z));
#else
    return m;
#endif
}
/// The uv of texture slot `slot`: glTF KHR_texture_transform (offset + rotation * (scale * uv)).
float2 matSlotUv(MaterialData m, uint slot, float2 uv)
{
    float4 t = m.uvTransform[slot];
    float2 p = uv * t.xy;
    float a = m.uvRot[slot >> 2u][slot & 3u];
    if (a != 0.0)
    {
        float c = cos(a), s = sin(a);
        p = float2(c * p.x - s * p.y, s * p.x + c * p.y);
    }
    return p + t.zw;
}
/// A uv derivative (screen space gradient) through the same transform (without the offset).
float2 matSlotDuv(MaterialData m, uint slot, float2 d)
{
    float2 p = d * m.uvTransform[slot].xy;
    float a = m.uvRot[slot >> 2u][slot & 3u];
    if (a != 0.0)
    {
        float c = cos(a), s = sin(a);
        p = float2(c * p.x - s * p.y, s * p.x + c * p.y);
    }
    return p;
}
// A float4 carries UV0 in xy and UV1 in zw. Legacy float2 helpers remain available to project shaders.
bool matUsesUv1(MaterialData m, uint slot)
{
#ifdef NOVA_MATERIAL_UV1
    return (m.flags & (1u << (16u + slot))) != 0u;
#else
    return false;
#endif
}
float2 matUv(MaterialData m, uint slot, float4 uv) { return matUsesUv1(m, slot) ? uv.zw : uv.xy; }
float2 matSlotUv(MaterialData m, uint slot, float4 uv) { return matSlotUv(m, slot, matUv(m, slot, uv)); }
float2 matSlotDuv(MaterialData m, uint slot, float4 derivative) { return matSlotDuv(m, slot, matUv(m, slot, derivative)); }

#ifdef NOVA_VERTEX_ALPHA
static const uint kMatVertexAlpha = 512u;
bool matUsesVertexAlpha(MaterialData m) { return (m.flags & kMatVertexAlpha) != 0u; }
// Difference form preserves a constant alpha exactly on the cutoff boundary.
float matInterpolatedAlpha(MaterialData m, float a, float b, float c, float2 b12)
{
    return matUsesVertexAlpha(m) ? a + (b - a) * b12.x + (c - a) * b12.y : 1.0;
}
#endif

// Pixel visibility and shadow coverage use the same material alpha and transformed coordinates.
bool matPassesCutout(MaterialData m, float4 uv, float vertexAlpha)
{
    if (m.alphaCutoff <= 0.0) return true;
    float alpha = m.baseColor.a;
#ifdef NOVA_VERTEX_ALPHA
    if (matUsesVertexAlpha(m)) alpha *= vertexAlpha;
#endif
    if (m.tex[kTexBaseColor] != kInvalid)
        alpha *= texture2D(m.tex[kTexBaseColor]).Sample(samplerState(m.sampler[kTexBaseColor]), matSlotUv(m, kTexBaseColor, uv)).a;
    return alpha >= m.alphaCutoff;
}
// Keep the original overload for project shaders with no color stream.
bool matPassesCutout(MaterialData m, float4 uv) { return matPassesCutout(m, uv, 1.0); }

// Cotangent frame for an independently selected UV set, including mirrored parameterizations.
void matUvFrame(float3 n, float3 e1, float3 e2, float2 d1, float2 d2, out float3 t, out float3 b)
{
    float uvScale = max(max(abs(d1.x), abs(d1.y)), max(abs(d2.x), abs(d2.y)));
    float edgeScale = max(max(max(abs(e1.x), abs(e1.y)), abs(e1.z)), max(max(abs(e2.x), abs(e2.y)), abs(e2.z)));
    if (uvScale > 0.0 && edgeScale > 0.0) {
        d1 /= uvScale; d2 /= uvScale; e1 /= edgeScale; e2 /= edgeScale;
        float det = d1.x * d2.y - d2.x * d1.y;
        if (det != 0.0) {
            float3 tr = (e1 * d2.y - e2 * d1.y) / det;
            float3 br = (e2 * d1.x - e1 * d2.x) / det;
            t = normalize(tr - n * dot(n, tr));
            b = cross(n, t) * (dot(cross(n, t), br) < 0.0 ? -1.0 : 1.0);
            if (all(isfinite(t)) && all(isfinite(b))) return;
        }
    }
    t = normalize(abs(n.y) < 0.99 ? cross(float3(0, 1, 0), n) : cross(float3(1, 0, 0), n));
    b = cross(n, t);
}

// Triangle equivalent of the ray hit's legacy UV0 frame for a second parameterization.
void matTriangleUvFrame(float3 n, float3 e1, float3 e2, float2 d1, float2 d2, out float3 t, out float3 b)
{
    float det = d1.x * d2.y - d2.x * d1.y;
    float r = abs(det) > 1e-12 ? 1.0 / det : 0.0;
    float3 tr = (e1 * d2.y - e2 * d1.y) * r;
    float3 br = (e2 * d1.x - e1 * d2.x) * r;
    t = normalize(tr - n * dot(n, tr));
    b = normalize(br - n * dot(n, br) - t * dot(t, br));
    if (!all(isfinite(t)) || !all(isfinite(b)))
        matUvFrame(n, e1, e2, float2(1, 0), float2(0, 1), t, b);
}

static const uint kMatSpecularAA = 1u << 13;
static const uint kMatVertexColors = 4u;
static const uint kMatCoatNormalRG = 256u; // independent BC5 decoding for the clear coat
static const uint kMatNormalRG = 8u;   // the normal map is BC5: only x and y are stored, z is rebuilt
static const uint kMatAntiTile = 32u;
/// Tangent-space normal of a normal-map sample (rgb as read). BC5 maps (kMatNormalRG) have no blue channel: z = sqrt(1 - x^2 - y^2).
float3 matNormalFromSample(MaterialData m, float3 texel)
{
    float3 tn = texel * 2.0 - 1.0;
    if ((m.flags & kMatNormalRG) != 0u)
        tn.z = sqrt(saturate(1.0 - dot(tn.xy, tn.xy)));
    return tn;
}
static const uint kModelStandard = 0u, kModelSkin = 1u, kModelHair = 2u, kModelEye = 3u, kModelCloth = 4u, kModelLeaf = 5u;

// The hair and eye models are the heaviest code of the shading (the fibre BSDF, the cornea caustic): a kernel pays the registers of its largest path whether a pixel
// takes it or not. A pipeline compiled with NOVA_NO_HAIR / NOVA_NO_EYE (the renderer does that for scenes without such materials, renderer.ts resolveDefines) has no
// pixel of that model, and these two tests are constant false, so the compiler drops everything behind them.
bool isHairModel(uint model)
{
#ifdef NOVA_NO_HAIR
    return false;
#else
    return model == kModelHair;
#endif
}

bool isEyeModel(uint model)
{
#ifdef NOVA_NO_EYE
    return false;
#else
    return model == kModelEye;
#endif
}

// ---- lights (StructuredBuffer<LightData>) ----------------------------------------------------------------------------
struct LightData
{
    float3 position;
    float range;             // meters; 0 = unlimited
    float3 color;            // linear RGB times intensity: candela for point/spot
    uint type;               // 0 point, 1 spot, 2 directional, 3 rectangle area light
    float3 direction;        // spot axis (unit, the way the light shines)
    float spotCosOuter;
    float spotCosInner;
    float radius;            // meters: spherical emitter (point and spot lights)
    uint flags;              // bit 0: rectangle light emits from both sides
    uint pad1;
    float3 right;            // light frame (unit): rectangle width axis, IES and cookie azimuth reference
    float halfWidth;         // rectangle half extents, meters
    float3 up;
    float halfHeight;
    uint ies;                // srv index of the IES profile (r = relative candela, u = azimuth, v = angle from the axis / pi), kInvalid: none
    uint cookie;             // srv index of the projected cookie texture (spot lights), kInvalid: none
    float cookieScale;       // 1 / tan(cone half angle)
    uint pad2;
    float4 pad3;
};

// Motion in uv units (shared by the resolve pass and the forward pass) (where this pixel was in the previous frame = uv + motion). Both frames are compared without jitter.
float2 motionVector(float2 currentNdc, float4 prevClip)
{
    // Directions at infinity under orthographic projection and points behind the previous camera
    // have no previous pixel. Keep their motion finite even under subsequent alpha blending.
    if (prevClip.w <= 1e-4) return float2(0, 0);
    return (prevClip.xy / prevClip.w - currentNdc) * float2(0.5, -0.5);
}

float2 motionVector(FrameData f, float2 pixelNdc, float4 prevClip)
{
    return motionVector(pixelNdc - f.jitter.xy * f.screen.zw * float2(2, -2), prevClip);
}

// ---- helpers ---------------------------------------------------------------------------------------------------------
float3 octDecode(float2 e)
{
    float3 n = float3(e.x, e.y, 1.0 - abs(e.x) - abs(e.y));
    float t = saturate(-n.z);
    n.xy += float2(n.x >= 0.0 ? -t : t, n.y >= 0.0 ? -t : t);
    return normalize(n);
}

float sq(float x) { return x * x; }
float luminance(float3 c) { return dot(c, float3(0.2126, 0.7152, 0.0722)); }
float3 srgbToLinear(float3 c) { return select(c <= 0.04045, c / 12.92, pow((c + 0.055) / 1.055, 2.4)); }
float3 linearToSrgb(float3 c) { return select(c <= 0.0031308, c * 12.92, 1.055 * pow(max(c, 0.0), 1.0 / 2.4) - 0.055); }
