// UI checks that need no window: the layout of a mixed Chinese/English/digit document, events, and text that is re-rasterized
// (not scaled) at 4x.
import { native } from "nova-native";
import { describe, expect, it } from "nova/test";
import { UI } from "nova";

const RML = `<rml><head><style>
body { font-family: "Segoe UI"; font-size: 16dp; }
#a { position: absolute; left: 10dp; top: 10dp; width: 200dp; padding: 4dp; background-color: #223; }
button { display: block; width: 120dp; height: 30dp; }
</style></head><body>
<div id="a">混合 text 文本 123</div>
<button id="b" style="position: absolute; left: 10dp; top: 100dp;">点击 Click</button>
</body></rml>`;

function makeUi(scale: number, width = 1280, height = 720): UI {
    const ui = new UI({ width, height } as never, { width, height, scale, forwardInput: false });
    ui.loadDefaultFonts();
    return ui;
}

describe("ui", () => {
    it("lays out documents in density-independent pixels", () => {
        const ui = makeUi(1);
        const doc = ui.load(RML);
        ui.update(0.016);
        const a = doc.element("a").box;
        expect(a.found).toBe(true);
        expect(Math.abs(a.x - 10)).toBeLessThan(0.5);
        expect(Math.abs(a.width - 208)).toBeLessThan(1);   // 200 + 2 x 4 padding
        expect(a.height).toBeGreaterThan(16);
        expect(doc.element("nope").box.found).toBe(false);
        ui.dispose();
    });

    it("a click on a button raises an event for its handler", () => {
        const ui = makeUi(1);
        const doc = ui.load(RML);
        let clicks = 0;
        doc.on("click", "b", () => { clicks++; });
        ui.update(0.016);
        const b = doc.element("b").box;
        native.uiMouseMove(Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2));
        native.uiMouseButton(0, true);
        native.uiMouseButton(0, false);
        ui.update(0.016);
        expect(clicks).toBe(1);
        expect(ui.hovering).toBe(true);
        ui.dispose();
    });

    it("text is re-rasterized at 4x, not scaled", () => {
        const one = makeUi(1);
        one.load(RML); one.update(0.016); one["draw"]();
        const px1 = one.texturePixels;
        one.dispose();
        const four = makeUi(4);
        const doc = four.load(RML);
        four.update(0.016);
        four["draw"]();
        const px4 = four.texturePixels;
        // 16 times the glyph area (4x in each direction) would be exact; the atlas packing rounds up, so ask for at least 8x
        expect(px4).toBeGreaterThan(px1 * 8);
        // Layout in dp stays the same at any scale.
        expect(Math.abs(doc.element("a").box.width - 208)).toBeLessThan(1);
        four.dispose();
    });

    it("elements can be changed from the script", () => {
        const ui = makeUi(1);
        const doc = ui.load(RML);
        doc.element("a").text = "HP 85 生命 <3";
        expect(doc.element("a").text).toBe("HP 85 生命 <3");
        doc.element("a").style("width", "300dp");
        ui.update(0.016);
        expect(Math.abs(doc.element("a").box.width - 308)).toBeLessThan(1);
        ui.dispose();
    });
});
