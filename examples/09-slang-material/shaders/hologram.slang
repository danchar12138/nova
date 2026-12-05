// A SlangMaterial: an animated fresnel hologram. Written only against the public forward-pass module.
import nova.forward;

struct MaterialParams
{
    float4 tint;
    float scanSpeed;
    float scanDensity;
};
struct Params
{
    ForwardParams engine;
    MaterialParams material;
};
ConstantBuffer<Params> p : register(b0);

struct Hologram : IMaterial
{
    Surface evaluate(MaterialInput i)
    {
        Surface s = defaultSurface();
        float fresnel = pow(1.0 - saturate(dot(i.normal, i.viewDir)), 2.5);
        float scan = 0.5 + 0.5 * sin(i.position.y * p.material.scanDensity - i.time * p.material.scanSpeed);
        s.baseColor = p.material.tint.rgb * 0.15;
        s.roughness = 0.2;
        s.normal = i.normal;
        s.emission = p.material.tint.rgb * (0.4 + 2.5 * fresnel) * (0.5 + 0.5 * scan);
        s.opacity = saturate(0.25 + fresnel + 0.35 * scan);
        return s;
    }
};

[shader("vertex")]
VsOut vsMain(uint vertexId : SV_VertexID)
{
    return forwardVertex(p.engine, vertexId);
}

[shader("pixel")]
float4 psMain(VsOut i, bool frontFace : SV_IsFrontFace) : SV_Target
{
    Hologram m;
    return forwardPixel(p.engine, m, i, frontFace);
}
