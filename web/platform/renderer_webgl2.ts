// Single WebGL2 renderer with 2D canvas fallback.
// Unified half-pixel UV-inset formula with top-left origin matching VideoFrame & HTMLVideoElement (no Y-flip).

import { uvInset, type LayoutTile } from '../core/proto.ts';
import { mk } from './dom_input.ts';

export type FrameSource = VideoFrame | HTMLVideoElement;

const H = '#version 300 es\n';
const VS = H + 'uniform vec4 u;out vec2 v;void main(){vec2 p=vec2(gl_VertexID&1,gl_VertexID>>1);gl_Position=vec4(p.x*2.-1.,1.-p.y*2.,0,1);v=mix(u.xy,u.zw,p);}';
const FS = H + 'precision highp float;uniform sampler2D s;in vec2 v;out vec4 o;void main(){o=texture(s,v);}';

const streams = new Map<number, { _f: FrameSource; _t: WebGLTexture | null }>();
let gc: HTMLCanvasElement, gl: WebGL2RenderingContext | null = null, uLoc: WebGLUniformLocation | null = null;

{
  const c = mk('canvas'), g = c.getContext('webgl2');
  if (g) {
    const p = g.createProgram()!;
    [VS, FS].forEach((src, i) => {
      const s = g.createShader(35633 - i)!; g.shaderSource(s, src); g.compileShader(s); g.attachShader(p, s);
    });
    g.linkProgram(p);
    gc = c; gl = g; uLoc = g.getUniformLocation(p, 'u'); g.useProgram(p);
  }
}

const ok = () => (gl?.isContextLost() ? null : gl);

export function uploadFrame(sid: number, f: FrameSource): void {
  if ((f as any).readyState < 2) return;
  const g = ok();
  let e = streams.get(sid);
  if (e) { if (e._f !== f) (e._f as any).close?.(), e._f = f; }
  else streams.set(sid, e = { _f: f, _t: null });
  if (g) {
    const nw = !e._t;
    if (nw) e._t = g.createTexture()!;
    g.bindTexture(3553, e._t);
    if (nw) for (let k = 10240; k < 10244; k++) g.texParameteri(3553, k, k < 10242 ? 9729 : 33071);
    g.texImage2D(3553, 0, 6408, 6408, 5121, f);
  }
}

export function renderTile(sid: number, tile: LayoutTile, dstEl: HTMLCanvasElement): void {
  if (sid < 1) return;
  const e = streams.get(sid), x = tile.x, y = tile.y, w = tile.w | 0, h = tile.h | 0;
  if (!e || w < 1 || h < 1) return;
  const f = e._f as any, sw = f.videoWidth ?? f.displayWidth, sh = f.videoHeight ?? f.displayHeight;
  if (f.readyState < 2 || !sw || !sh || x + w > sw || y + h > sh) return;
  if (dstEl.width !== w || dstEl.height !== h) dstEl.width = w, dstEl.height = h;
  const dst = dstEl.getContext('2d')!, g = ok(), t = e._t;
  if (g && t) {
    const uv = uvInset(sw, sh, x, y, w, h);
    if (gc.width < w) gc.width = w;
    if (gc.height < h) gc.height = h;
    g.viewport(0, gc.height - h, w, h); g.bindTexture(3553, t);
    g.uniform4f(uLoc, uv.u0, uv.v0, uv.u1, uv.v1); g.drawArrays(5, 0, 4);
    dst.drawImage(gc, 0, 0);
  } else dst.drawImage(f, x + 0.5, y + 0.5, w - 1, h - 1, 0, 0, w, h);
  (dstEl as any)._p = 1;
}

export function removeStreamTex(sid: number): void {
  const e = streams.get(sid);
  if (e) (e._f as any).close?.(), ok()?.deleteTexture(e._t), streams.delete(sid);
}
