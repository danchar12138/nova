// Image loaders: TextureLoader (PNG, JPG, TGA, BMP) and HDRLoader (Radiance .hdr environment maps).
import { native } from "nova-native";
import { Texture } from "../scene/texture";

/**
 * Loads an 8-bit image file as a Texture (sRGB by default, like Three.js `colorSpace = SRGBColorSpace` for color maps).
 *
 * @example
 * const loader = new TextureLoader();
 * const albedo = loader.load("textures/brick.png");
 * loader.srgb = false;                                  // data textures are linear
 * const normal = loader.load("textures/brick_normal.png");
 */
export class TextureLoader {
    /** Interpret loaded images as sRGB color data (true) or linear data such as normal maps (false). */
    srgb = true;

    load(url: string, onLoad?: (t: Texture) => void): Texture {
        const image = native.imageDecode(url);
        if (!image.width || !image.height) throw new Error(`could not decode ${url}`);
        const t = new Texture(new Uint8Array(image.data!), image.width, image.height, image.hdr ? "rgba32f" : "rgba8");
        t.name = url;
        t.source = url;
        t.colorSpace = this.srgb ? "srgb" : "linear";
        t.needsUpdate = true;
        onLoad?.(t);
        return t;
    }
    async loadAsync(url: string): Promise<Texture> {
        return this.load(url);
    }
}

/**
 * Loads a Radiance `.hdr` image as an equirectangular environment map (RGBA32F, linear).
 *
 * @example
 * scene.environment = new HDRLoader().load("env/studio.hdr");
 */
export class HDRLoader {
    load(url: string, onLoad?: (t: Texture) => void): Texture {
        const image = native.imageDecode(url);
        if (!image.width || !image.height) throw new Error(`could not decode ${url}`);
        if (!image.hdr) throw new Error(`HDRLoader: '${url}' is not an HDR image`);
        const t = new Texture(new Float32Array(image.data!), image.width, image.height, "rgba32f");
        t.name = url;
        t.source = url;
        t.colorSpace = "linear";
        t.mapping = "equirectangular";
        t.generateMipmaps = false;
        t.needsUpdate = true;
        onLoad?.(t);
        return t;
    }
    async loadAsync(url: string): Promise<Texture> {
        return this.load(url);
    }
}

/**
 * Three.js name of {@link HDRLoader}.
 *
 * @example
 * scene.environment = new RGBELoader().load("env/studio.hdr");   // the same as HDRLoader
 */
export const RGBELoader = HDRLoader;
