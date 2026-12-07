import type { GlyphAtlas } from './glyph-atlas';
import { INSTANCE_FLOATS } from './webgl-row-builder';

const VERTEX_SOLID = `#version 300 es
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec4 a_rect;
layout(location = 2) in vec4 a_data;
uniform vec2 u_viewport;
out vec4 v_color;
void main() {
  vec2 position = a_rect.xy + a_corner * a_rect.zw;
  vec2 clip = position / u_viewport * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_color = a_data;
}`;

const FRAGMENT_SOLID = `#version 300 es
precision mediump float;
in vec4 v_color;
out vec4 o_color;
void main() {
  o_color = v_color;
}`;

const VERTEX_GLYPH = `#version 300 es
layout(location = 0) in vec2 a_corner;
layout(location = 1) in vec4 a_rect;
layout(location = 2) in vec4 a_data;
uniform vec2 u_viewport;
uniform float u_page;
out vec3 v_uv;
void main() {
  vec2 offset = a_corner * a_rect.zw;
  vec2 clip = (a_rect.xy + offset) / u_viewport * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_uv = vec3((a_data.xy + offset) / u_page, a_data.z);
}`;

const FRAGMENT_GLYPH = `#version 300 es
precision highp float;
precision highp sampler2DArray;
uniform sampler2DArray u_atlas;
in vec3 v_uv;
out vec4 o_color;
void main() {
  o_color = texture(u_atlas, v_uv);
}`;

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) {
    throw new Error('webgl shader allocation failed');
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`webgl shader compile failed: ${log}`);
  }
  return shader;
}

function link(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
  const program = gl.createProgram();
  if (!program) {
    throw new Error('webgl program allocation failed');
  }
  const vs = compile(gl, gl.VERTEX_SHADER, vertex);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fragment);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`webgl program link failed: ${log}`);
  }
  return program;
}

const sharedCorners = new WeakMap<WebGL2RenderingContext, WebGLBuffer>();

function cornerBuffer(gl: WebGL2RenderingContext): WebGLBuffer {
  const cached = sharedCorners.get(gl);
  if (cached) {
    return cached;
  }
  const buffer = gl.createBuffer();
  if (!buffer) {
    throw new Error('webgl buffer allocation failed');
  }
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  sharedCorners.set(gl, buffer);
  return buffer;
}

/** 一类实例（底色 / 字形 / 前景纯色）的帧缓冲：每帧按行拼接，整块上传，一次实例化绘制。 */
export class InstanceBatch {
  private data = new Float32Array(INSTANCE_FLOATS * 4096);
  private length = 0;
  readonly vao: WebGLVertexArrayObject;
  private readonly buffer: WebGLBuffer;

  constructor(private readonly gl: WebGL2RenderingContext) {
    const vao = gl.createVertexArray();
    const buffer = gl.createBuffer();
    if (!vao || !buffer) {
      throw new Error('webgl buffer allocation failed');
    }
    this.vao = vao;
    this.buffer = buffer;
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer(gl));
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    const stride = INSTANCE_FLOATS * 4;
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, 16);
    gl.vertexAttribDivisor(2, 1);
    gl.bindVertexArray(null);
  }

  get count(): number {
    return this.length / INSTANCE_FLOATS;
  }

  begin(): void {
    this.length = 0;
  }

  // 行实例是行内坐标：拼接时把 y 平移到该行在画布上的位置。
  append(source: Float32Array, offsetY: number): void {
    const needed = this.length + source.length;
    if (needed > this.data.length) {
      let size = this.data.length * 2;
      while (size < needed) {
        size *= 2;
      }
      const next = new Float32Array(size);
      next.set(this.data.subarray(0, this.length));
      this.data = next;
    }
    const data = this.data;
    const start = this.length;
    data.set(source, start);
    if (offsetY !== 0) {
      for (let index = start + 1; index < needed; index += INSTANCE_FLOATS) {
        data[index] += offsetY;
      }
    }
    this.length = needed;
  }

  upload(): void {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, this.data.subarray(0, this.length), gl.DYNAMIC_DRAW);
  }

  dispose(): void {
    this.gl.deleteBuffer(this.buffer);
    this.gl.deleteVertexArray(this.vao);
  }
}

/** 图集页 → TEXTURE_2D_ARRAY：页数变化或图集重置时整体重建，平时只上传新光栅化字形所在的行带。 */
export class AtlasTexture {
  readonly texture: WebGLTexture;
  private layers = 0;
  private generation = -1;

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly atlas: GlyphAtlas
  ) {
    const texture = gl.createTexture();
    if (!texture) {
      throw new Error('webgl texture allocation failed');
    }
    this.texture = texture;
  }

  sync(): void {
    const gl = this.gl;
    const atlas = this.atlas;
    const size = atlas.pageSize;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, this.texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    const pages = atlas.pages.length;
    if (pages === 0) {
      return;
    }
    if (pages !== this.layers || atlas.generation !== this.generation) {
      gl.texImage3D(
        gl.TEXTURE_2D_ARRAY,
        0,
        gl.RGBA8,
        size,
        size,
        pages,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        null
      );
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      this.layers = pages;
      this.generation = atlas.generation;
      // texImage3D 不能扩层，只能整体重建：每页只传已用到的行带，空白部分本就是零。
      for (let layer = 0; layer < pages; layer += 1) {
        atlas.takeDirty(layer);
        const used = atlas.pages[layer].packer.usedHeight;
        if (used > 0) {
          this.uploadRows(layer, 0, used);
        }
      }
      return;
    }
    for (let layer = 0; layer < pages; layer += 1) {
      const dirty = atlas.takeDirty(layer);
      if (dirty) {
        this.uploadRows(layer, dirty.from, dirty.to);
      }
    }
  }

  private uploadRows(layer: number, from: number, to: number): void {
    const gl = this.gl;
    const size = this.atlas.pageSize;
    gl.texSubImage3D(
      gl.TEXTURE_2D_ARRAY,
      0,
      0,
      from,
      layer,
      size,
      to - from,
      1,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      this.atlas.pages[layer].data,
      from * size * 4
    );
  }

  dispose(): void {
    this.gl.deleteTexture(this.texture);
  }
}

export type GlPrograms = {
  drawSolids(batch: InstanceBatch, width: number, height: number): void;
  drawGlyphs(
    batch: InstanceBatch,
    width: number,
    height: number,
    texture: AtlasTexture,
    page: number
  ): void;
  dispose(): void;
};

export function createPrograms(gl: WebGL2RenderingContext): GlPrograms {
  const solid = link(gl, VERTEX_SOLID, FRAGMENT_SOLID);
  const glyph = link(gl, VERTEX_GLYPH, FRAGMENT_GLYPH);
  const solidViewport = gl.getUniformLocation(solid, 'u_viewport');
  const glyphViewport = gl.getUniformLocation(glyph, 'u_viewport');
  const glyphPage = gl.getUniformLocation(glyph, 'u_page');
  const glyphAtlas = gl.getUniformLocation(glyph, 'u_atlas');

  const draw = (batch: InstanceBatch): void => {
    if (batch.count === 0) {
      return;
    }
    batch.upload();
    gl.bindVertexArray(batch.vao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, batch.count);
    gl.bindVertexArray(null);
  };

  return {
    drawSolids(batch, width, height) {
      gl.useProgram(solid);
      gl.uniform2f(solidViewport, width, height);
      draw(batch);
    },
    drawGlyphs(batch, width, height, texture, page) {
      gl.useProgram(glyph);
      gl.uniform2f(glyphViewport, width, height);
      gl.uniform1f(glyphPage, page);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, texture.texture);
      gl.uniform1i(glyphAtlas, 0);
      draw(batch);
    },
    dispose() {
      gl.deleteProgram(solid);
      gl.deleteProgram(glyph);
      const corners = sharedCorners.get(gl);
      if (corners) {
        gl.deleteBuffer(corners);
        sharedCorners.delete(gl);
      }
    },
  };
}
