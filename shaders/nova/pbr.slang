// nova/pbr: the OpenPBR BSDF used by every render mode: Lambert diffuse (with a subsurface wrap), GGX specular (height-correlated Smith, isotropic or
// anisotropic, optionally with thin film interference), a clear coat on top, a fuzz (sheen) layer on top of that, multiple-scattering energy
// compensation from a precomputed DFG table, and a hair model (shading model 2). The path tracers add transmission and the random walk subsurface
// scattering on top (nova/ptcore). All quantities are linear, photometric units are lux, candela and nit.
import nova.common;
import nova.footprint;

static const float kPi = 3.14159265358979;
static const float kMinRoughness = 0.045;

// Beer-Lambert parameters shared by paths, photons, reflections and forward transmission.
// A zero authored transmission means infinite extinction. Zero length still transmits one.
/// Extinction in 1/metre from a linear transmittance fraction and reference depth in metres.
float volumeAbsorptionCoefficient(float color, float depth)
{
    if (depth <= 0.0) return 0.0;
    if (color <= 0.0) return asfloat(0x7f800000u);
    if (color >= 1.0) return 0.0;
    return -log(min(color, 1.0)) / depth;
}

/// RGB extinction in 1/metre. A nonpositive reference depth disables absorption.
float3 volumeAbsorption(float3 color, float depth)
{
    return float3(volumeAbsorptionCoefficient(color.x, depth), volumeAbsorptionCoefficient(color.y, depth), volumeAbsorptionCoefficient(color.z, depth));
}

/// Dimensionless Beer-Lambert transmission over metres, including zero length and infinite extinction.
float volumeSegmentTransmittance(float sigma, float distance)
{
    if (distance <= 0.0 || sigma == 0.0) return 1.0;
    if (asuint(sigma) == 0x7f800000u) return 0.0;
    return exp(-sigma * distance);
}

/// RGB Beer-Lambert transmission from extinction in 1/metre over distance in metres.
float3 volumeTransmittance(float3 sigma, float distance)
{
    return float3(volumeSegmentTransmittance(sigma.x, distance), volumeSegmentTransmittance(sigma.y, distance), volumeSegmentTransmittance(sigma.z, distance));
}

struct Surface
{
    float2 footprintWeight;
    float4 baseAxis, coatAxis;
    float3 baseColor;
    float metalness;
    float roughness;      // perceptual
    float3 normal;        // shading normal, world space, unit
    float3 geometricNormal;
    float occlusion;
    float3 emission;
    float3 coatNormal;    // zero follows the final shading normal
    float coatWeight;
    float coatRoughness;
    float ior;
    float opacity;
    // OpenPBR layers beyond the P4 subset (surfaceDefaults(): all off)
    float coatIor;
    float specularWeight;
    float3 specularColor;
    float sheenWeight;
    float3 sheenColor;
    float sheenRoughness;
    float anisotropy;     // 0 isotropic .. 1
    float3 tangent;       // shading tangent (world space, rotated by the anisotropy direction); the strand direction of hair
    float thinFilm;       // weight of the thin film interference
    float thinFilmIor;
    float thinFilmThickness;   // nm
    float subsurface;     // weight of the subsurface diffuse
    float3 subsurfaceColor;
    float subsurfaceRadius;    // mean free path in metres
    float transmission;   // weight of the transmission (path tracers; the forward pass refracts through its own path)
    float3 transmissionColor;  // color the light takes on after `transmissionDepth`
    float transmissionDepth;   // metres, 0 = no absorption
    float transmissionThickness; // raster refraction thickness after the optional glTF map
    uint model;           // kModel*
    float4 modelParams;   // hair: x tilt of the cuticle (radians), y azimuthal width, w fibre radius (m); skin: z = 1 when the screen space scattering takes the diffuse light; eye: x iris depth, y iris radius, z cornea ior
    float4 eyeInfo;       // eye: xy planar uv offset from the iris center (before the iris parallax), z handedness of the tangent frame
};

// Integrated squared bilinear weights for uncorrelated texels are (2/3)^2.
float normalMapVariance(uint mode, float rms)
{
    return mode == 0u ? 0.0 : rms * rms * (mode == 2u ? 4.0 / 9.0 : 1.0);
}

// A half-size RG view starts at mip 1. The same UV gradients select corresponding levels.
// XYZ stores the major tangent axis, W the normalized eigenvalue difference.
float mapFootprint(MaterialData m, float4 uv, float4 dx, float4 dy, float3 t, float3 b,
                   float2 scale, float rms, uint mode, out float4 axis)
{
    axis = 0;
    uint view = m.extensionViews.w >> 8u;
    if (mode == 0u || view == 0u || (mode != 3u && rms <= 0.0)) return 0;
    float2 gx = matSlotDuv(m, kTexNormal, dx), gy = matSlotDuv(m, kTexNormal, dy);
    float4 stats = texture2D(view - 1u).SampleGrad(samplerState(m.sampler[kTexNormal]),
        matSlotUv(m, kTexNormal, uv), gx, gy);
    if (mode == 3u)
    {
        // BC5 stores only XY. The auxiliary view begins at mip one, so fade
        // its RMS to zero across the transition to resolved texels. Use the
        // minor footprint axis to avoid blurring oblique anisotropic samples.
        uint w, h;
        texture2D(m.tex[kTexNormal]).GetDimensions(w, h);
        float2 x = gx * float2(w, h), y = gy * float2(w, h);
        float a = dot(x, x), b = dot(y, y), c = dot(x, y);
        float minor2 = 0.5 * (a + b - length(float2(a - b, 2.0 * c)));
        rms = stats.b * saturate(0.5 * log2(max(1.0, minor2)));
    }
    float variance = normalMapVariance(mode == 3u ? 2u : mode, rms);
    if (variance <= 0.0) return 0;
    float2 q = (stats.rg * 255.0 - 128.0) / 127.0;
    // Suppress accidental orientation in small samples of isotropic noise.
    q *= smoothstep(0.25, 0.8, length(q)) / max(1.0, length(q));
    float xx = (1 + q.x) * scale.x * scale.x;
    float yy = (1 - q.x) * scale.y * scale.y;
    float2 delta = float2(xx - yy, 2 * q.y * scale.x * scale.y);
    float magnitude = length(delta);
    if (magnitude > 1e-7) {
        float2 v = delta.x >= 0 ? float2(magnitude + delta.x, delta.y) : float2(delta.y, magnitude - delta.x);
        axis = float4(t * v.x + b * v.y, saturate(magnitude / (xx + yy)));
    }
    return variance * 0.5 * (xx + yy);
}

// Independent coat normals have their own frame and variation. Curvature remains isotropic.
void filterPrimaryLobes(MaterialData m, float curvature, float2 maps, inout Surface s)
{
    if ((m.flags & kMatSpecularAA) == 0u) return;
    if (!matHasCoatNormal(m)) { maps.y = maps.x; s.coatAxis = s.baseAxis; }
    float2 variance = curvature + maps;
    float2 alpha = max(float2(s.roughness, s.coatRoughness), kMinRoughness);
    alpha *= alpha;
    float2 total = alpha * alpha + variance;
    s.footprintWeight = variance / total;
    s.baseAxis.w *= maps.x / total.x;
    s.coatAxis.w *= maps.y / total.y;
    s.roughness = roughnessFromVariance(s.roughness, variance.x);
    if (s.coatWeight > 0.0)
        s.coatRoughness = roughnessFromVariance(s.coatRoughness, variance.y);
}

Surface surfaceDefaults()
{
    Surface s;
    s.baseColor = float3(0.8, 0.8, 0.8);
    s.metalness = 0.0;
    s.footprintWeight = 0;
    s.baseAxis = s.coatAxis = 0;
    s.roughness = 0.5;
    s.normal = float3(0, 1, 0);
    s.geometricNormal = float3(0, 1, 0);
    s.occlusion = 1.0;
    s.emission = float3(0, 0, 0);
    s.coatNormal = float3(0, 0, 0);
    s.coatWeight = 0.0;
    s.coatRoughness = 0.0;
    s.ior = 1.5;
    s.opacity = 1.0;
    s.coatIor = 1.6;
    s.specularWeight = 1.0;
    s.specularColor = float3(1, 1, 1);
    s.sheenWeight = 0.0;
    s.sheenColor = float3(1, 1, 1);
    s.sheenRoughness = 0.3;
    s.anisotropy = 0.0;
    s.tangent = float3(1, 0, 0);
    s.thinFilm = 0.0;
    s.thinFilmIor = 1.4;
    s.thinFilmThickness = 400.0;
    s.subsurface = 0.0;
    s.subsurfaceColor = float3(1, 1, 1);
    s.subsurfaceRadius = 0.01;
    s.transmission = 0.0;
    s.transmissionColor = float3(1, 1, 1);
    s.transmissionDepth = 0.0;
    s.transmissionThickness = 0.0;
    s.model = 0;
    s.modelParams = float4(0.05, 0.3, 0, 0);
    s.eyeInfo = float4(0, 0, 1, 0);
    return s;
}

/// Specular albedo the hair gets in the lights' energy bookkeeping (the lobes themselves are evaluated by hairEval).
static const float kHairSpecAlbedo = 0.05;

struct BsdfInputs
{
    float2 footprintWeight;
    float4 baseAxis, coatAxis;
    float3 n;
    float3 v;
    float nov;
    float alpha;          // roughness^2 (isotropic part)
    float alphaX;         // along the tangent / bitangent (equal to alpha when isotropic)
    float alphaY;
    float3 tangent;
    float3 bitangent;
    float3 f0;            // for the image based lighting (includes the thin film at n.v)
    float3 f0base;        // without thin film
    float3 f90;
    float3 diffuse;       // diffuse albedo (what is left after the specular, coat and fuzz layers and the transmission took theirs)
    float3 diffuseFull;   // diffuse albedo without the transmission and subsurface split (the path tracers)
    float3 diffuseEnergy; // what the diffuse lobe keeps of the light, without the base color
    float3 energy;        // multi-scatter specular scale (>= 1)
    float3 fmsEms;        // multi-scatter energy added to the IBL specular
    float3 dfg;           // (A, B, Ess) from the DFG table: F0 * A + B = single scatter albedo
    float3 specAlbedo;    // directional albedo of the base specular lobe (with the coat and fuzz attenuation): the IBL multiplies with it
    float thinFilm;
    float thinFilmIor;
    float thinFilmThickness;
    float3 sheenColor;    // sheen color times weight (zero: no fuzz)
    float sheenAlpha;
    float3 sheenAlbedo;   // directional albedo of the fuzz layer
    float coat;           // weight (zero: no coat)
    float3 coatN;
    float coatNov;
    float coatAlpha;
    float coatF0;
    float coatAlbedo;     // directional albedo of the coat (IBL)
    float3 sssWrap;       // per channel wrap of the diffuse term (the subsurface approximation of the rasterizer and the hybrid mode)
    float subsurface;
    float transmission;
    float coatViewScale;  // what the coat takes from the base layers when seen from `v`
    float sheenViewScale;
    uint model;
    float3 hairColor;
    float hairRoughness;
    float hairTilt;
    float3 hairSigmaA;    // hair: absorption of the fibre (per fibre diameter), from the color (Chiang et al. 2016)
    float hairV0;         // hair: longitudinal variance of the R lobe (TT is a quarter of it, TRT four times)
    float hairS;          // hair: scale of the logistic azimuthal distribution
    float4 eyeParams;     // eye: the material's iris depth, iris radius, cornea ior
    float4 eyeInfo;       // eye: see Surface
    float3 eyeBitangent;  // eye: the tangent frame of the surface (b.tangent is the tangent)
    float hairMs;         // hair: weight of the multiple scattering approximation of the rasterizer and the hybrid mode (the path tracers trace it: 0)
    float hairEta;
};

float D_GGX(float noh, float alpha)
{
    float a2 = alpha * alpha;
    float d = noh * noh * (a2 - 1.0) + 1.0;
    return a2 / (kPi * d * d);
}

// Approximate the finite footprint with a normalized Gaussian slope lobe. Pure GGX
// broadening would add long tails even when the underlying surface is a mirror.
float D_filtered(float noh, float alpha, float weight, float3 n, float3 h, float4 axis)
{
    float ggx = D_GGX(noh, alpha);
    if (weight <= 0.0) return ggx;
    float cos2 = max(noh * noh, 1e-6);
    float a2 = alpha * alpha;
    float exponent = (1.0 - cos2) / a2;
    float area = a2;
    if (axis.w > 0.0) {
        float3 tangent = axis.xyz - n * dot(n, axis.xyz);
        float len2 = dot(tangent, tangent);
        if (len2 > 1e-12) {
            tangent *= rsqrt(len2);
            float2 p = float2(dot(tangent, h), dot(cross(n, tangent), h));
            float2 widths = a2 * float2(1 + axis.w, max(1 - axis.w, 1e-5));
            exponent = dot(p, p / widths);
            area = sqrt(widths.x * widths.y);
        }
    }
    float beckmann = exp(-exponent / cos2) / (kPi * area * cos2 * cos2);
    return lerp(ggx, beckmann, weight);
}

float D_GGX_Aniso(float noh, float toh, float boh, float ax, float ay)
{
    float d = toh * toh / (ax * ax) + boh * boh / (ay * ay) + noh * noh;
    return 1.0 / (kPi * ax * ay * d * d);
}

float V_SmithGGXCorrelated(float nov, float nol, float alpha)
{
    float a2 = alpha * alpha;
    float gv = nol * sqrt(nov * nov * (1.0 - a2) + a2);
    float gl = nov * sqrt(nol * nol * (1.0 - a2) + a2);
    return 0.5 / max(gv + gl, 1e-5);
}

float V_SmithGGXCorrelatedAniso(float nov, float nol, float tov, float bov, float tol, float bol, float ax, float ay)
{
    float lv = nol * length(float3(ax * tov, ay * bov, nov));
    float ll = nov * length(float3(ax * tol, ay * bol, nol));
    return 0.5 / max(lv + ll, 1e-5);
}

float3 F_Schlick(float3 f0, float voh)
{
    float f = pow(1.0 - saturate(voh), 5.0);
    return f0 + (1.0 - f0) * f;
}

float3 F_Schlick90(float3 f0, float3 f90, float voh)
{
    float f = pow(1.0 - saturate(voh), 5.0);
    return f0 + (f90 - f0) * f;
}

float dielectricF0Scalar(float ior)
{
    float r = (ior - 1.0) / (ior + 1.0);
    return r * r;
}

float3 dielectricF0(float ior, float specularWeight)
{
    float r = (ior - 1.0) / (ior + 1.0);
    return float3(r * r * specularWeight);
}

// ---- thin film interference (iridescence) ------------------------------------------------------------------------------
// Reflectance of a film of index `n2` and thickness `d` (nm) on a substrate whose normal incidence reflectance is `f0` (the substrate index is
// recovered from it per channel), seen from air at the cosine `cosTheta`; Airy summation at the wavelengths of red, green and blue, mean of
// the s and p polarizations. For d = 0 it is the plain Fresnel reflectance of the substrate.
float3 fresnelThinFilm(float cosTheta, float n2, float d, float3 f0)
{
    float3 lambda = float3(650.0, 532.0, 450.0);
    float c1 = saturate(cosTheta);
    float sin2t1 = 1.0 - c1 * c1;
    float sin2t2 = sin2t1 / (n2 * n2);
    float c2 = sqrt(max(1.0 - sin2t2, 1e-4));
    float3 result;
    [unroll]
    for (int c = 0; c < 3; c++)
    {
        float sq = sqrt(clamp(f0[c], 0.0, 0.97));
        float n3 = (1.0 + sq) / max(1.0 - sq, 0.03);
        float c3 = sqrt(max(1.0 - (n2 * n2 / (n3 * n3)) * sin2t2, 1e-4));
        float rs12 = (c1 - n2 * c2) / (c1 + n2 * c2);
        float rp12 = (n2 * c1 - c2) / (n2 * c1 + c2);
        float rs23 = (n2 * c2 - n3 * c3) / (n2 * c2 + n3 * c3);
        float rp23 = (n3 * c2 - n2 * c3) / (n3 * c2 + n2 * c3);
        float delta = 4.0 * kPi * n2 * d * c2 / lambda[c];
        float cd = cos(delta);
        float rs = (rs12 * rs12 + rs23 * rs23 + 2.0 * rs12 * rs23 * cd) / (1.0 + rs12 * rs12 * rs23 * rs23 + 2.0 * rs12 * rs23 * cd);
        float rp = (rp12 * rp12 + rp23 * rp23 + 2.0 * rp12 * rp23 * cd) / (1.0 + rp12 * rp12 * rp23 * rp23 + 2.0 * rp12 * rp23 * cd);
        result[c] = saturate(0.5 * (rs + rp));
    }
    return result;
}

// Fresnel reflectance of the base specular lobe (Schlick, or the thin film when the material has one).
float3 fresnelBase(BsdfInputs b, float voh)
{
    float3 f = F_Schlick90(b.f0base, b.f90, voh);
    if (b.thinFilm > 0.0)
        f = lerp(f, fresnelThinFilm(voh, b.thinFilmIor, b.thinFilmThickness, b.f0base) * b.f90, b.thinFilm);
    return f;
}

// ---- fuzz (sheen): Charlie distribution with the Neubelt visibility --------------------------------------------------------
float sheenAlphaOf(float roughness)
{
    return clamp(roughness, 0.1, 1.0);
}

float D_Charlie(float noh, float alpha)
{
    float invA = 1.0 / alpha;
    float sin2h = max(1.0 - noh * noh, 0.0078125);
    return (2.0 + invA) * pow(sin2h, invA * 0.5) / (2.0 * kPi);
}

float V_Neubelt(float nov, float nol)
{
    return 1.0 / (4.0 * (nol + nov - nol * nov));
}

// DFG table: x = n.v, y = perceptual roughness; returns (A, B) with A + B = directional albedo for F0 = F90 = 1.
float2 sampleDfg(Texture2D<float4> dfgTable, SamplerState s, float nov, float roughness)
{
    return dfgTable.SampleLevel(s, float2(saturate(nov), saturate(roughness)), 0).xy;
}

// z of the DFG table: the directional albedo of the Charlie fuzz lobe (roughness axis = sheen roughness).
float sampleSheenAlbedo(Texture2D<float4> dfgTable, SamplerState s, float nov, float roughness)
{
    return dfgTable.SampleLevel(s, float2(saturate(nov), saturate(roughness)), 0).z;
}

BsdfInputs makeBsdf(Surface s, float3 v, Texture2D<float4> dfgTable, SamplerState dfgSampler)
{
    BsdfInputs b;
    b.footprintWeight = s.footprintWeight;
    b.baseAxis = s.baseAxis;
    b.coatAxis = s.coatAxis;
    b.n = s.normal;
    b.v = v;
    b.model = s.model;
    b.nov = max(dot(b.n, v), 1e-4);
    float roughness = max(s.roughness, kMinRoughness);
    b.alpha = roughness * roughness;
    b.alphaX = b.alpha;
    b.alphaY = b.alpha;
    b.tangent = s.tangent;
    b.bitangent = float3(0, 0, 0);
    if (s.anisotropy > 0.0 || isHairModel(s.model))
    {
        b.tangent = normalize(s.tangent - b.n * dot(b.n, s.tangent));
        if (isHairModel(s.model))
            b.tangent = normalize(s.tangent);
        b.bitangent = cross(b.n, b.tangent);
        float a = clamp(s.anisotropy, 0.0, 0.99);
        // OpenPBR: the roughness widens along the tangent and narrows along the bitangent.
        b.alphaX = b.alpha * sqrt(2.0 / (1.0 + (1.0 - a) * (1.0 - a)));
        b.alphaY = (1.0 - a) * b.alphaX;
    }
    b.sssWrap = float3(0, 0, 0);
    b.subsurface = s.subsurface;
    b.transmission = s.transmission;
    b.eyeParams = s.modelParams;
    b.eyeInfo = s.eyeInfo;
    b.eyeBitangent = cross(s.normal, s.tangent) * s.eyeInfo.z;
    b.hairColor = s.baseColor;
    b.hairRoughness = roughness;
    b.hairTilt = s.modelParams.x;
    b.hairSigmaA = float3(0, 0, 0);
    b.hairV0 = 0.1;
    b.hairS = 0.3;
    b.hairMs = 0.0;
    b.hairEta = 1.55;
    if (isHairModel(s.model))
    {
        // Chiang et al. 2016 (as in pbrt-v4): the color is the reflectance of a thick bundle of fibres; the absorption, the longitudinal and azimuthal
        // widths follow from it and from the two roughnesses (specular roughness = longitudinal, modelParams.y = azimuthal).
        float bm = clamp(roughness, 0.05, 1.0);
        float bn = clamp(s.modelParams.y, 0.05, 1.0);
        float3 c = clamp(s.baseColor, float3(0.003, 0.003, 0.003), float3(1, 1, 1));
        float denom = 5.969 - 0.215 * bn + 2.532 * bn * bn - 10.73 * bn * bn * bn + 5.574 * bn * bn * bn * bn + 0.245 * pow(bn, 5.0);
        float3 lg = log(c) / denom;
        b.hairSigmaA = lg * lg;
        float vm = 0.726 * bm + 0.812 * bm * bm + 3.7 * pow(bm, 20.0);
        b.hairV0 = vm * vm;
        b.hairS = 0.626657069 * (0.265 * bn + 1.194 * bn * bn + 5.372 * pow(bn, 22.0));
        b.hairMs = s.modelParams.z > 0.5 ? 0.0 : 0.6;   // the path tracer's first vertex samples the fibre: no analytic multiple scattering
        b.hairEta = clamp(s.ior, 1.1, 2.0);
    }

    // Coat and fuzz layers above the base.
    b.coatN = dot(s.coatNormal, s.coatNormal) > 0.0 ? s.coatNormal : b.n;
    b.coatNov = max(dot(b.coatN, v), 1e-4);
    b.coat = saturate(s.coatWeight);
    b.coatAlpha = max(s.coatRoughness, kMinRoughness);
    b.coatAlpha *= b.coatAlpha;
    b.coatF0 = dielectricF0Scalar(s.coatIor);
    b.coatViewScale = 1.0;
    b.coatAlbedo = 0.0;
    if (b.coat > 0.0)
    {
        float2 abC = sampleDfg(dfgTable, dfgSampler, b.coatNov, max(s.coatRoughness, kMinRoughness));
        b.coatAlbedo = b.coat * (b.coatF0 * abC.x + abC.y);
        b.coatViewScale = 1.0 - b.coatAlbedo;
    }
    float3 sheenColor = s.sheenColor * saturate(s.sheenWeight);
    b.sheenColor = sheenColor;
    b.sheenAlpha = sheenAlphaOf(s.sheenRoughness);
    b.sheenAlbedo = float3(0, 0, 0);
    b.sheenViewScale = 1.0;
    if (s.sheenWeight > 0.0)
    {
        float es = sampleSheenAlbedo(dfgTable, dfgSampler, b.nov, b.sheenAlpha);
        b.sheenAlbedo = sheenColor * es;
        b.sheenViewScale = 1.0 - max(sheenColor.x, max(sheenColor.y, sheenColor.z)) * es;
    }
    float layerScale = b.coatViewScale * b.sheenViewScale;

    // Base: dielectric specular over the diffuse, mixed with the metal by `metalness`.
    float iorBase = s.ior;
    if (b.coat > 0.0)
        iorBase = lerp(s.ior, max(s.ior / s.coatIor, 1.0), b.coat);   // the base sits under the coat, not under air
    float3 dielectric = dielectricF0(iorBase, s.specularWeight) * s.specularColor;
    b.f0base = lerp(dielectric, s.baseColor, s.metalness);
    b.f0base = min(b.f0base, float3(1, 1, 1));
    b.f90 = lerp(saturate(s.specularWeight) * s.specularColor, s.specularColor, s.metalness);
    b.f0 = b.f0base;
    b.thinFilm = saturate(s.thinFilm);
    b.thinFilmIor = max(s.thinFilmIor, 1.01);
    b.thinFilmThickness = s.thinFilmThickness;
    if (b.thinFilm > 0.0)
        b.f0 = lerp(b.f0base, fresnelThinFilm(1.0, b.thinFilmIor, b.thinFilmThickness, b.f0base), b.thinFilm);   // the Fresnel at normal incidence: Schlick carries the rest
    b.diffuseFull = s.baseColor * (1.0 - s.metalness);
    float2 ab = sampleDfg(dfgTable, dfgSampler, b.nov, roughness);
    float ess = ab.x + ab.y;
    b.dfg = float3(ab, ess);
    float3 fssEss = b.f0 * ab.x + b.f90 * ab.y;
    float ems = 1.0 - ess;
    float3 favg = b.f0 + (b.f90 - b.f0) / 21.0;
    float3 fms = fssEss * favg / (1.0 - ems * favg);
    b.fmsEms = fms * ems * layerScale;
    b.energy = (1.0 + b.f0 * (1.0 / max(ess, 1e-3) - 1.0)) * layerScale;
    b.specAlbedo = fssEss * layerScale;
    // Diffuse keeps what specular does not take (single + multiple scattering), then what the layers above and the transmission leave.
    b.diffuseEnergy = (1.0 - s.metalness) * (1.0 - fssEss - fms * ems) * layerScale;
    b.diffuseFull *= (1.0 - fssEss - fms * ems) * layerScale;
    b.diffuse = b.diffuseFull * (1.0 - saturate(s.transmission));
    if (s.subsurface > 0.0)
    {
        // The rasterizer and the hybrid mode do not trace the subsurface: its diffuse albedo is the subsurface color, wrapped around the terminator.
        b.diffuse = lerp(b.diffuseFull, saturate(s.subsurfaceColor) * b.diffuseEnergy, saturate(s.subsurface)) * (1.0 - saturate(s.transmission));
        // The wider the mean free path, the farther light travels around the terminator. Not when the screen space scattering (nova/sss) blurs the skin's irradiance
        // instead: the resolve pass marks those pixels with modelParams.z = 1.
        if (!(s.model == kModelSkin && s.modelParams.z > 0.5))
            b.sssWrap = saturate(s.subsurface) * saturate(s.subsurfaceColor) * clamp(s.subsurfaceRadius * 8.0, 0.0, 0.5);
    }
    if (isHairModel(s.model))
    {
        // The hair model has its own lobes; the diffuse albedo is the fibre color.
        b.diffuse = sqrt(saturate(s.baseColor)) * layerScale * b.hairMs;
        b.diffuseFull = b.diffuse;
        b.diffuseEnergy = float3(layerScale, layerScale, layerScale);
        b.specAlbedo = float3(kHairSpecAlbedo, kHairSpecAlbedo, kHairSpecAlbedo);
    }
    return b;
}

// The path tracers handle transmission and subsurface scattering as paths: direct light at the surface only sees what stays there.
void ptSurfaceLighting(inout BsdfInputs b)
{
    b.sssWrap = float3(0, 0, 0);
    b.diffuse = b.diffuseFull * (1.0 - saturate(b.transmission)) * (1.0 - saturate(b.subsurface));
    if (isHairModel(b.model))
    {
        // The fibre lobes are all there is: the multiple scattering between the fibres is what the paths do.
        b.diffuse = float3(0, 0, 0);
        b.hairMs = 0.0;
    }
}

// ---- hair (shading model 2): the fibre BSDF of Chiang, Bitterli, Tappan and Burley 2016 ------------------------------------------------------
// Marschner's lobes R, TT, TRT and a residual TRRT+ (p = 0..3) as products of a longitudinal Gaussian-like term Mp (modified Bessel function, cuticle
// scales tilt the lobes by alpha, 2 alpha, 4 alpha), an azimuthal term Np (trimmed logistic around the exact angle of the ray through the circular cross
// section, with the Fresnel and absorption attenuation Ap). The same code is evaluated by the rasterizer, the hybrid mode, the real-time path tracer
// and the reference (sampling: hairSample, in nova/ptcore). Follows pbrt-v4's HairBxDF; the fibre frame is (tangent, n_perp, tangent x n_perp) with the
// tangent pointing from the root to the tip and n_perp the surface normal's part across the fibre, the offset across the width h = sin(gamma_o).
// Radiance leaving = f * (illuminance on a surface facing the light): there is no cosine, as for a fibre the projected area is the fibre's width.
float hairI0(float x)
{
    float val = 0.0, x2i = 1.0, ifact = 1.0, i4 = 1.0;
    for (int i = 0; i < 10; i++)
    {
        if (i > 1)
            ifact *= float(i);
        val += x2i / (i4 * ifact * ifact);
        x2i *= x * x;
        i4 *= 4.0;
    }
    return val;
}

float hairLogI0(float x)
{
    if (x > 12.0)
        return x + 0.5 * (-log(2.0 * kPi) + log(1.0 / x) + 1.0 / (8.0 * x));
    return log(hairI0(x));
}

float hairMp(float cosI, float cosO, float sinI, float sinO, float v)
{
    float a = cosI * cosO / v, bb = sinI * sinO / v;
    if (v <= 0.1)
        return exp(hairLogI0(a) - bb - 1.0 / v + 0.6931 + log(1.0 / (2.0 * v)));
    return exp(-bb) * hairI0(a) / (sinh(1.0 / v) * 2.0 * v);
}

float hairLogistic(float x, float s)
{
    x = abs(x);
    float e = exp(-x / s);
    return e / (s * (1.0 + e) * (1.0 + e));
}

float hairLogisticCdf(float x, float s) { return 1.0 / (1.0 + exp(-x / s)); }

float hairTrimmedLogistic(float x, float s)
{
    return hairLogistic(x, s) / (hairLogisticCdf(kPi, s) - hairLogisticCdf(-kPi, s));
}

float hairSampleTrimmedLogistic(float u, float s)
{
    float lo = hairLogisticCdf(-kPi, s), k = hairLogisticCdf(kPi, s) - lo;
    float v = clamp(u * k + lo, 1e-6, 1.0 - 1e-6);
    return clamp(-s * log(1.0 / v - 1.0), -kPi, kPi);
}

float hairFresnel(float cosI, float eta)
{
    cosI = clamp(cosI, -1.0, 1.0);
    if (cosI < 0.0)
    {
        eta = 1.0 / eta;
        cosI = -cosI;
    }
    float sin2t = (1.0 - cosI * cosI) / (eta * eta);
    if (sin2t >= 1.0)
        return 1.0;
    float cosT = sqrt(1.0 - sin2t);
    float rp = (eta * cosI - cosT) / (eta * cosI + cosT);
    float rs = (cosI - eta * cosT) / (cosI + eta * cosT);
    return 0.5 * (rp * rp + rs * rs);
}

float hairWrapPi(float x)
{
    x = x - 2.0 * kPi * floor((x + kPi) / (2.0 * kPi));
    return x;
}

/// The view-dependent part of the fibre BSDF (everything that does not depend on the light direction).
struct HairSetup
{
    float3 t;
    float3 ey;
    float3 ez;
    float sinO;
    float cosO;
    float phiO;
    float gammaO;
    float gammaT;
    float3 ap[4];
    float v[4];
    float s;
    float sinS[3];     // sin and cos of alpha, 2 alpha and 4 alpha (the tilt of the lobes R, TT, TRT is -2 alpha, +alpha, +4 alpha)
    float cosS[3];
};

HairSetup hairSetup(BsdfInputs b)
{
    HairSetup hs;
    hs.t = normalize(b.tangent);
    float3 np = b.n - hs.t * dot(b.n, hs.t);
    float npl = length(np);
    if (npl < 1e-4)
    {
        // the normal runs along the fibre: any perpendicular will do
        float3 o1 = abs(hs.t.y) < 0.9 ? float3(0, 1, 0) : float3(1, 0, 0);
        np = o1 - hs.t * dot(o1, hs.t);
        npl = length(np);
    }
    hs.ey = np / npl;
    hs.ez = cross(hs.t, hs.ey);
    hs.sinO = clamp(dot(b.v, hs.t), -0.9995, 0.9995);
    hs.cosO = sqrt(1.0 - hs.sinO * hs.sinO);
    hs.phiO = atan2(dot(b.v, hs.ez), dot(b.v, hs.ey));
    float h = clamp(sin(hs.phiO), -0.9999, 0.9999);
    hs.gammaO = asin(h);
    float eta = b.hairEta;
    float etap = sqrt(max(eta * eta - hs.sinO * hs.sinO, 1e-4)) / hs.cosO;
    float sinGammaT = clamp(h / etap, -0.9999, 0.9999);
    hs.gammaT = asin(sinGammaT);
    float cosGammaT = sqrt(1.0 - sinGammaT * sinGammaT);
    float sinThetaT = hs.sinO / eta;
    float cosThetaT = sqrt(max(1.0 - sinThetaT * sinThetaT, 1e-4));
    float3 T = exp(-b.hairSigmaA * (2.0 * cosGammaT / cosThetaT));
    float cosGammaO = sqrt(1.0 - h * h);
    float f = hairFresnel(hs.cosO * cosGammaO, eta);
    hs.ap[0] = float3(f, f, f);
    hs.ap[1] = (1.0 - f) * (1.0 - f) * T;
    hs.ap[2] = hs.ap[1] * T * f;
    hs.ap[3] = hs.ap[2] * f * T / max(float3(1, 1, 1) - T * f, float3(1e-3, 1e-3, 1e-3));
    hs.v[0] = b.hairV0;
    hs.v[1] = 0.25 * b.hairV0;
    hs.v[2] = 4.0 * b.hairV0;
    hs.v[3] = hs.v[2];
    hs.s = b.hairS;
    hs.sinS[0] = sin(b.hairTilt);
    hs.cosS[0] = sqrt(max(1.0 - hs.sinS[0] * hs.sinS[0], 0.0));
    hs.sinS[1] = 2.0 * hs.cosS[0] * hs.sinS[0];
    hs.cosS[1] = hs.cosS[0] * hs.cosS[0] - hs.sinS[0] * hs.sinS[0];
    hs.sinS[2] = 2.0 * hs.cosS[1] * hs.sinS[1];
    hs.cosS[2] = hs.cosS[1] * hs.cosS[1] - hs.sinS[1] * hs.sinS[1];
    return hs;
}

/// sin and cos of theta_o as seen by lobe p (the cuticle scales shift it).
void hairLobeTheta(HairSetup hs, int p, out float sinP, out float cosP)
{
    sinP = hs.sinO;
    cosP = hs.cosO;
    if (p == 0)
    {
        sinP = hs.sinO * hs.cosS[1] - hs.cosO * hs.sinS[1];
        cosP = hs.cosO * hs.cosS[1] + hs.sinO * hs.sinS[1];
    }
    else if (p == 1)
    {
        sinP = hs.sinO * hs.cosS[0] + hs.cosO * hs.sinS[0];
        cosP = hs.cosO * hs.cosS[0] - hs.sinO * hs.sinS[0];
    }
    else if (p == 2)
    {
        sinP = hs.sinO * hs.cosS[2] + hs.cosO * hs.sinS[2];
        cosP = hs.cosO * hs.cosS[2] - hs.sinO * hs.sinS[2];
    }
    cosP = abs(cosP);
}

float hairNp(float phi, int p, HairSetup hs)
{
    float dphi = hairWrapPi(phi - (2.0 * float(p) * hs.gammaT - 2.0 * hs.gammaO + float(p) * kPi));
    return hairTrimmedLogistic(dphi, hs.s);
}

/// The fibre BSDF f(wo, wi) for light arriving from `l` (unit, toward the light).
float3 hairEval(HairSetup hs, float3 l)
{
    float sinI = clamp(dot(hs.t, l), -1.0, 1.0);
    float cosI = sqrt(max(1.0 - sinI * sinI, 0.0));
    float phi = atan2(dot(l, hs.ez), dot(l, hs.ey)) - hs.phiO;
    float3 fsum = float3(0, 0, 0);
    for (int p = 0; p < 3; p++)
    {
        float sinP, cosP;
        hairLobeTheta(hs, p, sinP, cosP);
        fsum += hairMp(cosI, cosP, sinI, sinP, hs.v[p]) * hs.ap[p] * hairNp(phi, p, hs);
    }
    fsum += hairMp(cosI, hs.cosO, sinI, hs.sinO, hs.v[3]) * hs.ap[3] / (2.0 * kPi);
    return fsum;
}

/// The sun's share of the multiple scattering of a head of hair (the part of the hair model that the rasterizer and the hybrid mode do not trace): color
/// `baseColor ^ kHairSunMsPow` (more passes through the fibres saturate it), weight `kHairSunMsScale`. Fitted against the 8 bounce reference .
static const float kHairSunMsPow = 0.6;
static const float kHairSunMsScale = 0.7;
void evalHairLobes(BsdfInputs b, float3 l, out float3 diffuse, out float3 specular)
{
    HairSetup hs = hairSetup(b);
    specular = hairEval(hs, l);
    // The multiple scattering of a dense head of hair as a diffuse term (Kajiya-Kay: the fibre's cross section toward the light): the paths of the path
    // tracers do this for real, so there it is switched off (ptSurfaceLighting).
    float sinL = clamp(dot(hs.t, l), -1.0, 1.0);
    float3 ms = b.hairMs > 0.0 ? pow(saturate(b.hairColor), kHairSunMsPow) * kHairSunMsScale : float3(0, 0, 0);
    diffuse = ms * (sqrt(max(1.0 - sinL * sinL, 0.0)) / kPi);
}

// ---- eye (shading model 3): the light the cornea focuses on the iris ---------------------------------------------------------------------------
// The cornea is a lens (index modelParams.z, curved more than the sclera: radius 0.62 of the eyeball's). Light from `l` enters the cornea at a point, bends toward
// the axis and lands on the iris plane, `modelParams.x` (uv units) behind it, displaced away from the light. So the iris texel at the offset `q` from the iris center
// is lit when the cornea at its entry point q + shift(l) faces the light: a bright crescent on the side of the iris opposite the light and a darker rest, whose
// average over the iris is the unfocused light (no gain when the light comes along the axis). The refraction of the view ray (the iris parallax) is in nova/matfx.
// A caustic of a point light cannot be sampled by a path tracer (the glass blocks the shadow ray), so the reference path tracer evaluates this same function.
float eyeCausticGain(BsdfInputs b, float3 l)
{
    float3 t = b.tangent, bt = b.eyeBitangent;
    float3 lt = float3(dot(l, t), dot(l, bt), dot(l, b.n));   // the light in the tangent frame of the surface point (z = surface normal)
    float2 q = b.eyeInfo.xy;
    float r = length(q);
    float irisRadius = max(b.eyeParams.y, 1e-3);
    float inIris = 1.0 - smoothstep(irisRadius * 0.9, irisRadius * 1.15, r);
    if (inIris <= 0.0)
        return 1.0;
    // The eye axis in the tangent frame: the surface normal tilted back by the angle of the sphere at this offset (the uv is a planar projection of the sphere of radius 0.5).
    float sinA = clamp(2.0 * r, 0.0, 0.98);
    float2 radial = r > 1e-5 ? q / r : float2(0, 0);
    float3 axis = normalize(float3(-radial * sinA, sqrt(1.0 - sinA * sinA)));
    float cosI = dot(lt, axis);
    if (cosI <= 0.02)
        return 1.0;
    float sinI = sqrt(max(1.0 - cosI * cosI, 0.0));
    float sinT = sinI / max(b.eyeParams.z, 1.0);
    float tanT = sinT / sqrt(max(1.0 - sinT * sinT, 1e-3));
    float3 lateral3 = lt - axis * cosI;                       // the light's direction across the axis
    float2 lateral = normalize(float2(lateral3.x, lateral3.y) + float2(1e-6, 0));
    // the iris point q is reached by light that entered at q + lateral * tan(theta_t) * depth (it travels away from the light's side)
    float2 entry = q + lateral * tanT * b.eyeParams.x * 4.0;
    float corneaR = 0.31;   // cornea radius in uv units
    float e2 = dot(entry, entry) / (corneaR * corneaR);
    float3 nc = float3(entry / corneaR, sqrt(max(1.0 - e2, 0.0)));   // the cornea's normal at the entry point (axis = z)
    // express the light in the axis frame (x, y: the tangent frame's xy, z: along the axis) for the dot product
    float3 la = float3(lateral3.x, lateral3.y, cosI);
    float lit = e2 < 1.0 ? smoothstep(0.0, 0.2, dot(nc, la)) : 0.0;
    float focus = lerp(0.3, 2.6, lit);
    return lerp(1.0, lerp(1.0, focus, smoothstep(0.1, 0.9, sinI)), inIris);
}

// ---- direct light -----------------------------------------------------------------------------------------------------------
// The lobes of the BSDF times the cosine, for light arriving from `l` with unit radiance: `diffuse` and `specular` (base specular, coat and fuzz)
// apart, because the hybrid renderer denoises them apart.
void evalLobes(BsdfInputs b, float3 l, out float3 diffuse, out float3 specular)
{
    diffuse = float3(0, 0, 0);
    specular = float3(0, 0, 0);
    if (isHairModel(b.model))
    {
        float3 d, sp;
        evalHairLobes(b, l, d, sp);
        diffuse = d * b.coatViewScale;
        specular = sp;
        return;
    }
    float dn = dot(b.n, l);
    float nol = saturate(dn);
    bool wraps = b.sssWrap.x + b.sssWrap.y + b.sssWrap.z > 0.0;
    float coatNol = b.coat > 0.0 ? saturate(dot(b.coatN, l)) : 0.0;
    if (nol <= 0.0 && coatNol <= 0.0 && !wraps)
        return;
    float3 h = normalize(b.v + l);
    float noh = saturate(dot(b.n, h));
    float voh = saturate(dot(b.v, h));
    float lightScale = 1.0;
    if (b.coat > 0.0)
        lightScale = 1.0 - b.coat * (b.coatF0 + (1.0 - b.coatF0) * pow(1.0 - coatNol, 5.0));
    // Base specular.
    if (nol > 0.0)
    {
        float3 f = fresnelBase(b, voh);
        float d, vis;
        if (b.alphaX != b.alphaY)
        {
            float toh = dot(b.tangent, h), boh = dot(b.bitangent, h);
            d = D_GGX_Aniso(noh, toh, boh, b.alphaX, b.alphaY);
            vis = V_SmithGGXCorrelatedAniso(b.nov, nol, dot(b.tangent, b.v), dot(b.bitangent, b.v), dot(b.tangent, l), dot(b.bitangent, l), b.alphaX, b.alphaY);
        }
        else
        {
            d = D_filtered(noh, b.alpha, b.footprintWeight.x, b.n, h, b.baseAxis);
            vis = V_SmithGGXCorrelated(b.nov, nol, b.alpha);
        }
        specular = d * vis * f * b.energy * lightScale * nol;
        if (b.sheenColor.x + b.sheenColor.y + b.sheenColor.z > 0.0)
            specular += b.sheenColor * D_Charlie(noh, b.sheenAlpha) * V_Neubelt(b.nov, nol) * nol;
    }
    if (coatNol > 0.0)
    {
        float dc = D_filtered(saturate(dot(b.coatN, h)), b.coatAlpha, b.footprintWeight.y, b.coatN, h, b.coatAxis);
        float vc = V_SmithGGXCorrelated(b.coatNov, coatNol, b.coatAlpha);
        specular += b.coat * dc * vc * (b.coatF0 + (1.0 - b.coatF0) * pow(1.0 - voh, 5.0)) * coatNol;
    }
    // Diffuse (with the subsurface wrap: light that enters behind the terminator and leaves in front of it).
    float3 wrapLambert = float3(nol, nol, nol);
    if (wraps)
        wrapLambert = saturate((float3(dn, dn, dn) + b.sssWrap) / (float3(1, 1, 1) + b.sssWrap));
    diffuse = b.diffuse / kPi * wrapLambert * lightScale;
    if (isEyeModel(b.model))
        diffuse *= eyeCausticGain(b, l);
}

// Radiance leaving the surface toward `v` for light of incident radiance-weighted illuminance `lightColor` (lux-like:
// irradiance on a surface facing the light) arriving from direction `l`.
float3 evalDirect(BsdfInputs b, float3 l, float3 lightColor)
{
    float3 d, s;
    evalLobes(b, l, d, s);
    return (d + s) * lightColor;
}

// The two lobes of evalDirect separately (hybrid renderer: the diffuse and specular signals are denoised apart).
void evalDirectSplit(BsdfInputs b, float3 l, float3 lightColor, out float3 diffuse, out float3 specular)
{
    evalLobes(b, l, diffuse, specular);
    diffuse *= lightColor;
    specular *= lightColor;
}

// Smooth falloff window used for lights with a finite range (Karis).
float rangeWindow(float dist, float range)
{
    if (range <= 0.0)
        return 1.0;
    float r = saturate(1.0 - pow(dist / range, 4.0));
    return r * r;
}

float3 coatFrameNormal(MaterialData m, float3 texel, float3 t, float3 bt, float3 n)
{
    // The base and coat maps may have different encodings.
    m.flags = (m.flags & ~kMatNormalRG) | ((m.flags & kMatCoatNormalRG) != 0u ? kMatNormalRG : 0u);
    float3 tn = matNormalFromSample(m, texel);
    tn.xy *= m.uvRot[2].w;
    float3 w = t * tn.x + bt * tn.y + n * tn.z;
    return dot(w, w) > 1e-12 ? normalize(w) : n;
}

// ---- the OpenPBR layers of a material record --------------------------------------------------------------------------------
// Fills the layers beyond the P4 subset from `m` (the base fields are the caller's). `tangent` and `bitangent` are the world space tangent frame of
// the surface (used by the anisotropy and the hair model).
void applyMaterialExt(MaterialData m, float3 tangent, float3 bitangent, inout Surface s)
{
    s.coatIor = m.detail.w > 1.0 ? m.detail.w : 1.6;
    s.specularWeight = m.layerB.w;
    s.specularColor = m.specColorSss.rgb;
    s.sheenWeight = m.sheen.w;
    s.sheenColor = m.sheen.rgb;
    s.sheenRoughness = m.layerA.x;
    s.anisotropy = m.layerA.y;
    float angle = m.layerA.z;
    s.tangent = m.layerA.y > 0.0 && angle != 0.0 ? normalize(tangent * cos(angle) + bitangent * sin(angle)) : tangent;
    s.thinFilm = m.layerA.w;
    s.thinFilmIor = m.layerB.x;
    // glTF uses the maximum when no thickness texture is present. A texture below remaps min..max.
    s.thinFilmThickness = m.layerB.z;
    s.transmissionThickness = m.transmission.y;
    s.subsurface = m.specColorSss.w;
    s.subsurfaceColor = m.sssColor.rgb;
    s.subsurfaceRadius = m.sssColor.w;
    s.model = m.model;
    s.modelParams = m.modelParams;
}

#ifdef NOVA_MATERIAL_ANISOTROPY_TEXTURE
// Rotate in the authored (possibly left-handed) tangent frame, not around the mapped normal.
void applyAnisotropyMap(MaterialData m, float3 texel, float3 t, float3 b, inout Surface s)
{
    s.anisotropy *= saturate(texel.b);
    float2 d = texel.rg * 2.0 - 1.0;
    if (s.anisotropy > 0.0 && dot(d, d) > 1e-8)
    {
        float angle = m.layerA.z + atan2(d.y, d.x);
        s.tangent = normalize(t * cos(angle) + b * sin(angle));
    }
}
#endif

float4 layerSample(MaterialData m, uint slot, float4 uv, float4 duvdx, float4 duvdy)
{
    return texture2D(m.tex[slot]).SampleGrad(samplerState(m.sampler[slot]), matSlotUv(m, slot, uv), matSlotDuv(m, slot, duvdx), matSlotDuv(m, slot, duvdy));
}
float4 layerSample(MaterialData m, uint slot, float2 uv, float2 duvdx, float2 duvdy)
{
    return layerSample(m, slot, float4(uv, uv), float4(duvdx, duvdx), float4(duvdy, duvdy));
}

/// Project each independent view onto a local slot; all UVs, transforms and gradients follow that input.
float4 layerViewSample(MaterialData m, uint view, float4 uv, float4 dx, float4 dy)
{
    return layerSample(matFrameView(m, view), kTexNormal, uv, dx, dy);
}

float applyMaterialLayerTextures(MaterialData m, float4 uv, float4 dx, float4 dy, inout Surface s)
{
    if (m.tex[kTexCoat] != kInvalid)
        s.coatWeight *= layerSample(m, kTexCoat, uv, dx, dy).r;
    if (m.layerViews.x != 0u)
        s.coatRoughness *= layerViewSample(m, m.layerViews.x, uv, dx, dy).g;
    if (m.layerViews.y != 0u)
        s.thinFilm *= layerViewSample(m, m.layerViews.y, uv, dx, dy).r;
    if (m.layerViews.z != 0u)
        s.specularWeight *= layerViewSample(m, m.layerViews.z, uv, dx, dy).a;
    if (m.tex[kTexSheenColor] != kInvalid)
        s.sheenColor *= layerSample(m, kTexSheenColor, uv, dx, dy).rgb;
    if (m.layerViews.w != 0u)
        s.sheenRoughness *= layerViewSample(m, m.layerViews.w, uv, dx, dy).a;
    if (m.extensionViews.x != 0u)
        s.transmissionThickness *= layerViewSample(m, m.extensionViews.x, uv, dx, dy).g;
    if (m.extensionViews.y != 0u)
        s.specularColor *= layerViewSample(m, m.extensionViews.y, uv, dx, dy).rgb;
    if (m.extensionViews.z != 0u)
        s.thinFilmThickness = lerp(m.layerB.y, m.layerB.z, layerViewSample(m, m.extensionViews.z, uv, dx, dy).g);
    float transmission = m.transmission.x;
    if (m.tex[kTexTransmission] != kInvalid)
        transmission *= layerSample(m, kTexTransmission, uv, dx, dy).r;
    return transmission;
}
float applyMaterialLayerTextures(MaterialData m, float2 uv, float2 duvdx, float2 duvdy, inout Surface s)
{
    return applyMaterialLayerTextures(m, float4(uv, uv), float4(duvdx, duvdx), float4(duvdy, duvdy), s);
}

// Direction the image based lighting of the base specular lobe is sampled in: the mirror direction, bent toward the stretched axis for anisotropic
// materials (Filament's approximation of the stretched reflection).
float3 iblReflectionDir(BsdfInputs b, float roughness)
{
    float3 r = reflect(-b.v, b.n);
    if (b.alphaX != b.alphaY)
    {
        float3 anisotropicNormal = cross(b.bitangent, b.v);
        float3 bent = normalize(cross(anisotropicNormal, b.bitangent));
        float amount = clamp(1.0 - b.alphaY / max(b.alphaX, 1e-4), 0.0, 1.0) * saturate(roughness * 5.0);
        r = reflect(-b.v, normalize(lerp(b.n, bent, amount)));
    }
    return r;
}
