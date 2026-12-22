import type { Locator } from '@playwright/test';
import sharp from 'sharp';
import { Quaternion, SphereGeometry, Vector3 } from 'three';

// A small animated glTF mannequin. Actual meshes matter here: the viewer
// samples their vertices over the clip to fit its perspective camera.
export function anatomyMotion(floor = false) {
  const sphere = new SphereGeometry(1, 16, 12).toNonIndexed();
  const data: number[] = [];
  const accessors: object[] = [];
  function attribute(values: ArrayLike<number>, size: number, bounds = {}) {
    const byteOffset = data.length * 4;
    data.push(...Array.from(values));
    return accessors.push({
      bufferView: 0, byteOffset, componentType: 5126, count: values.length / size,
      type: size === 1 ? 'SCALAR' : 'VEC' + size, ...bounds,
    }) - 1;
  }
  const POSITION = attribute(sphere.attributes.position.array, 3, { min: [-1, -1, -1], max: [1, 1, 1] });
  const NORMAL = attribute(sphere.attributes.normal.array, 3);
  const input = attribute([0, 2, 4], 1, { min: [0], max: [4] });
  const nodes: object[] = [];
  const samplers: object[] = [];
  const channels: object[] = [];
  type Point = [number, number, number];
  function pose(down: number) {
    const parts: { translation: number[]; rotation: number[]; scale: number[] }[] = [];
    function limb(start: Point, end: Point, radius: number, depth = radius) {
      const a = new Vector3(...start);
      const b = new Vector3(...end);
      const axis = b.clone().sub(a);
      const length = axis.length();
      parts.push({
        translation: a.lerp(b, 0.5).toArray(),
        rotation: new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), axis.normalize()).toArray(),
        scale: [radius, length / 2 + radius * 0.45, depth],
      });
    }
    // A push-up in profile or a squat facing the camera.
    const hip: Point = floor ? [-0.05, 0.4 - down * 0.2, 0] : [0, 0.93 - down * 0.39, -down * 0.25];
    const chest: Point = floor ? [0.48, 0.59 - down * 0.39, 0] : [0, 1.43 - down * 0.46, 0];
    limb(hip, chest, floor ? 0.13 : 0.19, 0.13);
    limb(chest, floor ? [0.61, chest[1], 0] : [0, chest[1] + 0.14, 0], 0.075);
    limb(floor ? [0.67, chest[1], 0] : [0, chest[1] + 0.15, 0],
      floor ? [0.8, chest[1], 0] : [0, chest[1] + 0.28, 0], 0.1);
    for (const side of [-1, 1]) {
      const z = side * 0.19;
      const ankle: Point = floor ? [-0.87, 0.12, z] : [z, 0.07, 0];
      const knee: Point = floor ? [-0.47, 0.26 - down * 0.1, z] : [z * 1.2, 0.52 - down * 0.08, down * 0.23];
      limb(ankle, knee, 0.064);
      limb(knee, floor ? [hip[0], hip[1], z / 2] : [z * 0.55, hip[1], hip[2]], 0.095);
      limb(floor ? ankle : [z, 0.05, -0.05], floor ? [-0.82, 0.03, z] : [z, 0.05, 0.16], 0.06);
      const elbow: Point = floor ? [0.42 - down * 0.24, 0.3, z] : [z * 1.45, chest[1] - 0.25, 0.15];
      limb(floor ? [chest[0], chest[1], z] : [z, chest[1], 0], elbow, 0.066);
      limb(elbow, floor ? [0.46, 0.03, z] : [0.05 * side, chest[1], 0.28], 0.052);
    }
    return parts;
  }
  const bottom = pose(1);
  pose(0).forEach((part, node) => {
    nodes.push({ mesh: 0, ...part });
    for (const path of ['translation', 'rotation', 'scale'] as const) {
      const output = attribute([...part[path], ...bottom[node][path], ...part[path]], part[path].length);
      channels.push({ sampler: samplers.length, target: { node, path } });
      samplers.push({ input, output });
    }
  });
  const bytes = Buffer.from(new Float32Array(data).buffer);
  return {
    asset: { version: '2.0' }, scenes: [{ nodes: nodes.map((_, i) => i) }], nodes,
    meshes: [{ primitives: [{ attributes: { POSITION, NORMAL } }] }],
    buffers: [{ uri: 'data:application/octet-stream;base64,' + bytes.toString('base64'), byteLength: bytes.length }],
    bufferViews: [{ buffer: 0, byteLength: bytes.length }], accessors, animations: [{ samplers, channels }],
  };
}

// Measure the light mannequin against the dark stage in the rendered picture,
// including any letterboxing or clipping introduced by the browser.
export async function figureBounds(view: Locator) {
  const { data, info: { width, height } } = await sharp(await view.screenshot()).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  let left = width, right = 0, top = height, bottom = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = 3 * (y * width + x);
      if (data[i] < 140 || data[i + 1] < 130 || data[i + 2] < 120) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  return { left, top, width: right - left + 1, height: bottom - top + 1 };
}
