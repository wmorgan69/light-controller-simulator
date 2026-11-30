import { expect, it } from 'vitest';
import * as THREE from 'three';
import { createDesignDoors, createDesignWalkways, createFloorWalkway, createOpenDoor } from '../../../src/building-control/ui/frontend/scene/building-access.js';
import type { RoomArea } from '../../../src/building-control/ui/frontend/scene/building-access.js';
import { createDesignFloorPillars, createFloorPillars } from '../../../src/building-control/ui/frontend/scene/building-pillars.js';
import { createDesignFloorSlab, createFloorSlab, createFloorStairLandings, createFloorStairs, createIncomingFloorStairs } from '../../../src/building-control/ui/frontend/scene/building-stairs.js';
import { disposeGroup } from '../../../src/building-control/ui/frontend/scene/SceneCanvas';
import { createDesignStair } from '../../../src/building-control/ui/frontend/scene/building-placeable-access.js';
import type { StairDesignDto } from '../../../src/building-control/ui/frontend/shared/simulator-model.js';

it('preserves sectional stair transparency through floor emphasis without marking full flights', () => {
  const stair = { id: 'stair-1', x: 2, z: 3, width: 2.4, depth: 0.8, direction: 'east' } satisfies StairDesignDto;
  const sections: Array<'outgoing' | 'incoming' | 'full'> = ['outgoing', 'incoming', 'full'];
  for (const section of sections) {
    const group = createDesignStair(stair, 12, 10, 0, section);
    for (const tread of group.children) {
      if (!(tread instanceof THREE.Mesh)) throw new Error('Expected stair tread mesh');
      const sectional = section !== 'full';
      expect(tread.material.userData.preserveTransparency === true).toBe(sectional);
      expect(tread.material.transparent).toBe(sectional);
      expect(tread.material.opacity).toBe(sectional ? 0.65 : 1);
      expect(tread.material.depthWrite).toBe(!sectional);
    }
    disposeGroup(group);
  }
});

it('creates renderable and disposable scene geometry with the renderer Three.js runtime', () => {
  const area: RoomArea = { x: 0, z: 0, width: 4, depth: 4, door: { side: 'front', center: 0 },
    doors: [{ side: 'front', center: 0 }] };
  const building = new THREE.Group();
  building.add(
    ...createFloorSlab(0, true, 1),
    createDesignFloorSlab(0, 10, 8),
    ...createFloorStairLandings(0, 2),
    createFloorStairs(0, false, false, 2),
    createIncomingFloorStairs(0, 2),
    createFloorPillars(0, false),
    createDesignFloorPillars(0, false, 10, 8, 1.2),
    createFloorWalkway(0),
    ...createDesignWalkways(0, 10, 8),
    createOpenDoor(area, 0),
    ...createDesignDoors(area, 0)
  );
  building.updateMatrixWorld(true);
  const frustum = new THREE.Frustum();
  const meshes: THREE.Mesh[] = [];
  building.traverse(object => {
    expect(object).toBeInstanceOf(THREE.Object3D);
    if (object instanceof THREE.Mesh) {
      meshes.push(object);
      expect(() => frustum.intersectsObject(object)).not.toThrow();
    }
  });
  expect(meshes.length).toBeGreaterThan(20);
  const disposed: Array<THREE.BufferGeometry | THREE.Material> = [];
  for (const mesh of meshes) {
    mesh.geometry.addEventListener('dispose', () => disposed.push(mesh.geometry));
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const material of materials) material.addEventListener('dispose', () => disposed.push(material));
  }
  disposeGroup(building);
  expect(disposed).toHaveLength(meshes.length * 2);
  expect(building.children).toHaveLength(0);
});

it('disposes scene labels and line resources when a building is replaced', () => {
  const building = new THREE.Group();
  const texture = new THREE.Texture();
  const material = new THREE.MeshBasicMaterial({ map: texture });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), material);
  const line = new THREE.Line(new THREE.BufferGeometry(), new THREE.LineBasicMaterial());
  building.add(mesh, line);
  const disposed: Array<THREE.Texture | THREE.Material | THREE.BufferGeometry> = [];
  for (const resource of [texture, material, mesh.geometry, line.geometry, line.material]) {
    resource.addEventListener('dispose', () => disposed.push(resource));
  }
  disposeGroup(building);
  expect(disposed).toHaveLength(5);
  expect(new Set(disposed).size).toBe(5);
  expect(building.children).toHaveLength(0);
});
