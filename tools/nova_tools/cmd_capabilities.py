"""Discover public source entry points without suggesting a scene or a quality level."""
from .common import EXIT_USAGE, summary
from .version import source_version


TOPICS = {
    "render": ("render/renderer", "Renderer.graphicsSnapshot", "Renderer.sceneSnapshot", "Renderer.inspectPixel", "Renderer.inspectMaterials", "Renderer.debugView"),
    "images": ("scene/geometries", "PlaneGeometry.image", "Renderer.imageAxes", "TextureLoader"),
    "input": ("input", "input.actions.bind", "input.actions.sources", "input.actions.pressed", "input.actions.bindAxis"),
    "lighting": ("scene/material", "LeafMaterial", "MeshPhysicalMaterial", "SlangMaterial", "OpenPBRMaterial"),
    "water": ("fx/ocean", "Ocean", "Ocean.disturb", "Ocean.wetnessAt"),
    "vegetation": ("fx/vegetation", "Vegetation.prewarm", "Vegetation.update", "WindField"),
    "animation": ("anim", "Animator.onMarker", "Animator.boneMatrix", "Animator.setIk", "Animator.socketPosition", "SkinnedMesh"),
    "motion": ("character/index", "FullBodyIK", "FullBodyIK.contact", "FullBodyIK.contactError", "MotionMatcher", "Cloth", "AnimationStateMachine"),
    "mesh": ("scene/geometry-audit", "auditGeometry", "GeometryAudit"),
    "geometry": ("procgen/editable", "EditableMesh.extrude", "EditableMesh.face", "EditableMesh.extrudeFace", "EditableMesh.insetFace",
                 "EditableMesh.bevelFace", "EditableMesh.toGeometry", "EditableMesh.toStaticMesh"),
    "collision": ("physics", "Physics.sweepSphere", "Physics.sweepPath", "Physics.limitCamera", "Physics.onContact"),
    "display": ("app", "windowState", "requestFullscreen", "display"),
    "quality": ("quality", "applyQuality", "qualityPresets"),
    "ui": ("ui", "UI.resize", "UI.setScale", "UI.load"),
    "audio": ("audio", "AudioSystem.current", "AudioSystem.render", "AudioSystem.renderedFrames", "stereoLevels"),
    "debug": ("debugview", "DebugView"),
}


def main(args):
    if args.rest and (len(args.rest) != 1 or args.rest[0] not in TOPICS):
        return summary("capabilities", "usage-error", EXIT_USAGE, topics=list(TOPICS))
    entries = {topic: {"source": "lib/nova/" + file + ".ts", "api": api}
               for topic, (file, *api) in TOPICS.items() if not args.rest or topic in args.rest}
    return summary("capabilities", "ok", 0, version=source_version(), device_probed=False, topics=entries,
                   modes=["raster", "hybrid", "pt", "reference"], requires_dxr=["hybrid", "pt", "reference"],
                   commands=["doctor", "inspect graphics", "inspect scene", "ctl graph.get", "ctl perf.get", "record audio=1", "job", "package --verify"])
