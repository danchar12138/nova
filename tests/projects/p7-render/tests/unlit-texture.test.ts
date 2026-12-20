import { BufferAttribute, Color, DataTexture, DirectionalLight, Mesh, MeshBasicMaterial, PerspectiveCamera, PlaneGeometry, Renderer, Scene } from "nova";
import { writeFile } from "nova/fs";
import { expect, it } from "nova/test";

function half(bits: number): number {
    const e = (bits >>> 10) & 31;
    return (bits & 32768 ? -1 : 1) * (e === 31 ? NaN : ((bits & 1023) + (e ? 1024 : 0)) * 2 ** (Math.max(1,e)-25));
}
it("unlit texture > matches numerical map color, tint, UV transform, vertex color and cutout in every standard path", async () => {
    const rows: object[] = [], failures: string[] = [];
    for (const mode of ["raster","hybrid","pt","reference"] as const) for (const forward of mode === "raster" ? [false,true] : [false]) {
        for (const kind of ["uv0","uv1","tint","transformed","vertex","removed","cutout"]) {
            const renderer = new Renderer({width:4,height:4,present:false,upscaler:"off"});
            renderer.mode=mode; renderer.autoExposure=false; renderer.antialiasing="none"; renderer.caustics.enabled=false;
            renderer.reference.spp=renderer.reference.samplesPerFrame=1; renderer.reference.maxBounces=0; renderer.reference.maxRadiance=0;
            const scene=new Scene(); scene.background=new Color(0,0,0);
            const camera=new PerspectiveCamera(2,1,0.01,10);camera.position.z=2;
            const geometry=new PlaneGeometry(2,2), count=geometry.vertexCount;
            const uv0=new Float32Array(count*2),uv1=new Float32Array(count*2),color=new Float32Array(count*3);
            for(let i=0;i<count;i++){uv0[i*2]=0.375;uv1[i*2]=0.875;color.set([.5,.25,.125],i*3);}
            geometry.setAttribute("uv",new BufferAttribute(uv0,2));geometry.setAttribute("uv1",new BufferAttribute(uv1,2));geometry.setAttribute("color",new BufferAttribute(color,3));
            const map=new DataTexture(new Float32Array([1,0,1,1,.1,.2,.3,1,1,1,0,1,.8,.7,.6,kind==="cutout"?0:1]),4,1,"rgba32f");
            map.generateMipmaps=false;map.minFilter=map.magFilter="nearest";map.channel=kind==="uv0"?0:1;
            if(kind==="transformed")map.offset[0]=-.5;
            const tint=kind==="tint"?new Color(.25,.5,.75):new Color(1,1,1);
            const material=new MeshBasicMaterial({color:tint,map,vertexColors:kind==="vertex",alphaTest:kind==="cutout"?.5:0,transparent:forward});
            const sun=new DirectionalLight(0xffffff,100);sun.position.z=2;scene.add(new Mesh(geometry,material),sun);
            if(kind==="removed"){renderer.render(scene,camera);material.map=null;material.needsUpdate=true;}
            let expected=kind==="uv0"||kind==="transformed"?[.1,.2,.3]:kind==="removed"?[1,1,1]:kind==="cutout"?[0,0,0]:[.8,.7,.6];
            if(kind==="tint")expected=expected.map((v,i)=>v*[.25,.5,.75][i]!);
            if(kind==="vertex")expected=expected.map((v,i)=>v*[.5,.25,.125][i]!);
            try{
                renderer.render(scene,camera);let pixels:number[]=[];
                if(mode==="reference")pixels=Array.from((await renderer.reference.readRadiance()).pixels);
                else{const image=await renderer.sceneColor.read(),data=new DataView(image.data);for(let y=0;y<image.height;y++)for(let x=0;x<image.width;x++)for(let c=0;c<3;c++)pixels.push(half(data.getUint16(y*image.rowPitch+x*8+c*2,true)));}
                const worst=Math.max(...pixels.map((v,i)=>Math.abs(v-expected[i%3]!)));
                if(!Number.isFinite(worst)||worst>.0005)failures.push(`${mode}:${forward}:${kind}`);
                rows.push({mode,forward,kind,worst,expected,sample:pixels.slice(0,3)});
                writeFile(".nova/unlit-texture.json",JSON.stringify({rows,failures}));
            }finally{renderer.dispose();}
        }
    }
    expect(failures).toEqual([]);
});