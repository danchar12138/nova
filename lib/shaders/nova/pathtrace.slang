// Reference path tracer (PLAN 4.9, P7): unidirectional path tracing with next event estimation for the sun and the local lights,
// GGX VNDF + cosine mixture sampling of the same BSDF the raster resolve evaluates (nova/pbr), the environment map and the uniform
// ambient as sky light. Rays are DXR 1.1 inline ray queries against the TLAS the renderer builds from the scene instances.
// One dispatch adds `sampleCount` samples per pixel to a running sum; the average (times the exposure) goes to `output`.
import nova.common;
import nova.pbr;
import nova.envlight;
import nova.rtscene;
import nova.ptcore;
import nova.rcache;
#ifdef NOVA_REFERENCE_CAMERA_MOTION
import nova.refcamera;
#endif
#ifdef NOVA_REFERENCE_FOG
import nova.refmedium;
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
import nova.atmosphere;
#endif
#ifdef NOVA_REFERENCE_ENVIRONMENT
import nova.refenv;
#endif

// Layout matches ReferenceTracer.dispatchData. Optional members are read only in their variants.
struct ReferenceDispatch
{
    uint2 size;
    uint firstSample;
    uint sampleCount;
    uint sampleOffset;
    uint maxBounces;
    float maxRadiance;
    uint padding;
    float4 cinemaRight;
    float4 cinemaUp;
    float4 cinemaTravel;
    float4 cameraMedium;
};

struct Params
{
    DescriptorHandle<StructuredBuffer<FrameData>> frame;
    DescriptorHandle<StructuredBuffer<InstanceData>> instances;
    DescriptorHandle<StructuredBuffer<MaterialData>> materials;
    DescriptorHandle<StructuredBuffer<LightData>> lights;
    DescriptorHandle<StructuredBuffer<EnvData>> env;
    DescriptorHandle<Texture2D<float4>> dfg;
    DescriptorHandle<SamplerState> linearClamp;
    DescriptorHandle<RWTexture2D<float4>> accum;
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<RaytracingAccelerationStructure> tlas;
    DescriptorHandle<StructuredBuffer<ReferenceDispatch>> dispatchData;
#ifdef NOVA_REFERENCE_CAMERA_MOTION
    DescriptorHandle<StructuredBuffer<float4>> cameraMotion;
#endif
#ifdef NOVA_REFERENCE_FOG
    DescriptorHandle<StructuredBuffer<float4>> fogData;
#endif
#ifdef NOVA_REFERENCE_ATMOSPHERE
    DescriptorHandle<StructuredBuffer<AtmosphereData>> atmosphereData;
#endif
#ifdef NOVA_REFERENCE_ENVIRONMENT
    DescriptorHandle<Texture2D<float4>> referenceEnvironment;
    DescriptorHandle<StructuredBuffer<float>> environmentCdf;
#endif
};
ConstantBuffer<Params> p : register(b0);

// ---- the path: nova/ptcore, shared with the real-time path tracer ------------------------------------------------------
float3 tracePath(RtScene sc, float3 origin, float3 dir, inout Rng rng, FrameData f, ReferenceDispatch dispatch)
{
    Texture2D<float4> dfgTable = p.dfg;
    SamplerState dfgSampler = p.linearClamp;
    float firstHit;
#ifdef NOVA_REFERENCE_CAMERA_MEDIUM
    float4 cameraMedium = dispatch.cameraMedium;
    return ptPath(sc, origin, dir, rng, f, dispatch.maxBounces, true, dfgTable, dfgSampler, NoCache(), firstHit, ptAbsorption(cameraMedium.rgb, cameraMedium.w));
#else
    return ptPath(sc, origin, dir, rng, f, dispatch.maxBounces, true, dfgTable, dfgSampler, NoCache(), firstHit);
#endif
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    ReferenceDispatch dispatch = p.dispatchData[0];
    if (any(id.xy >= dispatch.size))
        return;
    FrameData f = p.frame[0];
    RtScene sc;
    sc.instances = p.instances;
    sc.materials = p.materials;
    sc.lights = p.lights;
    sc.env = p.env;
    sc.tlas = p.tlas;
    sc.linearClamp = p.linearClamp;
#ifdef NOVA_REFERENCE_ATMOSPHERE
    sc.air = p.atmosphereData[0];
#endif
#ifdef NOVA_REFERENCE_ENVIRONMENT
    sc.referenceEnvironment.source = p.referenceEnvironment;
    sc.referenceEnvironment.cdf = p.environmentCdf;
    uint sourceWidth, sourceHeight;
    p.referenceEnvironment.GetDimensions(sourceWidth, sourceHeight);
    float scale = max(1.0, max(float(sourceWidth) / 2048.0, float(sourceHeight) / 1024.0));
    sc.referenceEnvironment.size = max(uint2(1, 1), uint2(ceil(float2(sourceWidth, sourceHeight) / scale)));
#endif
#ifdef NOVA_REFERENCE_FOG
    sc.fog = loadReferenceFog(p.fogData);
#endif
    float exposure = f.environment.w;
    // Compensate within a dispatch: repeated additions to a large FP32 sum otherwise bias
    // even a constant background at high spp. Preserve the rounding residual under fast math.
    precise float3 sum = float3(0, 0, 0);
    precise float3 residual = float3(0, 0, 0);
#ifdef NOVA_REFERENCE_RADIANCE_AUDIT
    float invalidSamples = 0.0;
#endif
#ifdef NOVA_CINEMA_CAMERA
    float4 cinemaRight = dispatch.cinemaRight;  // xyz unit camera right, w aperture radius (m)
    float4 cinemaUp = dispatch.cinemaUp;        // xyz unit camera up, w focus distance (m)
    float3 cinemaTravel = dispatch.cinemaTravel.xyz;
#endif
    for (uint s = 0; s < dispatch.sampleCount; s++)
    {
        Rng rng = makeRng(id.xy, dispatch.sampleOffset + dispatch.firstSample + s);
        float2 jitter = float2(nextFloat(rng), nextFloat(rng));
        float2 pixelNdc = (float2(id.xy) + jitter) * f.screen.zw * float2(2, -2) + float2(-1, 1);
#ifdef NOVA_REFERENCE_ORTHOGRAPHIC
        float4 nearPoint = mul(f.invViewProj, float4(pixelNdc, 1.0, 1.0));
        float4 farPoint = mul(f.invViewProj, float4(pixelNdc, 0.0, 1.0));
        float3 origin = nearPoint.xyz / nearPoint.w;
        float3 dir = normalize(farPoint.xyz / farPoint.w - origin);
#else
        float4 far = mul(f.invViewProj, float4(pixelNdc, 0.001, 1.0));
        float3 origin = f.cameraPosition.xyz;
        float3 dir = normalize(far.xyz / far.w - origin);
#endif
#ifdef NOVA_REFERENCE_CAMERA_MOTION
        ReferenceCameraRay motionRay = referenceCameraRay(p.cameraMotion, pixelNdc, nextFloat(rng));
        origin = motionRay.origin;
        dir = motionRay.direction;
#endif
#ifdef NOVA_CINEMA_CAMERA
#ifdef NOVA_REFERENCE_CAMERA_MOTION
        float3 forward = motionRay.forward;
        float3 lensRight = motionRay.right;
        float3 lensUp = motionRay.up;
#else
        float3 forward = -cross(cinemaRight.xyz, cinemaUp.xyz);
        float3 lensRight = cinemaRight.xyz;
        float3 lensUp = cinemaUp.xyz;
#endif
        float focusDistance = cinemaUp.w;
#ifdef NOVA_REFERENCE_ORTHOGRAPHIC
        focusDistance = max(1e-4, focusDistance - dot(origin - f.cameraPosition.xyz, forward));
#endif
        float3 focusRay = dir * (focusDistance / max(1e-4, dot(dir, forward)));
        float phi = 6.28318530718 * nextFloat(rng);
        float radius = sqrt(nextFloat(rng)) * cinemaRight.w;
        float3 lens = radius * (lensRight * cos(phi) + lensUp * sin(phi));
        origin += lens;
#ifndef NOVA_REFERENCE_CAMERA_MOTION
        origin += cinemaTravel * (nextFloat(rng) - 0.5);
#endif
        dir = normalize(focusRay - lens);
#endif
#ifdef NOVA_REFERENCE_DISPERSION
        // A full RGB sample shares the camera, shutter and random sequence. Trace complete paths
        // so subsequent interfaces see the same band. Audit and clamp only the assembled sample.
        float3 radiance = float3(0, 0, 0);
        [loop] for (uint band = 0; band < 3; ++band)
        {
            sc.dispersionBand = float(band) - 1.0;
            Rng bandRng = rng;
            float3 result = tracePath(sc, origin, dir, bandRng, f, dispatch);
            radiance[band] = result[band];
        }
#else
        float3 radiance = tracePath(sc, origin, dir, rng, f, dispatch);
#endif
        if (!all(isfinite(radiance)))
        {
#ifdef NOVA_REFERENCE_RADIANCE_AUDIT
            invalidSamples += 1.0;
#endif
            radiance = float3(0, 0, 0);
        }
        if (dispatch.maxRadiance > 0.0)
        {
            float lum = luminance(radiance) * exposure;
            if (lum > dispatch.maxRadiance)
                radiance *= dispatch.maxRadiance / lum;
        }
        precise float3 corrected = radiance - residual;
        precise float3 updated = sum + corrected;
        residual = (updated - sum) - corrected;
        sum = updated;
    }
    RWTexture2D<float4> accum = p.accum;
    float3 total = sum + (dispatch.firstSample > 0 ? accum[id.xy].rgb : float3(0, 0, 0));
#ifdef NOVA_REFERENCE_RADIANCE_AUDIT
    // The private accumulator alpha records invalid samples. Display alpha remains one.
    // Float32 count precision is sufficient to preserve the nonzero failure signal.
    invalidSamples += dispatch.firstSample > 0 ? accum[id.xy].w : 0.0;
    accum[id.xy] = float4(total, invalidSamples);
#else
    accum[id.xy] = float4(total, 1.0);
#endif
    RWTexture2D<float4> output = p.output;
    output[id.xy] = float4(total / float(dispatch.firstSample + dispatch.sampleCount) * exposure, 1.0);
}
