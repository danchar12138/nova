// Ocean surface, drawn in `renderer.effects` by ray marching the FFT height field (no ocean mesh): every pixel whose view ray meets the displaced water
// surface before the scene surface gets the water shading: Fresnel reflection of the sky (+ sun glint), refraction of the scene behind with depth
// dependent absorption, in-scattered body color, subsurface glow on crests, foam from the wave Jacobian and along shores, caustics on the sea floor.
// With the camera below the surface the whole image gets the underwater absorption and scattering and the surface seen from below (Snell's window).
import nova.common;
import nova.envlight;
#ifdef NOVA_OCEAN_SHADOWS
import nova.rtscene;
import nova.pbr;
import nova.shadowdata;
#endif

struct OceanParams
{
    float4 sea;      // sea level y (m), wave scale, cascade 0 patch (m), cascade 1 patch (m)
    float4 absorb;   // absorption rgb (1/m), foam intensity
    float4 scatter;  // body scatter color rgb, subsurface strength
    float4 view;     // focal x, focal y, caustic texel size (m), time (s)
    float4 shore;    // shore foam depth (m), shallow flatten depth (m), caustics strength, caustics scale (1/m)
    float4 misc;     // sun glint roughness, underwater visibility cap (m), max distance (m), foam brightness
    float4 impulses[32]; // pairs of (xz, amplitude, start) and (width, speed, lifetime, reserved)
};

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<OceanParams>> ocean;
    DescriptorHandle<Texture2D<float4>> disp0;
    DescriptorHandle<Texture2D<float4>> disp1;
    DescriptorHandle<Texture2D<float4>> slope0;
    DescriptorHandle<Texture2D<float4>> slope1;
    DescriptorHandle<Texture3D<float>> causticMap;
    DescriptorHandle<Texture2D<float>> linearDepth;
    DescriptorHandle<Texture2D<float4>> input;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<SamplerState> samp;   // linear, repeat
    uint2 size;
#ifdef NOVA_OCEAN_SHADOWS
    DescriptorHandle<StructuredBuffer<uint>> scene;
#endif
};
ConstantBuffer<Params> p : register(b0);

static const float kOceanPi = 3.14159265358979;

#ifdef NOVA_OCEAN_IMPULSES
// Height and its analytic gradient from the same moving Gaussian ring.
float3 rippleAt(OceanParams o, float2 xz)
{
    float3 sum = float3(0, 0, 0);
    [loop] for (int i = 0; i < 16; ++i)
    {
        float4 a = o.impulses[2 * i], b = o.impulses[2 * i + 1];
        float age = o.view.w - a.w;
        if (b.z <= 0.0) break;
        if (age < 0.0 || age >= b.z) continue;
        float2 delta = xz - a.xy;
        float r = length(delta);
        float x = (r - b.y * age) / b.x;
        float h = a.z * exp(-x * x) * (1.0 - age / b.z);
        sum += float3(h, delta * (-2.0 * x * h / (b.x * max(r, 1e-5))));
    }
    return sum;
}
#endif

float3 displacementAt(OceanParams o, float2 xz, float lod)
{
    float3 d = p.disp0.SampleLevel(p.samp, xz / o.sea.z, lod).xyz;
    d += p.disp1.SampleLevel(p.samp, xz / o.sea.w, max(lod - 3.0, 0.0)).xyz;
    return d * float3(1.0, o.sea.y, 1.0);
}

float4 slopeFoamAt(OceanParams o, float2 xz, float lod)
{
    float4 a = p.slope0.SampleLevel(p.samp, xz / o.sea.z, lod);
    float4 b = p.slope1.SampleLevel(p.samp, xz / o.sea.w, max(lod - 3.0, 0.0));
    return float4((a.xy + b.xy) * o.sea.y, max(a.z, b.z), 0);
}

float causticPattern(float2 xz, float time, float scale)
{
    float2 pp = xz * scale;
    float2 i = pp;
    float c = 1.0;
    float inten = 0.005;
    for (int n = 0; n < 4; n++)
    {
        float t = time * (1.0 - 3.5 / float(n + 1));
        i = pp + float2(cos(t - i.x) + sin(t + i.y), sin(t - i.y) + cos(t + i.x));
        c += 1.0 / max(length(float2(pp.x / (sin(i.x + t) / inten), pp.y / (cos(i.y + t) / inten))), 1e-4);
    }
    c /= 4.0;
    c = 1.17 - pow(c, 1.4);
    return pow(saturate(abs(c)), 8.0);
}

float oceanCaustic(Texture3D<float> map, float2 xz, float depth, float2 camera, float cell, float3 sun, SamplerState samp)
{
    float3 flat = refract(-sun, float3(0, 1, 0), 1.0 / 1.33);
    float2 center = floor(camera / cell) * cell;
    float2 uv = (xz - flat.xz * depth / -flat.y - center) / (cell * 256.0) + 0.5;
    float2 edge = min(uv, 1.0 - uv);
    float coverage = saturate(min(edge.x, edge.y) * 12.0) * saturate((64.0 - depth) / 16.0);
    if (coverage <= 0.0)
        return 1.0;
    float slice = depth < 1.0 ? depth : log2(depth) + 1.0;
    return lerp(1.0, map.SampleLevel(samp, float3(uv, (slice + 0.5) / 8.0), 0), coverage);
}

#ifdef NOVA_OCEAN_SHADOWS
// Replace the original, air-side direct sun term with the transmitted sun. The HDR input already contains indirect light and emission.
float3 receiverSunDelta(FrameData f, OceanParams o, float3 position, float3 viewRay, uint2 pixel)
{
    float below = o.sea.x - position.y;
    if (below < 0.0)
        return float3(0, 0, 0);
    StructuredBuffer<uint> table = p.scene;
    RtScene sc;
    sc.tlas = DescriptorHandle<RaytracingAccelerationStructure>(uint2(table[0], 0));
    sc.instances = DescriptorHandle<StructuredBuffer<InstanceData>>(uint2(table[1], 0));
    sc.materials = DescriptorHandle<StructuredBuffer<MaterialData>>(uint2(table[2], 0));
    sc.env = p.env;
    sc.lights = DescriptorHandle<StructuredBuffer<LightData>>(uint2(0, 0));
    sc.linearClamp = DescriptorHandle<SamplerState>(uint2(table[4], 0));
    // The depth buffer locates the visible receiver. A short local query recovers its material and interpolated normals.
    Rng rng = makeRng(pixel, f.frameIndex);
    HitInfo hit;
    float tolerance = max(0.02, length(position - f.cameraPosition.xyz) * 2e-5);
    float3 direction = normalize(viewRay);
    if (!traceClosest(sc, position - direction * tolerance, direction, tolerance * 2.0, rng, hit))
        return float3(0, 0, 0);
    SurfaceHit h = shadeAt(sc, hit, direction);
    if (h.unlit || h.backface)
        return float3(0, 0, 0);
    Texture2D<float4> dfg = DescriptorHandle<Texture2D<float4>>(uint2(table[3], 0));
    BsdfInputs bs = makeBsdf(h.s, -direction, dfg, sc.linearClamp);
    float3 sun = f.sunDirection.xyz;
    float3 transmitted = refract(-sun, float3(0, 1, 0), 1.0 / 1.33);
    float cosT = max(-transmitted.y, 1e-4);
    float eta = 1.0 / 1.33;
    float rs = (eta * sun.y - cosT) / (eta * sun.y + cosT);
    float rp = (sun.y - eta * cosT) / (sun.y + eta * cosT);
    float transmittance = 1.0 - 0.5 * (rs * rs + rp * rp);
    float focus = oceanCaustic(p.causticMap, h.position.xz, below, f.cameraPosition.xz, o.view.z, sun, p.samp);
    float3 flux = f.sunRadiance.rgb * (sun.y * transmittance / cosT) * focus * exp(-o.absorb.rgb * below / cosT);
    bool receiveShadow = (sc.instances[hit.instance].flags & kInstanceReceiveShadow) != 0u;
    float3 rayOrigin = offsetOrigin(h, h.s.geometricNormal);
    float3 direct = float3(0, 0, 0);
    if (dot(h.s.geometricNormal, -transmitted) > 0.0 &&
        (!receiveShadow || !occludedMask(sc, rayOrigin, -transmitted, max(below / cosT - tolerance, 0.0), 2u, rng)))
        direct = evalDirect(bs, -transmitted, flux);
    bool pathTraced = (table[6] & 2u) != 0u;
    bool raySun = (table[6] & 1u) != 0u;
    float3 originalDirection = sun;
    float3 visibilityDirection = sun;
    if (pathTraced || (raySun && receiveShadow))
    {
        Rng solarRng = makeRng(pixel, f.frameIndex * 5u + 3u);
        float3 tangent, bitangent;
        orthonormalBasis(sun, tangent, bitangent);
        float cosTheta = 1.0 - nextFloat(solarRng) * (1.0 - cos(max(f.sunDirection.w, 1e-4)));
        float sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
        float phi = 2.0 * kOceanPi * nextFloat(solarRng);
        visibilityDirection = normalize(tangent * (sinTheta * cos(phi)) + bitangent * (sinTheta * sin(phi)) + sun * cosTheta);
        if (pathTraced) originalDirection = visibilityDirection;
    }
    float visibility = 1.0;
    if (pathTraced || (receiveShadow && raySun))
        visibility = occludedMask(sc, rayOrigin, visibilityDirection, 1e6, pathTraced ? 0xffu : 2u, rng) ? 0.0 : 1.0;
    if (receiveShadow && table[5] != kInvalid)
    {
        StructuredBuffer<ShadowData> shadow = DescriptorHandle<StructuredBuffer<ShadowData>>(uint2(table[5], 0));
        ShadowData sd = shadow[0];
        float viewDepth = -mul(f.view, float4(h.position, 1.0)).z;
        if (raySun)
            visibility *= sunShadowLite(sd, h.position, h.s.geometricNormal, viewDepth, float2(pixel), f.frameIndex);
        else if (!pathTraced)
        {
            visibility = sunShadow(sd, h.position, h.s.geometricNormal, viewDepth, float2(pixel), f.frameIndex, f.sunDirection.w);
            EnvData env = p.env[0];
            if (visibility > 0.0 && sd.extra.x > 0.0 && env.linearDepth != kInvalid)
            {
                Texture2D<float> depth = DescriptorHandle<Texture2D<float>>(uint2(env.linearDepth, 0));
                visibility *= contactShadow(depth, f, h.position, h.s.geometricNormal, sun, sd.extra.x, sd.extra.y, float2(pixel));
            }
        }
    }
    float3 original = dot(h.s.geometricNormal, originalDirection) > 0.0 ? evalDirect(bs, originalDirection, f.sunRadiance.rgb) * visibility : float3(0, 0, 0);
    return (direct - original) * o.shore.z;
}

// Receiver pass: the transmitted-sun correction of every pixel whose visible surface lies below the sea level, zero elsewhere. It runs as its own dispatch so the
// ray query and BRDF code stay out of the register budget of the (full screen) water shader; `main` only reads the result.
[shader("compute")]
[numthreads(8, 8, 1)]
void receivers(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    OceanParams o = p.ocean[0];
    FrameData f = p.frame[0];
    float3 result = float3(0, 0, 0);
    Texture2D<float> depthTex = p.linearDepth;
    float sceneDepth = depthTex.Load(int3(id.xy, 0));
    bool causticsOn = o.shore.z > 0.0 && f.sunDirection.y > 0.001 && any(f.sunRadiance.rgb > 0.0);
    if (causticsOn && sceneDepth > 0.0)
    {
        float2 ndc = (float2(id.xy) + 0.5 - f.jitter.xy) / float2(p.size) * float2(2, -2) + float2(-1, 1);
        float3 ray = mul(float3(ndc.x / o.view.x, ndc.y / o.view.y, -1.0), (float3x3)f.view);   // linear depth is along the view axis: position = origin + ray * depth
        float3 q = f.cameraPosition.xyz + ray * sceneDepth;
        if (q.y <= o.sea.x)
            result = receiverSunDelta(f, o, q, ray, id.xy);
    }
    p.output[id.xy] = float4(result, 0);
}

float3 receiverDelta(uint2 pixel)
{
    Texture2D<float4> delta = DescriptorHandle<Texture2D<float4>>(uint2(p.scene[7], 0));
    return delta.Load(int3(pixel, 0)).rgb;
}
#endif

float hash12(float2 p2)
{
    float3 p3 = frac(float3(p2.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return frac((p3.x + p3.y) * p3.z);
}

float noise2(float2 x)
{
    float2 i = floor(x), f = frac(x);
    f = f * f * (3.0 - 2.0 * f);
    return lerp(lerp(hash12(i), hash12(i + float2(1, 0)), f.x), lerp(hash12(i + float2(0, 1)), hash12(i + float2(1, 1)), f.x), f.y);
}

float3 skyRadiance(EnvData e, FrameData f, float3 dir, float roughness)
{
    if (e.present != 0)
        return envSpecular(e, dir, roughness);
    return f.background.rgb + f.ambient.rgb * (1.0 / kOceanPi);
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= p.size.x || id.y >= p.size.y)
        return;
    Texture2D<float4> inputTex = p.input;
    Texture3D<float> causticTex = p.causticMap;
    float4 color = inputTex.Load(int3(id.xy, 0));
    OceanParams o = p.ocean[0];
    FrameData f = p.frame[0];
    EnvData e = p.env[0];
    float2 ndc = (float2(id.xy) + 0.5 - f.jitter.xy) / float2(p.size) * float2(2, -2) + float2(-1, 1);
    float3 dirView = normalize(float3(ndc.x / o.view.x, ndc.y / o.view.y, -1.0));
    float3 d = normalize(mul(dirView, (float3x3)f.view));
    float3 origin = f.cameraPosition.xyz;
    float sea = o.sea.x;
    Texture2D<float> depthTex = p.linearDepth;
    float sceneDepth = depthTex.Load(int3(id.xy, 0));
    float tScene = sceneDepth > 0.0 ? sceneDepth / max(-dirView.z, 1e-3) : 1e30;
    float exposure = f.environment.z > 0.5 ? p.exposureState[0].x * f.environment.w : f.environment.w;
    float3 sunDir = f.sunDirection.xyz;
    float3 sunRad = f.sunRadiance.rgb;
    bool causticsOn = o.shore.z > 0.0 && sunDir.y > 0.001 && any(sunRad > 0.0);
    float3 skyAmbient = e.present != 0 ? envIrradiance(e, float3(0, 1, 0)) : f.ambient.rgb * (1.0 / kOceanPi);
    float3 absorb = o.absorb.rgb;
    float pixelAngle = 2.0 / (o.view.y * float(p.size.y));

    bool underwater = origin.y < sea;
    if (!underwater && d.y > -1e-4)
    {
        p.output[id.xy] = color;
        return;
    }

    // ---- ray against the surface -------------------------------------------------------------------------------------
    float t = (sea - origin.y) / d.y;
    bool hitSurface = (t > 0.0) && (t < o.misc.z);
    float3 N = float3(0, 1, 0);
    float foam = 0.0;
    float3 P = origin + d * max(t, 0.0);
    if (hitSurface)
    {
        float waveScale = o.sea.y;
        for (int it = 0; it < 4; it++)
        {
            P = origin + d * t;
            float lod = log2(max(t * pixelAngle / (o.sea.z / 256.0), 1.0));
            float2 q = P.xz;
            for (int j = 0; j < 2; j++)
                q = P.xz - displacementAt(o, q, lod).xz;
            float h = displacementAt(o, q, lod).y;
#ifdef NOVA_OCEAN_IMPULSES
            float3 ripple = rippleAt(o, P.xz);
            h += ripple.x;
#endif
            float tNew = (sea + h - origin.y) / d.y;
            t = (it < 3) ? tNew : t;
            if (it == 3)
            {
                float4 sf = slopeFoamAt(o, q, lod);
#ifdef NOVA_OCEAN_IMPULSES
                sf.xy += ripple.yz;
#endif
                N = normalize(float3(-sf.x, 1.0, -sf.y));
                foam = sf.z;
                P = origin + d * t;
            }
        }
        hitSurface = t > 0.0 && t < o.misc.z;
    }

    if (underwater)
    {
        // The camera is below the surface: absorption and scattering along the view ray, the surface seen from below.
        float depthCam = sea - origin.y;
        float3 lightIn = (skyAmbient * 1.4 + sunRad * (max(sunDir.y, 0.0) / kOceanPi) * 0.5) * exp(-absorb * depthCam * 0.7);
        float cap = o.misc.y;
        float path = min(tScene, cap);
        bool surfaceVisible = hitSurface && d.y > 0.0 && t < tScene;
        if (surfaceVisible)
        {
            path = t;
            float3 nUp = -N;
            float cosI = saturate(dot(-d, nUp)) ;
            float sin2t = (1.0 - cosI * cosI) * 1.7689;   // (1.33)^2: refraction from water into air
            float F = 0.02 + 0.98 * pow(1.0 - saturate(cosI), 5.0);
            if (sin2t >= 1.0)
                F = 1.0;   // total internal reflection: the water looks like a mirror of the underwater scene
            float3 inScatter = o.scatter.rgb * lightIn;
            color.rgb = lerp(color.rgb * exp(-absorb * path * 0.2), inScatter, F);
        }
        float3 Tr = exp(-absorb * path);
        float3 inscatter = o.scatter.rgb * lightIn * (1.0 - Tr);
        float3 lit = color.rgb;
        if (causticsOn && sceneDepth > 0.0 && !surfaceVisible)
        {
            float3 Q = origin + d * tScene;
#ifdef NOVA_OCEAN_SHADOWS
            lit = max(lit + receiverDelta(id.xy) * exposure, 0.0);
#else
            float below = max(sea - Q.y, 0.0);
            float legacy = causticPattern(Q.xz, o.view.w, o.shore.w) * 4.0;
            float focus = oceanCaustic(causticTex, Q.xz, below, origin.xz, o.view.z, sunDir, p.samp);
            float cs = (legacy + (focus - 1.0)) * o.shore.z * exp(-absorb.g * below) * saturate(sunDir.y * 3.0);
            lit *= max(1.0 + cs, 0.0);
#endif
        }
        color.rgb = lit * Tr + inscatter * exposure;
        p.output[id.xy] = color;
        return;
    }

    if (!hitSurface || t >= tScene)
    {
        p.output[id.xy] = color;
        return;
    }

    // ---- shading the water seen from above -----------------------------------------------------------------------------
    float3 V = -d;
    float pathLen = min(tScene - t, 400.0);
    float verticalDepth = pathLen * max(-d.y, 0.05);
    // Waves flatten in the shallows.
    float shallow = saturate(verticalDepth / max(o.shore.y, 0.01));
    N = normalize(lerp(float3(0, 1, 0), N, shallow * 0.8 + 0.2));
    float NoV = max(dot(N, V), 0.03);
    float F = 0.02 + 0.98 * pow(1.0 - NoV, 5.0);
    float3 R = reflect(-V, N);
    R.y = max(R.y, 0.02);
    float3 reflection = skyRadiance(e, f, normalize(R), 0.03);
    // Sun glint (GGX).
    float a = max(o.misc.x, 0.02);
    float a2 = a * a;
    float3 H = normalize(sunDir + V);
    float NoH = saturate(dot(N, H)), NoL = saturate(dot(N, sunDir));
    float dd = NoH * NoH * (a2 - 1.0) + 1.0;
    float D = a2 / (kOceanPi * dd * dd);
    float VoH = saturate(dot(V, H));
    float Fs = 0.02 + 0.98 * pow(1.0 - VoH, 5.0);
    float3 glint = sunRad * (D * Fs * 0.25 / NoV) * step(0.0, sunDir.y);

    // Refraction: look at the scene behind through the distorted surface; objects in front of the water are not smeared into it.
    float2 uv = (float2(id.xy) + 0.5) / float2(p.size);
    float2 offset = N.xz * 0.04 * saturate(verticalDepth * 0.5) / max(t * 0.02, 1.0) * float2(1, 1);
    int2 refrPix = int2((uv + offset) * float2(p.size));
    refrPix = clamp(refrPix, int2(0, 0), int2(p.size) - 1);
    float refrScene = depthTex.Load(int3(refrPix, 0));
    float2 refrNdc = (float2(refrPix) + 0.5 - f.jitter.xy) / float2(p.size) * float2(2, -2) + float2(-1, 1);
    float3 refrDirView = float3(refrNdc.x / o.view.x, refrNdc.y / o.view.y, -1.0);
    bool useRefracted = refrScene <= 0.0 || refrScene * length(refrDirView) > t;
    float3 behind = useRefracted ? inputTex.Load(int3(refrPix, 0)).rgb : color.rgb;
    float3 Tr = exp(-absorb * pathLen);
    if (causticsOn && (useRefracted ? refrScene : sceneDepth) > 0.0)
    {
        float3 Q = useRefracted ? origin + mul(refrDirView, (float3x3)f.view) * refrScene : origin + d * tScene;
        if (Q.y <= sea)
        {
#ifdef NOVA_OCEAN_SHADOWS
            behind = max(behind + receiverDelta(useRefracted ? uint2(refrPix) : id.xy) * exposure, 0.0);
#else
            float below = sea - Q.y;
            float legacy = causticPattern(Q.xz, o.view.w, o.shore.w) * 4.0;
            float focus = oceanCaustic(causticTex, Q.xz, below, origin.xz, o.view.z, sunDir, p.samp);
            float cs = (legacy + (focus - 1.0)) * o.shore.z * exp(-absorb.g * below) * saturate(sunDir.y * 3.0);
            behind *= max(1.0 + cs, 0.0);
#endif
        }
    }
    float3 bodyLight = skyAmbient * 0.8 + sunRad * (max(sunDir.y, 0.0) / kOceanPi) * 0.5;
    float3 body = o.scatter.rgb * bodyLight * (1.0 - Tr) * exposure;
    // Subsurface glow through thin crests lit from behind.
    float crest = saturate((P.y - sea) * 0.8 + 0.1);
    float sssTerm = pow(saturate(dot(-V, sunDir) * 0.5 + 0.5), 4.0) * crest * o.scatter.w;
    body += o.scatter.rgb * sunRad * sssTerm * 0.05 * exposure;
    float3 water = behind * Tr + body;
    water = lerp(water, reflection * exposure, F) + glint * exposure;

    // Foam: wave breaking (Jacobian) and shores (shallow water with moving noise).
    float2 fx = P.xz;
    float foamNoise = noise2(fx * 1.7 + o.view.w * 0.3) * 0.6 + noise2(fx * 5.3 - o.view.w * 0.5) * 0.4;
    float shoreFoam = (1.0 - smoothstep(0.0, o.shore.x, verticalDepth)) * smoothstep(0.25, 0.75, foamNoise + 0.15 * (1.0 - verticalDepth / max(o.shore.x, 0.01)));
    float foamMask = saturate(foam * o.absorb.w * (0.5 + foamNoise) + shoreFoam);
    float3 foamColor = (skyAmbient * 0.9 + sunRad * (NoL / kOceanPi) * 0.8) * o.misc.w * exposure;
    water = lerp(water, foamColor, foamMask * 0.9);

    // Fade into the scene where the water gets very shallow (no hard edge at the shore line).
    float alpha = saturate(verticalDepth * 6.0 + foamMask * 0.5);
    color.rgb = lerp(color.rgb, water, alpha);
    p.output[id.xy] = color;
}
