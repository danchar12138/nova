import { RenderGraph } from "nova";
import { expect, it } from "nova/test";

it("graph range replaces one pass without executing skipped callbacks or renumbering", () => {
    let sequence = "";
    const graph = new RenderGraph().custom("a", () => sequence += "a").custom("b", () => sequence += "b").custom("c", () => sequence += "c");
    graph.execute({until:1});
    sequence += "x";
    graph.execute({from:2});
    graph.execute({from:1, until:1});
    expect(sequence).toBe("axc");
    for (const range of [{from:2, until:1}, {from:-1}, {until:4}, {from:0.5}]) {
        let invalid = false;
        try { graph.execute(range); } catch { invalid = true; }
        expect(invalid).toBe(true);
    }
    graph.execute();
    expect(sequence).toBe("axcabc");
});
