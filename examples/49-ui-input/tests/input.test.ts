// Text fields: the focus decides whether the window should deliver typed text, and typed text (as the "text" events of a replay) lands in the field.
import { native } from "nova-native";
import { describe, expect, it } from "nova/test";
import { UI } from "nova";

const RML = `<rml><head><style>
body { font-family: "Segoe UI"; font-size: 16dp; }
input { display: block; width: 200dp; height: 30dp; }
</style></head><body>
<input type="text" id="name" style="position: absolute; left: 10dp; top: 10dp;"/>
<input type="checkbox" id="box" style="position: absolute; left: 10dp; top: 60dp;"/>
<div id="plain" style="position: absolute; left: 10dp; top: 120dp; width: 100dp; height: 40dp;">x</div>
</body></rml>`;

function click(ui: UI, doc: ReturnType<UI["load"]>, id: string): void {
    const b = doc.element(id).box;
    native.uiMouseMove(Math.round(b.x + b.width / 2), Math.round(b.y + b.height / 2));
    native.uiMouseButton(0, true);
    native.uiMouseButton(0, false);
    ui.update(0.016);
}

describe("ui text input", () => {
    it("a focused text field wants text; other elements do not; typed text and Backspace edit the value", () => {
        const ui = new UI({ width: 1280, height: 720 } as never, { width: 1280, height: 720, scale: 1, forwardInput: false });
        ui.loadDefaultFonts();
        const doc = ui.load(RML);
        const changes: string[] = [];
        doc.on("change", "name", (e) => changes.push(e.value));
        ui.update(0.016);
        expect(ui.wantsTextInput).toBe(false);
        click(ui, doc, "name");
        expect(ui.wantsTextInput).toBe(true);
        native.uiText("Ada ");
        native.uiText("你好");
        native.uiKey("Backspace", true);
        native.uiKey("Backspace", false);
        ui.update(0.016);
        expect(doc.element("name").value).toBe("Ada 你");
        expect(changes[changes.length - 1]).toBe("Ada 你");
        click(ui, doc, "box");
        expect(ui.wantsTextInput).toBe(false);   // a check box takes no text
        click(ui, doc, "name");
        click(ui, doc, "plain");
        expect(ui.wantsTextInput).toBe(false);   // clicking the empty background or a label gives the focus up
        ui.dispose();
    });
});
