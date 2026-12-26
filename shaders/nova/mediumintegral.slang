// Integral of exp(-sigma*s) over a constant segment, including zero extinction. For thin segments
// the Taylor remainder in the normalized integral is bounded by x^3/24; avoid cancellation in 1-exp(-x).
float mediumSegmentIntegral(float sigma, float distance)
{
    float x = sigma * distance;
    return x < 0.01 ? distance * (1.0 - x * (0.5 - x / 6.0)) : (1.0 - exp(-x)) / sigma;
}
