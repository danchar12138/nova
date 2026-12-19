import { renderConfig } from "nova";
import { makeRig, setView } from "./rig";
const rig = makeRig();
setView(rig, renderConfig.view || "hero");
rig.renderer.setAnimationLoop(() => rig.renderer.render(rig.scene, rig.camera));
