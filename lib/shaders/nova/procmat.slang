// Projection and noise primitives for project shaders.
__exported import nova.noise;

/// Blend weights of the three projection planes (x, y, z) for a normal; `sharpness` 1 is soft, 8 nearly a hard switch.
float3 procTriplanarWeights(float3 n, float sharpness)
{
    float3 w = pow(abs(n), float3(sharpness, sharpness, sharpness));
    return w / max(w.x + w.y + w.z, 1e-5);
}

/// Triplanar projection of a 2D function: `uvX` = (p.zy), `uvY` = (p.xz), `uvZ` = (p.xy) are what the caller samples with.
float2 procTriplanarUvX(float3 p) { return p.zy; }
float2 procTriplanarUvY(float3 p) { return p.xz; }
float2 procTriplanarUvZ(float3 p) { return p.xy; }

/// Layered noise 0..1: `layers` octaves of Perlin noise at `scale` cycles per meter.
float procNoiseLayers(float3 p, uint seed, float scale, int layers)
{
    return noiseFbm3(p * scale, seed, layers, 2.0, 0.5) * 0.5 + 0.5;
}
