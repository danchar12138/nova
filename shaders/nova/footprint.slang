// Pass IDs and hash seeds as nointerpolation uint. Differentiate continuous coordinates
// BEFORE floor/frac or divergent flow. Compute shaders supply analytic widths in cycles/pixel.
// Periodic integral over a single box footprint. 0 <= lo <= hi <= 1.
float periodicCoverage(float phase, float lo, float hi, float width)
{
    float center = frac(phase);
    float duty = hi - lo;
    if (width <= 1e-6)
        return center >= lo && center < hi ? 1.0 : 0.0;
    float2 ends = center + float2(-0.5, 0.5) * width;
    float2 area = floor(ends) * duty + clamp(frac(ends) - lo, 0.0, duty);
    return saturate((area.y - area.x) / width);
}

// Single non-repeating interval. For a varying signal on a grid, weight each intersected
// cell by the product of its axis coverages, then sum. Pass offsets relative to the cell
// to retain precision. For footprints spanning many cells, use filtered levels instead.
float intervalCoverage(float center, float lo, float hi, float width)
{
    if (width <= 1e-6)
        return center >= lo && center < hi ? 1.0 : 0.0;
    float a = saturate((lo - center) / width + 0.5);
    float b = saturate((hi - center) / width + 0.5);
    return max(0.0, b - a);
}

// First-order coverage of a negative-inside signed distance. Supply fwidth(distance).
float edgeCoverage(float distance, float width)
{
    return width > 0 ? saturate(0.5 - distance / width) : (distance <= 0 ? 1.0 : 0.0);
}

// Stable per-cell seed. Use integer cell coordinates, never interpolated instance values.
uint cellSeed(int2 cell, uint instanceID)
{
    uint3 v = uint3(asuint(cell), instanceID) * 1664525u + 1013904223u;
    v.x += v.y * v.z;
    v.y += v.z * v.x;
    v.z += v.x * v.y;
    v ^= v >> 16;
    return v.x + v.y * v.z;
}

// A unit pixel box contributes 1/12 per axis. Match a separable tent reconstruction
// (two boxes convolved) to reduce sensitivity to where a peak falls between samples.
// Inputs are perceptual GGX roughness and differences of unit normals over one pixel.
// This broadens the lobe, it does not filter discrete light selection or replace shadow filtering.
float normalFootprintVariance(float3 normalDx, float3 normalDy)
{
    return (dot(normalDx, normalDx) + dot(normalDy, normalDy)) / 6.0;
}

float roughnessFromVariance(float roughness, float variance)
{
    float alpha = roughness * roughness;
    return sqrt(sqrt(saturate(alpha * alpha + variance)));
}

float filteredRoughness(float roughness, float3 normalDx, float3 normalDy)
{
    return roughnessFromVariance(roughness, normalFootprintVariance(normalDx, normalDy));
}

// Share seed and weight across camera, shadow and reflection. Use complementary tests on
// the two LODs. Quantize in a common stable domain, not screen pixels or time.
bool keepCoverage(uint seed, float weight)
{
    return (seed >> 8) < saturate(weight) * 16777216.0;
}
