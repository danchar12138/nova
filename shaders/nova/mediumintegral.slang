// Integral of exp(-sigma*s) over a constant segment, including zero extinction. For thin segments
// the Taylor remainder in the normalized integral is bounded by x^3/24; avoid cancellation in 1-exp(-x).
float mediumSegmentIntegral(float sigma, float distance)
{
    float x = sigma * distance;
    return x < 0.01 ? distance * (1.0 - x * (0.5 - x / 6.0)) : (1.0 - exp(-x)) / sigma;
}

// Homogeneous segment. Supply nonnegative extinction per metre, source radiance per metre,
// and actual ray length (not axial z). Returns linear in-scattering and transmittance.
float4 mediumSegment(float3 source, float extinction, float metres)
{
    return float4(source * mediumSegmentIntegral(extinction, metres), exp(-extinction * metres));
}

// Front-to-back composition. A surface is float4(linearRadiance, 0); empty space is (0,0,0,1).
float4 composeMedium(float4 front, float4 back)
{
    return float4(front.rgb + front.a * back.rgb, front.a * back.a);
}
