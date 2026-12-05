// A deliberately expensive transparent material: `loops` iterations of trigonometry per pixel, so the cost of a frame follows the number of
// pixels it renders and can be changed at run time (example 18).
import nova.forward;
struct MaterialParams { float4 tint; float loops; };
struct Params { ForwardParams engine; MaterialParams material; };
ConstantBuffer<Params> p : register(b0);
struct Heavy : IMaterial
{
    Surface evaluate(MaterialInput i)
    {
        Surface s = defaultSurface();
        float acc = i.position.x;
        for (int k = 0; k < int(p.material.loops); ++k) acc = sin(acc * 1.0001 + float(k)) + 0.5 * cos(acc);
        s.baseColor = p.material.tint.rgb * 0.2;
        s.normal = i.normal;
        s.emission = p.material.tint.rgb * (0.5 + 0.1 * acc);
        s.opacity = 0.5;
        return s;
    }
};
[shader("vertex")] VsOut vsMain(uint vertexId : SV_VertexID) { return forwardVertex(p.engine, vertexId); }
[shader("pixel")] float4 psMain(VsOut i, bool frontFace : SV_IsFrontFace) : SV_Target { Heavy m; return forwardPixel(p.engine, m, i, frontFace); }
