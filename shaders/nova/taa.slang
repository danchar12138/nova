// Temporal anti-aliasing and upsampling in exposed linear HDR. Gather current samples at their actual
// projection offsets. Reproject the previous display image and clip it against local YCoCg statistics.
struct Params
{
    DescriptorHandle<Texture2D<float4>> current;
    DescriptorHandle<Texture2D<float4>> history;
    DescriptorHandle<Texture2D<float>> depth;
    DescriptorHandle<Texture2D<float2>> motion;    // uv-space motion: where this pixel was in the previous frame = uv + motion
    DescriptorHandle<RWTexture2D<float4>> output;
    DescriptorHandle<SamplerState> linearClamp;
    DescriptorHandle<StructuredBuffer<float4>> exposureState;
    DescriptorHandle<Texture2D<float>> historyDepth;
    DescriptorHandle<Texture2D<float2>> mirrorMotion;
    DescriptorHandle<Texture2D<float4>> mirrorLayer;
    uint2 dimensions; // packed 16-bit width and height of output and current
    float2 jitter;
    float2 historyJitter;
    uint2 stableTiles;
    float blend;     // weight of the current frame at rest, about 0.1
    float historyScale; // fixed current exposure / exposure used for history
    uint guides; // depth, mirror motion, mirror layer, integrated color, auto exposure, history, stable inputs
};
ConstantBuffer<Params> p : register(b0);

uint2 displaySize() { return uint2(p.dimensions.x & 65535u, p.dimensions.x >> 16); }
uint2 renderSize() { return uint2(p.dimensions.y & 65535u, p.dimensions.y >> 16); }

float3 toYCoCg(float3 c) { return float3(0.25 * c.r + 0.5 * c.g + 0.25 * c.b, 0.5 * c.r - 0.5 * c.b, -0.25 * c.r + 0.5 * c.g - 0.25 * c.b); }

// At native resolution, snapping the interpolation phase to a texel moves
// even a linear ramp as the projection jitters. Reconstruct at the true phase
// with a curvature correction along each axis. Bound it to the four enclosing
// colors so a negative lobe cannot spread HDR energy into a flat neighbour.
float3 reconstructNative(Texture2D<float4> image, int2 at, float2 uv)
{
    int2 hi = int2(displaySize()) - 1;
    int2 sx = int2(sign(p.jitter.x), 0), sy = int2(0, sign(p.jitter.y));
    float2 f = abs(p.jitter);
    float3 a = image.Load(int3(at, 0)).rgb;
    float3 b = image.Load(int3(clamp(at + sx, 0, hi), 0)).rgb;
    float3 c = image.Load(int3(clamp(at + sy, 0, hi), 0)).rgb;
    float3 d = image.Load(int3(clamp(at + sx + sy, 0, hi), 0)).rgb;
    float3 x0 = lerp(a, c, f.y), x1 = lerp(b, d, f.y);
    float3 y0 = lerp(a, b, f.x), y1 = lerp(c, d, f.x);
    float2 ox = float2(sx) / float2(displaySize()), oy = float2(sy) / float2(displaySize());
    float3 xm = image.SampleLevel(p.linearClamp, uv - ox + oy * f.y, 0).rgb;
    float3 xp = image.SampleLevel(p.linearClamp, uv + 2*ox + oy * f.y, 0).rgb;
    float3 ym = image.SampleLevel(p.linearClamp, uv - oy + ox * f.x, 0).rgb;
    float3 yp = image.SampleLevel(p.linearClamp, uv + 2*oy + ox * f.x, 0).rgb;
    float3 dx = lerp(2*x0 - xm - x1, 2*x1 - x0 - xp, f.x);
    float3 dy = lerp(2*y0 - ym - y1, 2*y1 - y0 - yp, f.y);
    float2 k = 0.75 * f * (1.0 - f);
    // No curvature estimate across the image boundary. Preserve equal
    // weights at a half-pixel crossing even next to a clamped texel.
    if (at.x < 2 || at.x >= hi.x-1) k.x = 0;
    if (at.y < 2 || at.y >= hi.y-1) k.y = 0;
    float3 value = lerp(x0, x1, f.x) + k.x * dx + k.y * dy;
    float3 lo = min(min(a,b), min(c,d)), high = max(max(a,b), max(c,d));
    // An isolated line has equal outer samples. Preserve its compact support
    // until the wider span carries at least twice the inner contrast (3x on a ramp).
    float3 innerX = x1 - x0, innerY = y1 - y0;
    float3 outerX = xp - xm, outerY = yp - ym;
    float inner = dot(innerX,innerX) + dot(innerY,innerY);
    float outer = dot(outerX,outerX) + dot(outerY,outerY);
    float2 edge = smoothstep(0.25, 0.75, f);
    float3 compact = lerp(lerp(a,b,edge.x), lerp(c,d,edge.x), edge.y);
    return lerp(compact, clamp(value, lo, high), smoothstep(0.0, 4.0, outer / max(inner, 1e-12)));
}

// Catmull-Rom filtered history (5 bilinear taps, Jimenez 2016).
float3 sampleHistory(float2 uv)
{
    float2 pos = uv * float2(displaySize());
    float2 center = floor(pos - 0.5) + 0.5;
    float2 f = pos - center;
    float2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
    float2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
    float2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
    float2 w3 = f * f * (-0.5 + 0.5 * f);
    float2 w12 = w1 + w2;
    float2 tc12 = (center + w2 / w12) / float2(displaySize());
    float2 tc0 = (center - 1.0) / float2(displaySize());
    float2 tc3 = (center + 2.0) / float2(displaySize());
    Texture2D<float4> h = p.history;
    SamplerState s = p.linearClamp;
    float3 r = h.SampleLevel(s, float2(tc12.x, tc0.y), 0).rgb * (w12.x * w0.y)
             + h.SampleLevel(s, float2(tc0.x, tc12.y), 0).rgb * (w0.x * w12.y)
             + h.SampleLevel(s, float2(tc12.x, tc12.y), 0).rgb * (w12.x * w12.y)
             + h.SampleLevel(s, float2(tc3.x, tc12.y), 0).rgb * (w3.x * w12.y)
             + h.SampleLevel(s, float2(tc12.x, tc3.y), 0).rgb * (w12.x * w3.y);
    // The five-tap approximation omits four corners. Preserve unit gain during fractional motion.
    float omitted = (w0.x + w3.x) * (w0.y + w3.y);
    return max(r / (1.0 - omitted), 0.0);
}

// At native resolution, four bilinear samples at +/-2/3 reproduce the 3x3 mean and first moments
// exactly at aligned texel centers. Between centers these are estimates, not additional scene samples.
void historyResidual(float2 uv, float3 mean, float3 dx, float3 dy, float scale, out float3 dm, out float3 gx, out float3 gy)
{
    float2 d = (2.0 / 3.0) / float2(renderSize());
    Texture2D<float4> history = p.history;
    SamplerState s = p.linearClamp;
    float3 tl = history.SampleLevel(s, uv - d, 0).rgb;
    float3 tr = history.SampleLevel(s, uv + float2(d.x, -d.y), 0).rgb;
    float3 bl = history.SampleLevel(s, uv + float2(-d.x, d.y), 0).rgb;
    float3 br = history.SampleLevel(s, uv + d, 0).rgb;
    float factor = 0.25 * scale;
    dm = mean - toYCoCg(tl + tr + bl + br) * factor;
    gx = dx / 9.0 - toYCoCg(tr + br - tl - bl) * factor;
    gy = dy / 9.0 - toYCoCg(bl + br - tl - tr) * factor;
}

float patchError(float2 uv, float3 mean, float3 dx, float3 dy, float scale)
{
    float3 dm, gx, gy;
    historyResidual(uv, mean, dx, dy, scale, dm, gx, gy);
    return dot(dm,dm) + dot(gx,gx) + dot(gy,gy);
}

// A transparent layer or reflection can move independently of the depth and motion guide.
// Check both the point residual and the spatial disagreement. A bright sample alone can be noise.
float layerRejection(float2 uv, float3 delta, float3 mean, float3 variance, float3 dx, float3 dy, float speed, float scale, bool continuous)
{
    float3 dm, gx, gy;
    historyResidual(uv, mean, dx, dy, scale, dm, gx, gy);
    // Transport within the footprint changes the first moment along the color residual,
    // but approximately conserves the mean. Moving one sample by one pixel gives 1/9,
    // a line gives 1/3. An isolated intensity change at the center gives zero.
    float change = max(dot(delta, delta), 1e-14);
    float2 displacement = float2(dot(gx, delta), dot(gy, delta)) / change;
    float transfer = smoothstep(0.0025, 0.01, dot(displacement, displacement))
                   * (1.0 - smoothstep(0.0025, 0.0225, dot(dm, dm) / change));
    // Keep accumulating small fluctuations and avoid interpreting a depth edge as layer motion.
    float contrast = change / max(max(dot(mean, mean), dot(variance, float3(1))), 1e-14);
    transfer *= continuous ? smoothstep(0.0025, 0.01, contrast) : 0.0;
    // A point sample can see a low-opacity layer that barely changes the patch mean.
    // Bound the normalized response to noise in both paths, more strongly for integrated color.
    float power = max(dot(variance, float3(1)), max(dot(mean, mean) / ((p.guides & 8u) == 0 ? 512.0 : 16.0), 1e-14));
    float drift = (dot(gx, gx) + dot(gy, gy)) / power;
    float disagreement = sqrt((dot(dm, dm) / power + drift) * (dot(delta, delta) / power));
    if ((p.guides & 8u) == 0)
    {
        // Dividing by the center delta alone can turn a small jitter residual into
        // apparent transport. Require both local contrast and a first-moment shift
        // along the residual. Mean disagreement also catches a layer entering the patch.
        float energy = max(dot(variance, float3(1)), 1e-14);
        float relative = change / energy;
        float transport = dot(displacement, displacement) * relative;
        float evidence = smoothstep(0.04, 0.11, transport) * smoothstep(1.0, 3.0, relative);
        // A flat patch can be a missed subpixel run. Let clipping bound its history.
        float entry = smoothstep(0.65, 1.6, disagreement) * smoothstep(0.0025, 0.04, energy / change);
        return continuous ? max(transfer * evidence, entry) : 0.0;
    }
    // A thin moving layer can be absent from the representative depth. Give a stationary
    // guide less authority when the local first moments shift despite that guide.
    float stationary = 1.0 - smoothstep(0.0, 0.125, speed);
    disagreement *= 1.0 + 2.0 * stationary * smoothstep(0.02, 0.12, drift);
    return max(transfer, smoothstep(0.6, 1.2, disagreement));
}

// Keep only one-pixel depth runs. Radius 2 already belongs to the local neighbourhood,
// radius 9 closes the last candidate. A solid silhouette or a screen edge has no closing gap.
float3 thinContrast(int2 base, int2 step, float foreground, float3 mean, float3 direction)
{
    uint mask = 0;
    for (int j = 0; j < 7; ++j)
    {
        int2 r = clamp(base + (j+3)*step, int2(0,0), int2(renderSize())-1);
        if (p.depth.Load(int3(r,0)) > foreground) mask |= 1u << j;
    }
    uint isolated = mask & ~((mask << 1) | (mask >> 1)) & 63u;
    if (isolated == 0) return 0;
    int2 r = base + (int(firstbitlow(isolated))+3)*step;
    return (toYCoCg(p.current.Load(int3(r,0)).rgb) - mean) * direction;
}

// Require two complete adjacent rows or columns of similar depth in a 3x3 grid.
// The wide foreground test avoids treating sparse foliage as a moving solid.
bool supportedPatch(Texture2D<float> depth, int2 center, float z, int radius)
{
    uint mask = 0;
    [unroll] for (int y = -1; y <= 1; y++)
    [unroll] for (int x = -1; x <= 1; x++)
    {
        int2 r = clamp(center + radius * int2(x, y), int2(0, 0), int2(renderSize()) - 1);
        if (abs(depth.Load(int3(r, 0)) - z) <= 0.025 * z) mask |= 1u << (3 * y + x + 4);
    }
    uint pairs = mask & (mask >> 3);
    uint columns = mask & (mask >> 1);
    return (pairs & 7u) == 7u || (pairs & 56u) == 56u ||
           (columns & 73u) == 73u || (columns & 146u) == 146u;
}

// A static silhouette can cross a texel center solely because the two
// projection samples straddle it. Verify both sides along that displacement:
// the old blocker must still be present and the background already visible.
bool sharedDepthEdge(int2 at, int2 oldAt, float nearZ, float farZ, float2 motion)
{
    float2 phase = p.jitter - p.historyJitter;
    float2 shift = float2(oldAt - at) + phase - motion * float2(renderSize());
    int2 offset = int2(sign(shift) * step(1e-4, shift * phase));
    if (all(offset == 0)) return false;
    int2 hi = int2(renderSize()) - 1;
    int2 blocker = clamp(at + offset, int2(0), hi);
    float current = p.depth.Load(int3(blocker, 0));
    float previous = p.historyDepth.Load(int3(clamp(oldAt - offset, int2(0), hi), 0));
    float2 relative = (p.motion.Load(int3(blocker, 0)) - motion) * float2(renderSize());
    return all(abs(relative) <= 1.0 / 64.0) && abs(current - nearZ) <= 0.025 * nearZ && abs(previous - farZ) <= 0.025 * farZ;
}

// Fit a line through the two steps bracketing a depth edge. Infer a subpixel
// crossing only when the boundary continues at each observed step. A corner
// that terminates there does not constrain the slope of an adjacent edge.
float3 silhouette(int2 at, float z, float3 original)
{
    int2 hi = int2(renderSize()) - 1;
    float3 center = p.current.Load(int3(at, 0)).rgb;
    float3 result = original;
    float longest = 0.0;
    const int radius = 6;
    for (int i = 0; i < 4; i++)
    {
        int2 n = (i < 2 ? int2(1, 0) : int2(0, 1)) * ((i & 1) == 0 ? 1 : -1);
        int2 t = n.yx;
        int2 b = at + n;
        if (any(b < 0) || any(b > hi)) continue;
        float w = p.depth.Load(int3(b, 0));
        if (abs(z - w) <= 0.125 * max(z, w)) continue;
        float threshold = (z + w) * 0.5;
        float2 ends = 0;
        bool valid = true;
        for (int side = 0; side < 2; side++)
        {
            for (int j = 1; j <= radius; j++)
            {
                int2 c = at + t * (side == 0 ? -j : j);
                if (any(c < 0) || any(c > hi)) break;
                float a0 = p.depth.Load(int3(c, 0));
                float a1 = p.depth.Load(int3(c + n, 0));
                bool inward = (a0 > threshold) != (z > threshold);
                bool outward = (a1 > threshold) != (w > threshold);
                if (!inward && !outward) continue;
                int2 next = c + (inward ? -n : 2*n);
                if (inward && outward || any(next < 0) || any(next > hi)) { valid = false; break; }
                float other = p.depth.Load(int3(next, 0));
                if ((other > threshold) != ((inward ? z : w) > threshold)) valid = false;
                ends[side] = (inward ? -1.0 : 1.0) * (j - 0.5);
                break;
            }
        }
        if (!valid || all(ends == 0) || ends.x * ends.y > 0) continue;
        // An unobserved endpoint lies beyond the search radius. Prefer the
        // longer run at stair corners so the fit follows the dominant axis.
        if (ends.x == 0) ends.x = -sign(ends.y) * (radius + 1);
        if (ends.y == 0) ends.y = -sign(ends.x) * (radius + 1);
        float span = abs(ends.x) + abs(ends.y);
        if (span <= longest) continue;
        longest = span;
        float slope = sign(ends.y) / span;
        float off = 0.5 * sign(ends.x) + slope * (abs(ends.x) + dot(float2(t), p.jitter));
        float share = saturate(dot(float2(n), p.jitter) - off);
        result = lerp(center, p.current.Load(int3(b, 0)).rgb, share);
    }
    return result;
}

[shader("compute")]
[numthreads(8, 8, 1)]
void main(uint3 id : SV_DispatchThreadID)
{
    if (id.x >= displaySize().x || id.y >= displaySize().y)
        return;
    Texture2D<float4> cur = p.current;
    float2 uv = (float2(id.xy) + 0.5) / float2(displaySize());
    float2 q = uv * float2(renderSize()) + p.jitter;
    int2 base = clamp(int2(floor(q)), int2(0, 0), int2(renderSize()) - 1);
    float3 current;
    if (all(displaySize() == renderSize()))
        current = all(p.jitter == 0.0) ? cur.Load(int3(id.xy, 0)).rgb : reconstructNative(cur, int2(id.xy), uv);
    else
    {
        // Widen to bilinear at 2x to avoid magnifying steps. Integrated frames
        // are already centered and need only a change of resolution.
        float2 origin = floor(q - 0.5) + 0.5;
        float2 f = q - origin;
        float2 native = saturate(2.0 * float2(renderSize()) / float2(displaySize()) - 1.0);
        float2 sampleUV = (origin + lerp(f, smoothstep(0.25, 0.75, f), native)) / float2(renderSize());
        current = cur.SampleLevel(p.linearClamp, (p.guides & 8u) != 0 ? uv : sampleUV, 0).rgb;
    }
    float trust = 0.0;
    if ((p.guides & 4u) != 0)
    {
        // Match the support of the integrated rays, not the jittered receiver sample.
        // Use only the contrast of incident light. Adding that signal back into color
        // would reveal reflections through opaque forward layers and bypass fog.
        int2 center = min(int2(uv * float2(renderSize())), int2(renderSize())-1);
        float4 layer = p.mirrorLayer.Load(int3(center,0));
        if (layer.a > 1.0)
        {
            float contrast = 0.0;
            float support = layer.a;
            for (int side=0; side<4; side++)
            {
                int2 offset = side < 2 ? int2(1,0) : int2(0,1);
                int2 at = clamp(center + ((side&1)==0 ? offset : -offset),int2(0,0),int2(renderSize())-1);
                float4 other = p.mirrorLayer.Load(int3(at,0));
                float3 diff = layer.rgb-other.rgb;
                contrast = max(contrast,dot(diff,diff)/max(dot(layer.rgb,layer.rgb)+dot(other.rgb,other.rgb),1e-12));
                support = min(support,other.a);
            }
            float resolved = support > 1.0 ? smoothstep(0.001,0.04,contrast) : 0;
            current = lerp(current,cur.SampleLevel(p.linearClamp,uv,0).rgb,resolved);
            trust = resolved * (1.0 - rcp(min(layer.a,64.0)));
        }
    }
    if ((p.guides & 32u) == 0 || p.blend == 1.0)
    {
        p.output[id.xy] = float4(clamp(current, 0.0, 65504.0), 1.0);
        return;
    }
    // Reproject radiance in the same exposure space as the current measurement. The
    // histogram has already advanced x for this frame and retained the previous x in w.
    float scale = p.historyScale == 0.0 ? 1.0 : p.historyScale; // omitted on constant exposure
    if ((p.guides & 16u) != 0)
    {
        float4 state = p.exposureState[0];
        scale *= state.w > 0.0 ? state.x / state.w : 0.0;
    }
    if (!(scale > 0.0) || !isfinite(scale))
    {
        p.output[id.xy] = float4(clamp(current, 0.0, 65504.0), 1.0);
        return;
    }
    // Reversed Z. Preserve the center on ties. Thin foreground edges can fall between motion samples.
    int2 motionPixel = base;
    float centerDepth = p.depth.Load(int3(base, 0));
    float closest = centerDepth, farthest = centerDepth;
    // Neighbourhood statistics for clipping reprojected history.
    float3 dx = 0, dy = 0;
    float3 m1 = float3(0, 0, 0), m2 = float3(0, 0, 0);
    for (int y = -1; y <= 1; y++)
    {
        for (int x = -1; x <= 1; x++)
        {
            int2 r = clamp(base + int2(x, y), int2(0, 0), int2(renderSize()) - 1);
            float depth = p.depth.Load(int3(r, 0));
            if (depth > closest) { closest = depth; motionPixel = r; }
            float3 c = cur.Load(int3(r, 0)).rgb;
            float3 s = toYCoCg(c);
            dx += x * s;
            dy += y * s;
            farthest = min(farthest, depth);
            m1 += s;
            m2 += s * s;
        }
    }
    if (all(displaySize() == renderSize()) && (p.guides & 9u) == 1u && closest - farthest > 0.125 * closest && any(p.jitter != 0.0))
        current = silhouette(base, centerDepth, current);
    float3 centerY = toYCoCg(current);
    float3 mean = m1 / 9.0;
    float3 variance = max(m2 / 9.0 - mean * mean, 0.0);
    float3 localVariance = variance;
    float localClosest = closest;
    if ((p.guides & 8u) == 0)
    {
        // A jittered 3x3 neighbourhood can miss a whole subpixel line. Widen the clipping range
        // with four axial samples, but never feed those samples into the current color or its mean.
        const int2 axial[4] = { int2(2, 0), int2(-2, 0), int2(0, 2), int2(0, -2) };
        for (int i = 0; i < 4; ++i)
        {
            int2 r = clamp(base + axial[i], int2(0, 0), int2(renderSize()) - 1);
            float depth = p.depth.Load(int3(r, 0));
            if (depth > closest) { closest = depth; motionPixel = r; }
            float3 s = toYCoCg(cur.Load(int3(r, 0)).rgb);
            m1 += s;
            m2 += s * s;
        }
        float3 outer = m1 / 13.0;
        variance = max(variance, m2 / 13.0 - outer * outer);
    }
    float3 extent = 1.5 * sqrt(variance);

    bool stableDepth = true;
    float2 mv = p.motion.Load(int3(motionPixel, 0));
    if ((p.guides & 1u) != 0)
    {
        // A neighbour's dilated velocity can drag the hidden background with the foreground.
        // Test the center's unjittered reprojection against the actual previous depth sample.
        float2 own = p.motion.Load(int3(base, 0));
        float2 prev = uv + own;
        float limit = centerDepth * 1.125;
        bool distinct = closest > limit && any(abs((mv - own) * float2(renderSize())) > 0.125);
        if (all(prev > 0.0) && all(prev < 1.0))
        {
            int2 hi = int2(renderSize()) - 1;
            int2 r = clamp(int2(floor(prev * float2(renderSize()) + p.historyJitter)), int2(0, 0), hi);
            float old = p.historyDepth.Load(int3(r, 0));
            stableDepth = abs(old - centerDepth) <= 0.025 * centerDepth;
            if ((old > limit || distinct) && supportedPatch(p.depth, base, centerDepth, 1))
            {
                // Adjacent support catches a two-texel solid even over sky or with the same
                // motion as its background. A single isolated depth run cannot prove coverage.
                if (old > limit && supportedPatch(p.historyDepth, r, old, 1) &&
                    (distinct || !sharedDepthEdge(base, r, old, centerDepth, own)))
                {
                    // Discard history, but keep the current jitter reconstruction while
                    // the edge sweeps only part of a texel. Once a whole texel is revealed,
                    // use its own sample so the adjacent foreground cannot bleed back in.
                    float2 travel = abs((mv - own) * float2(renderSize()));
                    bool whole = any(travel >= 1.0) && all(displaySize() == renderSize());
                    float3 fresh = whole ? cur.Load(int3(base, 0)).rgb : current;
                    p.output[id.xy] = float4(clamp(fresh, 0.0, 65504.0), 1.0);
                    return;
                }
                if (distinct && supportedPatch(p.depth, motionPixel, closest, 3)) mv = own;
            }
        }
    }
    bool continuous = localClosest - farthest <= 0.025 * localClosest;
    float divergence = 0.0;
    float conflict = 0.0;
    if (continuous && (p.guides & 2u) != 0)
    {
        float2 reflected = p.mirrorMotion.Load(int3(base,0));
        float2 delta = reflected * float2(displaySize());
        // History clipping can admit an edge two texels away even when the inner
        // 3x3 is constant. Use the same support to decide whether motion matters.
        bool hasDetail = any(variance > 0.0);
        if (hasDetail)
        {
            for (int side=0; side<4; side++)
            {
                int2 offset = side < 2 ? int2(1,0) : int2(0,1);
                int2 r = clamp(base + ((side&1)==0 ? offset : -offset),int2(0,0),int2(renderSize())-1);
                float2 dv = (p.mirrorMotion.Load(int3(r,0))-reflected)*float2(renderSize());
                divergence = max(divergence,dot(dv,dv));
            }
        }
        // A reflected object can move even if its radiance is constant. When the
        // reflected hits move coherently, test which layer carries local detail.
        // Keep silhouette crossings on the measured hit motion.
        if (dot(delta,delta) > 0.01 && hasDetail && divergence < 0.0025)
        {
            float2 receiver = (float2(base) + 0.5 - p.jitter) / float2(renderSize()) + mv;
            float2 image = receiver + reflected;
            if (all(receiver > 0.0) && all(receiver < 1.0) && all(image > 0.0) && all(image < 1.0))
            {
                float surfaceError = patchError(receiver, mean, dx, dy, scale);
                float imageError = patchError(image, mean, dx, dy, scale);
                if (surfaceError < imageError) reflected = 0;
                // The smaller residual bounds disagreement that neither single motion
                // explains. Normalize by spatial contrast to keep exposure out of the decision.
                conflict = saturate(min(surfaceError,imageError) / max(dot(localVariance, float3(1)), 1e-14));
            }
        }
        mv += reflected;
    }
    float2 huv = uv + mv;
    float3 result = current;
    if (all(huv > 0.0) && all(huv < 1.0))
    {
        // Do not perturb an exact texel correspondence with a round trip through normalized UVs.
        float2 motionPx = mv * float2(displaySize());
        float3 prior;
        if (all(motionPx == round(motionPx)))
            prior = p.history.Load(int3(int2(id.xy) + int2(motionPx), 0)).rgb;
        else
            prior = sampleHistory(huv);
        // A clipped highlight has no recoverable magnitude when exposure falls.
        if (scale < 1.0 && any(prior >= 65504.0))
        {
            p.output[id.xy] = float4(clamp(current, 0.0, 65504.0), 1.0);
            return;
        }
        prior = min(prior * scale, 65504.0);
        if (all(prior == current))
        {
            p.output[id.xy] = float4(clamp(current, 0.0, 65504.0), 1.0);
            return;
        }
        float3 h = toYCoCg(prior);
        // A jittered frame may miss an entire run of subpixel features. Opposing isolated
        // foreground samples can bound history, never supply the current color or motion.
        if ((p.guides & 8u) == 0 && any(abs(h - mean) > extent))
        {
            // Extrapolate the local reversed-depth slope from radius 2 to radius 8.
            float foreground = centerDepth + 4.0 * (closest - centerDepth);
            float3 direction = sign(h - mean);
            for (int i = 0; i < 2; ++i)
            {
                int2 axis = i == 0 ? int2(1,0) : int2(0,1);
                float3 a = thinContrast(base, axis, foreground, mean, direction);
                float3 b = thinContrast(base, -axis, foreground, mean, direction);
                extent = max(extent, 0.5 * min(a,b));
            }
        }
        // Intersect the segment from the measured color to history with the variance box,
        // extended only as far as the measurement. A sparse extremum can be outside all 1.5-sigma bounds.
        float3 dir = h - centerY;
        float3 room = max(0.0, extent - sign(dir) * (centerY - mean));
        float3 inv = select(abs(dir) > room, room / max(abs(dir), 1e-20), 1.0);
        float t = min(inv.x, min(inv.y, inv.z));
        float speed = length(motionPx);
        // A stationary subpixel primitive may be absent from the entire neighbourhood
        // at this jitter phase. Its previous coverage cannot be bounded by this sample.
        uint2 tile = (id.xy * 8u + 4u) / displaySize();
        uint bit = 8u * tile.y + tile.x;
        bool stable = (p.guides & 64u) != 0 && speed < 1.0 / 32.0 && (p.stableTiles[bit >> 5] & (1u << (bit & 31u))) != 0;
        if (stable) t = 1.0;
        float alpha = saturate(p.blend + speed * 0.05);
        alpha = lerp(alpha, max(alpha, 0.5), 1.0 - t);   // history was far outside: trust the current frame
        // Preserve jittered coverage across silhouettes. Only test point samples on a
        // continuous guide, using the original 3x3 color statistics before axial widening.
        float rejection = 0.0;
        // With unchanged packed inputs, the edge can move between point samples solely
        // from projection jitter. Measured motion and depth disocclusions still take priority.
        if (!stable && ((p.guides & 8u) != 0 || (continuous && t > 0.0)))
        {
            float2 center = (float2(base) + 0.5 - p.jitter) / float2(renderSize()) + mv;
            // Missing jittered geometry can move the apparent layer even on a flat 3x3 patch.
            bool sameSurface = continuous && stableDepth && closest - farthest <= 0.025 * closest;
            rejection = layerRejection(center, dir, mean, localVariance, dx, dy, speed, scale, sameSurface);
        }
        if ((p.guides & 8u) != 0)
        {
            // At a depth break, subpixel reprojection mixes surfaces most near half a texel.
            // Only weaken history for this partial crossing. Larger changes use the residual above.
            float edge = smoothstep(0.05, 0.25, (closest - farthest) / max(closest, 1e-14));
            float crossing = smoothstep(0.25, 0.5, max(abs(motionPx.x), abs(motionPx.y))) * (1.0 - smoothstep(0.5, 1.0, speed));
            // Fractional reprojection repeatedly filters the history, even away from depth
            // breaks. Halve its contribution per 0.2 pixel of phase, retaining at least 40%
            // before the requested blend, motion and rejection tests. Integer shifts are exact.
            float2 phase = abs(motionPx - round(motionPx));
            float shift = max(phase.x, phase.y);
            float response = min(0.6, 1.0 - exp2(-5.0 * shift));
            alpha = lerp(max(alpha, response), 1.0, max(rejection, 0.5 * edge * crossing));
        }
        else alpha = lerp(alpha, 1.0, rejection);
        // A single fraction in linear RGB avoids losing dim HDR channels to YCoCg cancellation.
        float weight = (1.0 - alpha) * t;
        if (divergence > 0.0 || conflict > 0.0)
        {
            // A reflected silhouette can move across a continuous receiver. Limit stale
            // history near velocity breaks while retaining jitter coverage for narrow lines.
            weight *= 1.0 - 0.6 * smoothstep(0.02,0.3,conflict);
            weight = lerp(weight,min(weight,0.78),smoothstep(0.0025,0.0625,divergence));
        }
        weight *= 1.0 - trust;
        result = current * (1.0 - weight) + prior * weight;
    }
    p.output[id.xy] = float4(clamp(result, 0.0, 65504.0), 1.0);
}
