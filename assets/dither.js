// Blade's painted landscapes, redrawn as a fine grid of dots.
//
// Ordered dithering: each tick, every dot compares the light at its spot with a
// fixed 8x8 Bayer threshold and takes one of a few shades of the painted colour.
// Anything that nudges the light -- wind in the flowers, ripples on the lake, a
// band of light sweeping across, the pointer -- runs through the dots as a
// shimmer. The dots assemble outward from the horizon on load and thin away
// into the page at the edges, the same way, threshold by threshold.
//
// Markup: <div data-dither="hero|footer|panel|band"></div>. The element keeps
// its CSS painting until WebGL is confirmed; without WebGL, or if the context is
// lost, it gets data-plain and the painting stands there as before. Reduced
// motion draws one still frame. Offscreen boxes pause; slow devices settle on
// a still frame after a few seconds.
(function () {
  'use strict';
  var boxes = [].slice.call(document.querySelectorAll('[data-dither]'));
  if (!boxes.length) return;
  var root = document.documentElement;

  // Regions of each painting, in shares of the image: where the lake is, where
  // the light comes from, what sways, and where the sky ends.
  var LAKE = [0.05, 0.395, 0.95, 0.7];
  var MEADOWS = [[0, 0.47, 0.34, 0.8, 0], [0.76, 0.47, 1, 0.78, 0]];
  var PAINTINGS = {
    lakeDay: {
      src: '/assets/daylight-lake-mobile.webp', water: LAKE, glow: [0.735, 0.285, 0.034],
      glint: [0.66, 0.82], sky: 0.3, sway: MEADOWS, motes: [0, 0.5, 1, 0.78], horizon: [0.5, 0.39],
    },
    lakeNight: {
      src: '/assets/moonlit-lake-soft-mobile.webp', water: LAKE, glow: [0.755, 0.178, 0.022],
      glint: [0.71, 0.8], sky: 0.3, sway: MEADOWS, motes: [0, 0.5, 1, 0.78], horizon: [0.5, 0.39],
    },
    garden: {
      src: '/assets/footer-garden-mobile.webp', water: [0.07, 0.72, 0.93, 0.97], glow: [0.5, 0.6, 0],
      glint: [0.36, 0.64], sky: 0, sway: [[0, 0, 0.34, 0.47, 1], [0.78, 0, 1, 0.42, 1]],
      motes: [0, 0.8, 1, 0.98], horizon: [0.5, 0.71],
    },
  };
  function cssPx(el, name, fallback) {
    var v = parseFloat(getComputedStyle(el).getPropertyValue(name));
    return isNaN(v) ? fallback : v;
  }
  // edges(box, height) -> [top in from, top in to, bottom out from, bottom out to], in shares of the box.
  var KINDS = {
    hero: {
      day: 'lakeDay', night: 'lakeNight', focus: [0.5, 0], from: 'horizon',
      calm: '.hero-content > h1, .hero-content > .lede, .hero-content > .cta, .hero-content > .note',
      edges: function () { return [0, 0, 0.56, 0.95]; }, thin: 0.3,
    },
    footer: {
      day: 'garden', night: 'lakeNight', focus: [0.5, 1], from: 'bottom',
      calm: '.download-content > h2, .download-lede, .desktop-handoff',
      edges: function (box, h) {
        var foot = box.parentElement;
        var solid = cssPx(foot, '--footer-solid', 100), fade = cssPx(foot, '--footer-fade', 260);
        return [0, 0.3, 1 - fade / h, 1 - solid / h];
      },
      thin: 0.35,
    },
    panel: {
      day: 'garden', night: 'lakeNight', focus: [0.3, 0.6], from: 'bottom',
      edges: function () { return [0, 0, 1, 1]; },
    },
    band: {
      day: 'lakeDay', night: 'lakeNight', focus: [0.5, 0.3], from: 'horizon',
      edges: function () { return [0, 0, 0.3, 0.92]; }, thin: 0.6,
    },
  };
  var TICK = 1000 / 18;

  var QUAD = 'attribute vec2 at; void main() { gl_Position = vec4(at, 0.0, 1.0); }';

  // One fragment per dot, drawn into a small texture.
  var SCENE = [
    'precision highp float;',
    'uniform sampler2D paint, haze;',
    'uniform vec2 grid, pointer, origin, glint;',
    'uniform vec4 crop, water, swayA, swayB, edges, calmBox, motes;',
    'uniform vec3 glow;',
    'uniform float time, night, shown, near, sky, hangA, hangB, calmOn, thin;',
    '',
    '// 8x8 Bayer threshold: bit-interleave x^y and y, lowest bits weigh most.',
    'float bayer(vec2 p) {',
    '  vec2 a = mod(floor(p), 8.0);',
    '  float v = 0.0;',
    '  for (int i = 0; i < 3; i++) {',
    '    vec2 b = mod(floor(a / exp2(float(i))), 2.0);',
    '    float m = b.x == b.y ? b.x : (b.x > 0.5 ? 2.0 : 3.0);',
    '    v += m * exp2(2.0 * float(2 - i));',
    '  }',
    '  return (v + 0.5) / 64.0;',
    '}',
    'float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }',
    'float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }',
    'float area(vec2 p, vec4 r, float s) {',
    '  vec2 a = smoothstep(r.xy - s, r.xy + s, p) * (1.0 - smoothstep(r.zw - s, r.zw + s, p));',
    '  return a.x * a.y;',
    '}',
    '// Branches hang from the top and move most at their tips; flowers stand on the ground.',
    'float sway(vec2 p, vec4 r, float hang) {',
    '  float t = clamp((p.y - r.y) / max(r.w - r.y, 0.001), 0.0, 1.0);',
    '  return area(p, r, 0.03) * smoothstep(0.0, 1.0, hang > 0.5 ? t : 1.0 - t);',
    '}',
    'float ramp(float y, float a, float b) { return b - a < 0.001 ? step(a, y) : smoothstep(a, b, y); }',
    '',
    'void main() {',
    '  vec2 cell = vec2(floor(gl_FragCoord.x), grid.y - 1.0 - floor(gl_FragCoord.y));',
    '  vec2 uv = (cell + 0.5) / grid;',
    '  vec2 img = crop.xy + uv * crop.zw;',
    '  vec2 aspect = vec2(grid.x / grid.y, 1.0);',
    '  float limit = bayer(cell);',
    '  float unit = grid.x;',
    '',
    '  // Wind reaches one side before the other.',
    '  vec2 from = cell + 0.5;',
    '  float gust = sin(time * 0.6 - img.x * 4.0) + 0.45 * sin(time * 1.13 - img.x * 9.0 + 1.7);',
    '  from.x += (sway(img, swayA, hangA) + sway(img, swayB, hangB)) * gust * unit * 0.0042;',
    '  // The clouds lean a little, very slowly.',
    '  float high = sky > 0.0 ? 1.0 - smoothstep(sky * 0.7, sky, img.y) : 0.0;',
    '  from.x += high * sin(time * 0.05 + img.y * 7.0) * unit * 0.005;',
    '  // Ripples on the lake, stronger toward the shore in front.',
    '  float lake = area(img, water, 0.012);',
    '  float depth = clamp((img.y - water.y) / (water.w - water.y), 0.0, 1.0);',
    '  from.x += lake * sin(img.y * 260.0 - time * 1.4 + sin(img.x * 7.0 + time * 0.35) * 1.8) * unit * (0.001 + 0.0026 * depth);',
    '  vec3 paintC = texture2D(paint, clamp(from / grid, 0.0, 1.0)).rgb;',
    '  vec3 soft = texture2D(haze, uv).rgb;',
    '  vec3 ground = mix(mix(soft, vec3(1.0), 0.36), soft * 0.66, night);',
    '',
    '  // Light: drifting cloud shade, a band that sweeps across every nine seconds,',
    '  // the sun or moon breathing, glints on the water, and a lamp at the pointer.',
    '  float value = luma(paintC);',
    '  float cloud = sin(img.x * 5.0 - time * 0.15 + sin(img.y * 4.0 + time * 0.08) * 1.4) * sin(img.y * 3.2 + time * 0.06 + img.x * 1.7);',
    '  float sweep = fract(time / 9.0) * 2.8 - 0.9;',
    '  float band = exp(-pow((uv.x * 0.6 + uv.y * 0.4 - sweep) / 0.07, 2.0));',
    '  float halo = glow.z > 0.0 ? exp(-pow(length((img - glow.xy) * vec2(1.5, 1.0)) / (glow.z * 2.8), 2.0)) : 0.0;',
    '  float lamp = near * exp(-pow(distance(cell, pointer) / (unit * 0.075), 2.0));',
    '  float column = lake * area(vec2(img.x, 0.5), vec4(glint.x, 0.0, glint.y, 1.0), 0.04);',
    '  float glit = step(0.982, hash(cell + floor(time * 4.0) * 17.31)) * column;',
    '  float more = cloud * 0.028 + band * mix(0.075, 0.06, night) + halo * (0.05 + 0.04 * sin(time * 0.8)) + lamp * mix(0.09, 0.16, night) + glit * 0.4;',
    '',
    '  // A few shades of the painted colour.',
    '  float steps = mix(8.0, 10.0, night);',
    '  float shade = floor((value + more) * steps + limit) / steps;',
    '  vec3 col = paintC * mix(shade / max(value, 0.03), 1.0, 0.14);',
    '  col = mix(vec3(luma(col)), col, 1.18);',
    '  col += lamp * mix(vec3(0.05, 0.035, 0.0), vec3(0.07, 0.08, 0.15), night);',
    '',
    '  // Plain sky softens toward the wash between the dots, more so behind the words.',
    '  float thing = smoothstep(0.05, 0.2, distance(paintC, soft));',
    '  vec2 off = max(abs(uv - (calmBox.xy + calmBox.zw) * 0.5) - (calmBox.zw - calmBox.xy) * 0.5, 0.0);',
    '  float calm = calmOn * (1.0 - smoothstep(0.0, 0.1, length(off * aspect)));',
    '  col = mix(ground, col, mix(0.92, 1.0, thing) * (1.0 - 0.36 * calm));',
    '',
    '  // Stars, high up, at night.',
    '  if (night > 0.5 && sky > 0.0) {',
    '    vec2 tile = floor(cell / 19.0);',
    '    float n = hash(tile);',
    '    vec2 star = tile * 19.0 + floor(vec2(hash(tile + 7.3), hash(tile + 3.1)) * 18.0);',
    '    float up = 1.0 - smoothstep(sky * 0.5, sky * 0.9, img.y);',
    '    if (n > 0.72 && distance(star, cell) < 0.5) col += vec3(0.72, 0.8, 1.0) * up * (0.3 + 0.28 * sin(time * (0.6 + n) + n * 50.0)) * (1.0 - 0.7 * calm);',
    '  }',
    '  // Fireflies over the flowers at night; pollen rising slowly by day.',
    '  for (int i = 0; i < 6; i++) {',
    '    float n = float(i);',
    '    float a = hash(vec2(n, 1.7)), b = hash(vec2(n, 2.9)), c = hash(vec2(n, 4.1));',
    '    float x = a < 0.5 ? a * 0.6 : 0.4 + a * 0.6;',
    '    vec2 p;',
    '    float lit;',
    '    if (night > 0.5) {',
    '      p = vec2(mix(motes.x, motes.z, x) + 0.02 * sin(time * (0.21 + 0.2 * b) + n), mix(motes.y, motes.w, b) + 0.018 * sin(time * (0.33 + 0.2 * c) + n * 2.0));',
    '      lit = pow(0.5 + 0.5 * sin(time * (0.55 + 0.5 * c) + n * 2.4), 2.0);',
    '    } else {',
    '      float life = fract(time * (0.018 + 0.012 * b) + a);',
    '      p = vec2(mix(motes.x, motes.z, x) + 0.015 * sin(time * 0.7 + n * 3.0), mix(motes.w, motes.y - 0.12, life));',
    '      lit = 0.45 * sin(3.14159 * life);',
    '    }',
    '    vec2 spot = (p - crop.xy) / crop.zw * grid;',
    '    float d = distance(cell + 0.5, spot) / (unit * 0.0055);',
    '    vec3 tint = mix(vec3(1.0, 0.97, 0.86), vec3(1.0, 0.76, 0.38), night);',
    '    col += tint * lit * (exp(-d * d * 2.2) + 0.15 * exp(-d * 0.8)) * (1.0 - 0.6 * calm);',
    '  }',
    '',
    '  // The edges, and the dots behind the words, thin away threshold by threshold.',
    '  float keep = ramp(uv.y, edges.x, edges.y) * (1.0 - ramp(uv.y, edges.z, edges.w)) * (1.0 - thin * calm);',
    '  // Dots arrive outward from the horizon, each flaring as it lands.',
    '  float far = length(max(origin, 1.0 - origin) * aspect);',
    '  float arrive = shown * 1.3 - length((uv - origin) * aspect) / far - 0.25 * limit;',
    '  float there = step(0.0, arrive) * step(limit, keep);',
    '  float flare = there * (1.0 - smoothstep(0.0, 0.2, arrive));',
    '  col = mix(col, mix(vec3(1.0, 0.96, 0.88), vec3(0.78, 0.86, 1.0), night), flare * 0.7);',
    '  gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0) * there;',
    '}',
  ].join('\n');

  // The dots on the screen, with the soft wash showing in the gaps between them.
  var PRINT = [
    'precision highp float;',
    'uniform sampler2D dots, haze;',
    'uniform vec2 grid;',
    'uniform float cell, gap, night, height;',
    'void main() {',
    '  vec2 px = vec2(gl_FragCoord.x, height - gl_FragCoord.y);',
    '  vec2 d = floor(px / cell), inner = px - d * cell;',
    '  vec4 c = texture2D(dots, vec2(d.x + 0.5, grid.y - d.y - 0.5) / grid);',
    '  vec3 soft = texture2D(haze, (d + 0.5) / grid).rgb;',
    '  vec3 ground = mix(mix(soft, vec3(1.0), 0.36), soft * 0.66, night);',
    '  float hole = max(step(inner.x, gap), step(inner.y, gap));',
    '  gl_FragColor = vec4(mix(c.rgb, ground * c.a, hole * mix(0.46, 0.62, night)), c.a);',
    '}',
  ].join('\n');

  var images = {};
  function load(src) {
    if (images[src]) return images[src];
    var image = new Image();
    image.decoding = 'async';
    image.src = src;
    var ready = (image.decode ? image.decode() : new Promise(function (ok, no) { image.onload = ok; image.onerror = no; }))
      .then(function () { return image; });
    ready.catch(function () { delete images[src]; });
    images[src] = ready;
    return ready;
  }
  var reduced = matchMedia('(prefers-reduced-motion: reduce)');
  var system = matchMedia('(prefers-color-scheme: dark)');
  function isNight() {
    var theme = root.getAttribute('data-theme');
    return theme ? theme === 'dark' : system.matches;
  }

  var pointer = { x: -1e4, y: -1e4, on: false };
  window.addEventListener('pointermove', function (e) {
    if (e.pointerType === 'touch') return;
    pointer.x = e.clientX; pointer.y = e.clientY; pointer.on = true;
  }, { passive: true });
  root.addEventListener('pointerleave', function () { pointer.on = false; });

  function show(box) {
    var kind = KINDS[box.getAttribute('data-dither')] || KINDS.hero;
    var canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    box.appendChild(canvas);
    var gl = canvas.getContext('webgl', {
      alpha: true, antialias: false, depth: false, stencil: false,
      premultipliedAlpha: true, powerPreference: 'low-power',
    });
    var stopped = false;
    function plain() {
      stopped = true;
      pause();
      box.setAttribute('data-plain', '');
      box.removeAttribute('data-dither-ready');
      if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
    }
    if (!gl) return plain();

    function program(fragment) {
      var made = gl.createProgram();
      [[gl.VERTEX_SHADER, QUAD], [gl.FRAGMENT_SHADER, fragment]].forEach(function (part) {
        var shader = gl.createShader(part[0]);
        gl.shaderSource(shader, part[1]);
        gl.compileShader(shader);
        gl.attachShader(made, shader);
      });
      gl.bindAttribLocation(made, 0, 'at');
      gl.linkProgram(made);
      var places = {};
      function place(name) {
        if (!(name in places)) places[name] = gl.getUniformLocation(made, name);
        return places[name];
      }
      return {
        ok: gl.getProgramParameter(made, gl.LINK_STATUS),
        use: function () { gl.useProgram(made); },
        set: function (name, v) {
          var at = place(name);
          if (typeof v === 'number') gl.uniform1f(at, v);
          else if (v.length === 2) gl.uniform2f(at, v[0], v[1]);
          else if (v.length === 3) gl.uniform3f(at, v[0], v[1], v[2]);
          else gl.uniform4f(at, v[0], v[1], v[2], v[3]);
        },
        pick: function (name, unit) { gl.uniform1i(place(name), unit); },
      };
    }
    var scene = program(SCENE), print = program(PRINT);
    if (!scene.ok || !print.ok) return plain();
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    function texture(unit, filter) {
      var made = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, made);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return made;
    }
    texture(0, gl.LINEAR);
    texture(1, gl.LINEAR);
    var dots = texture(2, gl.NEAREST);
    var frame = gl.createFramebuffer();

    var raf = 0, timer = 0, began = 0, turn = 0, visible = false, still = reduced.matches;
    var draw = null, near = 0;
    function pause() { clearTimeout(timer); cancelAnimationFrame(raf); }
    function wake(ms) {
      pause();
      if (visible && draw) timer = setTimeout(function () { raf = requestAnimationFrame(draw); }, ms);
    }

    function calmBox(rect) {
      var selector = box.getAttribute('data-dither-calm') || kind.calm;
      var els = selector ? document.querySelectorAll(selector) : [];
      var x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (var i = 0; i < els.length; i++) {
        var r = els[i].getBoundingClientRect();
        if (!r.width || !r.height) continue;
        x0 = Math.min(x0, r.left); y0 = Math.min(y0, r.top);
        x1 = Math.max(x1, r.right); y1 = Math.max(y1, r.bottom);
      }
      if (x1 < x0) return null;
      return [(x0 - rect.left) / rect.width, (y0 - rect.top) / rect.height,
              (x1 - rect.left) / rect.width, (y1 - rect.top) / rect.height];
    }

    function start() {
      var mine = ++turn;
      var width = box.clientWidth, height = box.clientHeight;
      if (!width || !height || stopped) return;
      var night = isNight() ? 1 : 0;
      var picture = PAINTINGS[night ? kind.night : kind.day];
      load(picture.src).then(function (image) {
        if (stopped || mine !== turn) return;
        pause();
        var scale = Math.min(window.devicePixelRatio || 1, 3);
        // Whole device pixels per dot keep the grid even.
        var cell = Math.max(2, Math.round((width < 768 ? 1.8 : 2.5) * scale));
        var gap = Math.max(1, Math.round(cell / 6));
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        var cols = Math.ceil(canvas.width / cell), rows = Math.ceil(canvas.height / cell);

        // The painting, fitted like background-size: cover, one pixel per dot.
        var W = image.naturalWidth, H = image.naturalHeight;
        var fit = Math.max(cols / W, rows / H);
        var sw = cols / fit, sh = rows / fit;
        var sx = (W - sw) * kind.focus[0], sy = (H - sh) * kind.focus[1];
        var fitted = document.createElement('canvas');
        fitted.width = cols; fitted.height = rows;
        var ctx = fitted.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(image, sx, sy, sw, sh, 0, 0, cols, rows);
        // The same, so small that only its colours are left: the wash between the dots.
        var few = document.createElement('canvas');
        few.width = 12; few.height = 8;
        var blur = few.getContext('2d');
        blur.imageSmoothingQuality = 'high';
        blur.drawImage(fitted, 0, 0, 12, 8);
        [fitted, few].forEach(function (from, unit) {
          gl.activeTexture(gl.TEXTURE0 + unit);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, from);
        });
        gl.activeTexture(gl.TEXTURE2);
        gl.bindTexture(gl.TEXTURE_2D, dots);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, cols, rows, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, dots, 0);

        var crop = [sx / W, sy / H, sw / W, sh / H];
        var toBox = function (p) { return [(p[0] - crop[0]) / crop[2], (p[1] - crop[1]) / crop[3]]; };
        var origin = kind.from === 'horizon' ? toBox(picture.horizon) : [0.5, 1.08];
        var rect = box.getBoundingClientRect();
        var calm = calmBox(rect);
        var sway = picture.sway;

        scene.use();
        scene.pick('paint', 0); scene.pick('haze', 1);
        scene.set('grid', [cols, rows]); scene.set('crop', crop); scene.set('origin', origin);
        scene.set('water', picture.water); scene.set('glow', picture.glow); scene.set('glint', picture.glint);
        scene.set('sky', picture.sky); scene.set('motes', picture.motes); scene.set('night', night);
        scene.set('swayA', sway[0].slice(0, 4)); scene.set('hangA', sway[0][4]);
        scene.set('swayB', sway[1].slice(0, 4)); scene.set('hangB', sway[1][4]);
        scene.set('edges', kind.edges(box, height));
        scene.set('calmBox', calm || [0, 0, 0, 0]); scene.set('calmOn', calm ? 1 : 0); scene.set('thin', kind.thin || 0);
        print.use();
        print.pick('dots', 2); print.pick('haze', 1);
        print.set('grid', [cols, rows]); print.set('cell', cell); print.set('gap', gap);
        print.set('night', night); print.set('height', canvas.height);

        function render(seconds, shown) {
          near += ((pointer.on && !still ? 1 : 0) - near) * 0.12;
          var r = box.getBoundingClientRect();
          gl.bindFramebuffer(gl.FRAMEBUFFER, frame);
          gl.viewport(0, 0, cols, rows);
          scene.use();
          // The dots of the last tick may not be read while the next ones are drawn into them.
          gl.activeTexture(gl.TEXTURE2);
          gl.bindTexture(gl.TEXTURE_2D, null);
          scene.set('time', seconds); scene.set('shown', shown); scene.set('near', near);
          scene.set('pointer', [(pointer.x - r.left) * scale / cell, (pointer.y - r.top) * scale / cell]);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
          gl.bindTexture(gl.TEXTURE_2D, dots);
          gl.viewport(0, 0, canvas.width, canvas.height);
          print.use();
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          if (!box.hasAttribute('data-dither-ready')) box.setAttribute('data-dither-ready', '');
        }

        draw = null;
        if (still) { render(6, 2); prefetch(); return; }
        var last = 0, late = 0;
        draw = function (t) {
          // The dots assemble the first time the box is on screen.
          began = began || t;
          var s = (t - began) / 1000;
          // Long stretches at well under half speed: this device keeps a still frame.
          late = s > 4 && t - last > TICK * 2.4 && t - last < 2000 ? late + 1 : 0;
          last = t;
          if (late > 20) { draw = null; still = true; render(6, 2); return; }
          wake(TICK - 8);
          render(Math.max(0, s) + 6, Math.min(2, Math.max(0, s) / 1.7));
        };
        if (visible) draw(performance.now()); else render(6, began ? 2 : 0);
        prefetch();
      }, function () { if (mine === turn) plain(); });
    }

    // The other half of the day loads once the page is idle, so the theme
    // switch swaps paintings inside the same frame as the colour change.
    var fetched = false;
    function prefetch() {
      if (fetched) return;
      fetched = true;
      var other = PAINTINGS[isNight() ? kind.day : kind.night].src;
      var later = function () { load(other).catch(function () {}); };
      if (window.requestIdleCallback) requestIdleCallback(later, { timeout: 4000 });
      else setTimeout(later, 1500);
    }

    canvas.addEventListener('webglcontextlost', function (e) { e.preventDefault(); plain(); });
    var size = [0, 0], queued = false;
    function relayout() {
      queued = false;
      if (box.clientWidth === size[0] && box.clientHeight === size[1]) return;
      size = [box.clientWidth, box.clientHeight];
      start();
    }
    if (window.ResizeObserver) {
      new ResizeObserver(function () {
        if (!queued) { queued = true; requestAnimationFrame(relayout); }
      }).observe(box);
    } else {
      window.addEventListener('resize', function () { requestAnimationFrame(relayout); });
      relayout();
    }
    if (window.IntersectionObserver) {
      new IntersectionObserver(function (entries) {
        visible = entries[entries.length - 1].isIntersecting;
        if (visible && draw) wake(0); else pause();
      }, { rootMargin: '120px 0px' }).observe(box);
    } else {
      visible = true;
    }
    new MutationObserver(start).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    system.addEventListener && system.addEventListener('change', function () { if (!root.getAttribute('data-theme')) start(); });
    reduced.addEventListener && reduced.addEventListener('change', function () { still = reduced.matches; start(); });
  }

  boxes.forEach(function (box) {
    try { show(box); } catch (e) { box.setAttribute('data-plain', ''); }
  });
})();
