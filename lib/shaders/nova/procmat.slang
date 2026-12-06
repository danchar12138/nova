// Procedural material functions for Slang materials and compute shaders: triplanar blending, noise layering, wear masks and simple patterns.
// Built on nova.noise (identical to the CPU noise). `import nova.procmat;`
//   float3 w = procTriplanarWeights(i.normal, 4.0);
//   float wear = procWear(i.position, i.normal, 3u, 0.5);
//   float3 color = lerp(paint, metal, wear);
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

/// Wear mask 0..1 (1 = worn): noise that concentrates on surfaces facing up and on noisy ridges; `amount` 0..1 sets the covered fraction.
float procWear(float3 p, float3 n, uint seed, float amount)
{
    float broad = procNoiseLayers(p, seed, 1.7, 4);
    float grain = noiseValue3(p * 40.0, seed + 5u) * 0.5 + 0.5;
    float exposure = 0.6 + 0.4 * saturate(n.y);
    float v = (broad * 0.8 + grain * 0.2) * exposure;
    return smoothstep(1.0 - amount, 1.0 - amount + 0.15, v);
}

/// A checker pattern 0/1 with `cells` cells per unit.
float procChecker(float2 uv, float cells)
{
    float2 c = floor(uv * cells);
    return fmod(c.x + c.y, 2.0);
}

/// Staggered bricks: x = mortar mask (1 on mortar), y = a per-brick random 0..1.
float2 procBricks(float2 uv, float2 count, float mortar)
{
    float row = floor(uv.y * count.y);
    float shift = fmod(row, 2.0) * 0.5;
    float2 b = float2(frac(uv.x * count.x + shift), frac(uv.y * count.y));
    float edge = min(min(b.x, 1.0 - b.x), min(b.y * 1.8, (1.0 - b.y) * 1.8));
    float id = floor(uv.x * count.x + shift);
    float tint = noiseValue3(float3(id * 1.7, row * 2.3, 0.0), 0u) * 0.5 + 0.5;
    return float2(1.0 - smoothstep(mortar * 0.5, mortar, edge), tint);
}
