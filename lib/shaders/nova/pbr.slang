// nova/pbr: the OpenPBR BSDF used by every render mode: Lambert diffuse (with a subsurface wrap), GGX specular (height-correlated Smith, isotropic or
// anisotropic, optionally with thin film interference), a clear coat on top, a fuzz (sheen) layer on top of that, multiple-scattering energy
// compensation from a precomputed DFG table, and a hair model (shading model 2). The path tracers add transmission and the random walk subsurface
// scattering on top (nova/ptcore). All quantities are linear, units follow PLAN 4.5 (lux, candela, nit).
import nova.common;

static const float kPi = 3.14159265358979;
static const float kMinRoughness = 0.045;

struct Surface
{
    float3 baseColor;
    float metalness;
    float roughness;      // perceptual
    float3 normal;        // shading normal, world space, unit
    float3 geometricNormal;
    float occlusion;
    float3 emission;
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
    uint model;           // kModel*
    float4 modelParams;   // hair: x tilt of the cuticle (radians), y azimuthal width
};

Surface surfaceDefaults()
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
    s.model = 0;
    s.modelParams = float4(0.05, 0.3, 0, 0);
    return s;
}

struct BsdfInputs
{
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
};

float D_GGX(float noh, float alpha)
{
    float a2 = alpha * alpha;
    float d = noh * noh * (a2 - 1.0) + 1.0;
    return a2 / (kPi * d * d);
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
    if (s.anisotropy > 0.0 || s.model == kModelHair)
    {
        b.tangent = normalize(s.tangent - b.n * dot(b.n, s.tangent));
        if (s.model == kModelHair)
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
    b.hairColor = s.baseColor;
    b.hairRoughness = roughness;
    b.hairTilt = s.modelParams.x;

    // Coat and fuzz layers above the base.
    b.coat = saturate(s.coatWeight);
    b.coatAlpha = max(s.coatRoughness, kMinRoughness);
    b.coatAlpha *= b.coatAlpha;
    b.coatF0 = dielectricF0Scalar(s.coatIor);
    b.coatViewScale = 1.0;
    b.coatAlbedo = 0.0;
    if (b.coat > 0.0)
    {
        float2 abC = sampleDfg(dfgTable, dfgSampler, b.nov, max(s.coatRoughness, kMinRoughness));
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
        b.sssWrap = saturate(s.subsurface) * saturate(s.subsurfaceColor) * clamp(s.subsurfaceRadius * 8.0, 0.0, 0.5);   // the wider the mean free path, the farther light travels around the terminator
    }
    if (s.model == kModelHair)
    {
        // The hair model has its own lobes; the diffuse albedo is the fibre color.
        b.diffuse = s.baseColor * layerScale;
        b.diffuseFull = b.diffuse;
        b.diffuseEnergy = float3(layerScale, layerScale, layerScale);
        b.specAlbedo = float3(0.05, 0.05, 0.05);
    }
    return b;
}

// The path tracers handle transmission and subsurface scattering as paths: direct light at the surface only sees what stays there.
void ptSurfaceLighting(inout BsdfInputs b)
{
    b.sssWrap = float3(0, 0, 0);
    b.diffuse = b.diffuseFull * (1.0 - saturate(b.transmission)) * (1.0 - saturate(b.subsurface));
}

// ---- hair (shading model 2) -----------------------------------------------------------------------------------------------
// Marschner-style fibre scattering with the analytic azimuthal terms of Karis (R, TT and TRT lobes with Gaussian longitudinal
// widths and cuticle tilt) and a Kajiya-Kay diffuse term for the multiple scattering of light-colored hair. `l` points toward the light.
float hairGaussian(float width, float x)
{
    return exp(-0.5 * x * x / (width * width)) / (2.50662827463 * width);
}

void evalHairLobes(BsdfInputs b, float3 l, out float3 diffuse, out float3 specular, out float cosine)
{
    float3 t = b.tangent;
    float sinL = clamp(dot(t, l), -1.0, 1.0);
    float sinV = clamp(dot(t, b.v), -1.0, 1.0);
    float cosL = sqrt(max(1.0 - sinL * sinL, 1e-4));
    float3 lp = l - t * sinL;
    float3 vp = b.v - t * sinV;
    float cosPhi = dot(lp, vp) * rsqrt(max(dot(lp, lp) * dot(vp, vp), 1e-8));
    float thetaL = asin(sinL), thetaV = asin(sinV);
    float thetaH = 0.5 * (thetaL + thetaV);
    float cosD = max(cos(0.5 * abs(thetaV - thetaL)), 0.2);
    float cosHalfPhi = sqrt(saturate(0.5 + 0.5 * cosPhi));
    float w = max(b.hairRoughness, 0.08);
    float tilt = b.hairTilt;
    float mR = hairGaussian(w, thetaH + 2.0 * tilt);
    float mTT = hairGaussian(0.5 * w, thetaH - tilt);
    float mTRT = hairGaussian(2.0 * w, thetaH - 4.0 * tilt);
    float fr = 0.0465 + (1.0 - 0.0465) * pow(1.0 - saturate(cosD * cosHalfPhi), 5.0);
    float nR = 0.25 * cosHalfPhi;
    float nTT = exp(-3.65 * cosPhi - 3.98);
    float nTRT = exp(17.0 * cosPhi - 16.78);
    float3 color = clamp(b.hairColor, 0.001, 1.0);
    float3 tTT = pow(color, float3(0.5 / cosD));
    float3 tTRT = pow(color, float3(0.8 / cosD));
    float one = (1.0 - fr) * (1.0 - fr);
    float3 s = float3(mR * nR * fr, mR * nR * fr, mR * nR * fr);
    s += mTT * nTT * one * tTT;
    s += mTRT * nTRT * one * fr * 8.0 * tTRT;
    specular = s / (cosD * cosD);
    // Kajiya-Kay diffuse; dense hair also scatters light forward through the volume, which `color` carries.
    diffuse = color * (cosL / kPi) * 0.6;
    cosine = cosL;
}

// ---- direct light -----------------------------------------------------------------------------------------------------------
// The lobes of the BSDF times the cosine, for light arriving from `l` with unit radiance: `diffuse` and `specular` (base specular, coat and fuzz)
// apart, because the hybrid renderer denoises them apart.
void evalLobes(BsdfInputs b, float3 l, out float3 diffuse, out float3 specular)
{
    diffuse = float3(0, 0, 0);
    specular = float3(0, 0, 0);
    if (b.model == kModelHair)
    {
        float cosL;
        float3 d, sp;
        evalHairLobes(b, l, d, sp, cosL);
        diffuse = d * b.coatViewScale;
        specular = sp * cosL;
        return;
    }
    float dn = dot(b.n, l);
    float nol = saturate(dn);
    bool wraps = b.sssWrap.x + b.sssWrap.y + b.sssWrap.z > 0.0;
    if (nol <= 0.0 && !wraps)
        return;
    float3 h = normalize(b.v + l);
    float noh = saturate(dot(b.n, h));
    float voh = saturate(dot(b.v, h));
    float lightScale = 1.0;
    if (b.coat > 0.0)
        lightScale = 1.0 - b.coat * (b.coatF0 + (1.0 - b.coatF0) * pow(1.0 - nol, 5.0));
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
            d = D_GGX(noh, b.alpha);
            vis = V_SmithGGXCorrelated(b.nov, nol, b.alpha);
        }
        specular = d * vis * f * b.energy * lightScale * nol;
        if (b.coat > 0.0)
        {
            float dc = D_GGX(noh, b.coatAlpha);
            float vc = V_SmithGGXCorrelated(b.nov, nol, b.coatAlpha);
            specular += b.coat * dc * vc * (b.coatF0 + (1.0 - b.coatF0) * pow(1.0 - voh, 5.0)) * nol;
        }
        if (b.sheenColor.x + b.sheenColor.y + b.sheenColor.z > 0.0)
            specular += b.sheenColor * D_Charlie(noh, b.sheenAlpha) * V_Neubelt(b.nov, nol) * nol;
    }
    // Diffuse (with the subsurface wrap: light that enters behind the terminator and leaves in front of it).
    float3 wrapLambert = float3(nol, nol, nol);
    if (wraps)
        wrapLambert = saturate((float3(dn, dn, dn) + b.sssWrap) / (float3(1, 1, 1) + b.sssWrap));
    diffuse = b.diffuse / kPi * wrapLambert * lightScale;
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
    s.thinFilmThickness = 0.5 * (m.layerB.y + m.layerB.z);
    s.subsurface = m.specColorSss.w;
    s.subsurfaceColor = m.sssColor.rgb;
    s.subsurfaceRadius = m.sssColor.w;
    s.model = m.model;
    s.modelParams = m.modelParams;
}

float4 layerSample(MaterialData m, uint slot, float2 uv, float2 duvdx, float2 duvdy)
{
    return texture2D(m.tex[slot]).SampleGrad(samplerState(m.sampler[slot]), matSlotUv(m, slot, uv), matSlotDuv(m, slot, duvdx), matSlotDuv(m, slot, duvdy));
}

/// The per pixel modulation of the layer factors by the layer textures (glTF extension textures; channels at kTexCoat, kTexLayer, kTexSheen in common.slang).
/// Call after applyMaterialExt; returns the transmission of the pixel (the caller assigns it where it sets `transmission`).
float applyMaterialLayerTextures(MaterialData m, float2 uv, float2 duvdx, float2 duvdy, inout Surface s)
{
    if (m.tex[kTexCoat] != kInvalid)
    {
        float4 c = layerSample(m, kTexCoat, uv, duvdx, duvdy);
        s.coatWeight *= c.r;
        s.coatRoughness *= c.g;
    }
    float transmission = m.transmission.x;
    if (m.tex[kTexLayer] != kInvalid)
    {
        float4 l = layerSample(m, kTexLayer, uv, duvdx, duvdy);
        transmission *= l.r;
        s.thinFilm *= l.b;
        s.specularWeight *= l.a;
    }
    if (m.tex[kTexSheen] != kInvalid)
    {
        float4 h = layerSample(m, kTexSheen, uv, duvdx, duvdy);
        s.sheenColor *= h.rgb;
        s.sheenRoughness *= h.a;
    }
    return transmission;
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
