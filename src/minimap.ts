// 2D overview map (canvas). Shows the current layer and the camera footprint; click to jump.
import { Color, Vector3, Raycaster, Vector2, Plane } from "three";
import type { Hexes } from "./data";
import type { Layer } from "./layers";
import type { HexMap } from "./map";

const X0 = -118, X1 = 238, Z0 = -100, Z1 = 128; // world bbox of Switzerland (km)

export class Minimap {
  private base: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private scale: number;
  private ray = new Raycaster();
  private plane = new Plane(new Vector3(0, 1, 0), 0);

  constructor(private canvas: HTMLCanvasElement, private map: HexMap, private h: Hexes) {
    const W = 260;
    this.scale = W / (X1 - X0);
    const H = Math.round((Z1 - Z0) * this.scale);
    const dpr = Math.min(window.devicePixelRatio, 2);
    canvas.width = W * dpr; canvas.height = H * dpr;
    canvas.style.width = `${W}px`; canvas.style.height = `${H}px`;
    this.ctx = canvas.getContext("2d")!;
    this.ctx.scale(dpr, dpr);
    this.base = document.createElement("canvas");
    this.base.width = canvas.width; this.base.height = canvas.height;
    canvas.addEventListener("click", (e) => {
      const r = canvas.getBoundingClientRect();
      const x = (e.clientX - r.left) / this.scale + X0;
      const z = (e.clientY - r.top) / this.scale + Z0;
      // fly there at the same zoom (a running fly-to or zoom ease is replaced, not left to pull the view back)
      map.flyToPoint(new Vector3(x, map.groundY(x, z) ?? map.controls.target.y, z), map.distance());
    });
  }

  paint(layer: Layer) {
    const b = this.base.getContext("2d")!;
    const dpr = this.base.width / (this.canvas.width / Math.min(window.devicePixelRatio, 2));
    b.setTransform(dpr, 0, 0, dpr, 0, 0);
    b.clearRect(0, 0, this.base.width, this.base.height);
    const c = new Color();
    const g = this.map.geo;
    const r = g.R * this.scale * 1.02;
    for (let i = 0; i < this.h.count; i++) {
      layer.color(i, c);
      b.fillStyle = `#${c.getHexString()}`;
      const x = (g.x[i] - X0) * this.scale, y = (g.z[i] - Z0) * this.scale;
      b.beginPath();
      for (let k = 0; k < 6; k++) {
        const a = (90 + 60 * k) * (Math.PI / 180);
        const px = x + r * Math.cos(a), py = y - r * Math.sin(a);
        k ? b.lineTo(px, py) : b.moveTo(px, py);
      }
      b.fill();
    }
  }

  drawView() {
    const ctx = this.ctx;
    const W = this.canvas.width / Math.min(window.devicePixelRatio, 2), H = this.canvas.height / Math.min(window.devicePixelRatio, 2);
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(this.base, 0, 0, W, H);
    // camera footprint: intersect the 4 screen corners with the ground plane
    const pts: [number, number][] = [];
    this.plane.constant = -this.map.controls.target.y; // ground level under the orbit target
    for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
      this.ray.setFromCamera(new Vector2(sx, sy), this.map.camera);
      const p = new Vector3();
      if (this.ray.ray.intersectPlane(this.plane, p)) pts.push([(p.x - X0) * this.scale, (p.z - Z0) * this.scale]);
    }
    ctx.strokeStyle = "#ffd84a";
    ctx.lineWidth = 1.5;
    if (pts.length === 4) {
      ctx.beginPath();
      pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.closePath();
      ctx.stroke();
    } else {
      const tg = this.map.controls.target;
      ctx.beginPath();
      ctx.arc((tg.x - X0) * this.scale, (tg.z - Z0) * this.scale, 4, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
}
