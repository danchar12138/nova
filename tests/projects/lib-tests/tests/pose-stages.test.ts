import { AnimationClip, Animator, Skeleton, Skin, Vector3 } from "nova";
import { describe, expect, it } from "nova/test";

function chain() {
    const joint = (x:number) => [x,0,0, 0,0,0,1, 1,1,1];
    const rig = new Skeleton(["root","mid","tip"],[-1,0,1],[...joint(0),...joint(1),...joint(1)]);
    const clip = new AnimationClip(rig,"translate",1,[{node:0,path:"translation",times:[0,1],values:[0,0,0, 2,0,0]}]);
    const animator = new Animator(rig,[clip]);
    const skin = new Skin(rig,[2],Float32Array.of(1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1));
    animator.setIk("reach",{root:"root",mid:"mid",end:"tip",target:[2,1,0],pole:[1,1,0]});
    function tip(x:number,y:number) {
        const expected = new Vector3(x,y,0);
        expect(animator.bonePosition("tip").distanceTo(expected)).toBeLessThan(.0001);
        expect(new Vector3().fromArray(animator.skinMatrices(skin),12).distanceTo(expected)).toBeLessThan(.0001);
    }
    return {animator,rig,tip};
}

describe("pose stages", () => {
    it("replays clip and IK inputs independently without advancing time or retaining project edits", () => {
        const {animator,rig,tip} = chain();
        try {
            animator.play("translate").update(.5);
            tip(2,1);
            const pose = animator.poseInputs(), solved = animator.readLocal();
            expect(pose.layers[0].time).toBe(.5);
            expect(pose.ik[0].name).toBe("reach");
            animator.evaluatePose({layers:pose.layers});
            tip(3,0);
            animator.evaluatePose(pose);
            expect(animator.readLocal()).toEqual(solved);
            pose.layers[0].time = 0;
            pose.ik[0].target[0] = 1;
            pose.ik[0].pole![0] = 0;
            animator.evaluatePose({ik:pose.ik});
            tip(1,1);
            animator.evaluatePose(pose);
            tip(1,1);
            expect(animator.progress).toBe(.5);
            expect(animator.poseInputs().ik[0].pole).toEqual([1,1,0]);
            animator.update(0);
            tip(2,1);
            expect(animator.readLocal()).toEqual(solved);
        } finally { animator.dispose(); rig.dispose(); }
    });

    it("allows a project to observe and replace the solver before event delivery", () => {
        const {animator,rig,tip} = chain();
        try {
            const events:number[] = [];
            animator.onMarker("translate",.5,n=>{ events.push(n); tip(3,2); });
            animator.onFinished = () => { events.push(0); tip(4,2); };
            animator.poseEvaluator = ({layers}) => {
                animator.evaluatePose({layers});
                tip(2 + 2*layers[0].time,0);
                const local = animator.readLocal();
                local[1] = 2;
                animator.writeLocal(local);
            };
            animator.play("translate",{loop:false}).update(.5);
            animator.update(.5);
            expect(events).toEqual([1,0]);
            animator.poseEvaluator = null;
            animator.update(0);
            tip(2,1);
        } finally { animator.dispose(); rig.dispose(); }
    });

    it("rejects a broken chain and non-finite targets before changing local or cached poses", () => {
        const {animator,rig,tip} = chain();
        try {
            animator.play("translate").update(.5);
            tip(2,1);
            const pose = animator.poseInputs(), before = animator.readLocal();
            pose.layers[0].time = 0;
            pose.ik[0].mid = 2;
            expect(()=>animator.evaluatePose(pose)).toThrow("chain");
            pose.ik[0].mid = 1;
            pose.ik[0].target[1] = NaN;
            expect(()=>animator.evaluatePose(pose)).toThrow("finite");
            expect(animator.readLocal()).toEqual(before);
            tip(2,1);
        } finally { animator.dispose(); rig.dispose(); }
    });
});
