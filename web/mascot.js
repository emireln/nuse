// Adapted from the mascot supplied with Nuse.
import * as THREE from 'three';

export class NuseMascot {
  constructor(container, options = {}) {
    this.container = container;
    this.onOpenChat = options.onOpenChat || (() => {});
    this.events = new AbortController();
    this.reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;

    // Estados: 'idle' | 'hover' | 'press' | 'squish' | 'dizzy' | 'recover'
    this.state = 'idle';
    this.stateTimer = 0;

    // Controle da animação especial de tontura
    // Inspeção lateral (0° -> +45° -> -45° -> +75° -> 0°)
    this.sidePreviewAngles = [0, 0.78, -0.78, 1.32];
    this.sidePreviewIdx = 0;
    this.sidePreviewAngle = 0;

    // Ponteiro, raycasting e detecção de cliques rápidos
    this.raycaster = new THREE.Raycaster();
    this.pointerNDC = new THREE.Vector2(9, 9);
    this.mouseGlobal = new THREE.Vector2(0, 0);
    this.smoothLook = new THREE.Vector2(0, 0);
    this.isHovered = false;
    this.hoverHopCooldown = 0;
    this.restHoverSphere = new THREE.Sphere(new THREE.Vector3(0, 0.04, 0), 1.12);
    this.isPointerDown = false;
    this.pressHoldTime = 0;
    this.pokeTimestamps = [];

    // Física de mola — soft-body mochi, pulo, jiggle e óculos
    this.squash = 0;
    this.squashVel = 0;
    this.jiggle = 0;
    this.jiggleVel = 0;

    this.pokeDir = new THREE.Vector2(0, 0);
    this.pokeAmt = 0;
    this.pokeAmtVel = 0;

    this.hopY = 0;
    this.hopVel = 0;

    // Micro-mola dos óculos (salto/inclinação sutil)
    this.glassesY = 0;
    this.glassesYVel = 0;
    this.glassesTilt = 0;
    this.glassesTiltVel = 0;
    this.glassesPopZ = 0;
    this.glassesPopZVel = 0;

    // Expressões e piscar natural (simples e duplo)
    this.blinkTimer = 2.4;
    this.blinkPhase = 0;
    this.pendingDoubleBlink = false;
    this.spiralAngle = 0;
    this.happyGlow = 0;
    this.dizzyAlpha = 0;

    // Delta time independente de taxa de atualização
    this.lastFrameTime = performance.now();
    this.elapsed = 0;

    // Dimensões base da cabeça (mochi/coelho fofo, não um círculo 100% rígido)
    this.headRx = 1.07;
    this.headRy = 0.96;
    this.headRz = 0.88;
    this.squashAnchorY = -0.84;
    this.faceOffsetY = 0.105;

    this._initRenderer();
    this._createMaterials();
    this._buildMascot();
    if (!this.reducedMotion) this._bindEvents();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);
    this._animate();
  }

  /**
   * Perfil escultórico C∞ da cabeça (ZERO costura e ZERO cúspide nos planos x/y/z = 0!):
   * usa polinômio suave de octantes para criar volume estilo squircle/mochi com bochechas macias.
   */
  _sculptHeadVertex(nx, ny, nz, target) {
    // Suavidade C∞: x²y² + y²z² + z²x² dá acolchoamento squircle sem derivada infinita em 0
    const nx2 = nx * nx;
    const ny2 = ny * ny;
    const nz2 = nz * nz;
    const octant = nx2 * ny2 + ny2 * nz2 + nz2 * nx2;
    const cushion = 1.0 + 0.22 * octant;

    let x = nx * cushion;
    let y = ny * (1.0 + 0.16 * octant);
    let z = nz * (1.0 + 0.14 * octant);

    // Bochechas fofinhas na metade inferior + testa equilibrada
    const cheekPlump = 1.0 + 0.052 * Math.exp(-Math.pow((ny + 0.20) / 0.56, 2));
    const crownTaper = 1.0 - 0.024 * THREE.MathUtils.smoothstep(ny, 0.22, 0.95);
    const widthProfile = cheekPlump * crownTaper;

    x *= this.headRx * widthProfile;
    y *= this.headRy;
    z *= this.headRz * (1.0 + 0.032 * Math.exp(-Math.pow((ny + 0.16) / 0.56, 2)));

    // Base suavemente acolchoada (efeito vinil/mochi macio)
    const bottomCushion = THREE.MathUtils.smoothstep(-ny, 0.54, 1.0);
    y += bottomCushion * 0.048;
    x *= 1.0 + bottomCushion * 0.026;
    z *= 1.0 + bottomCushion * 0.020;

    // Plano frontal levemente acomodado atrás dos óculos para encaixe perfeito
    const frontMask = THREE.MathUtils.smoothstep(nz, 0.24, 0.94) *
                      Math.exp(-Math.pow((ny - 0.08) / 0.64, 2));
    z -= frontMask * 0.036;

    return target.set(x, y, z);
  }

  /**
   * Normal analítica exata da cabeça esculpida diretamente na esfera unitária:
   * garante que vértices compartilhados na IcosahedronGeometry tenham normais bit-a-bit idênticas!
   */
  _sculptHeadNormal(nx, ny, nz, target) {
    const n = new THREE.Vector3(nx, ny, nz).normalize();
    const helper = Math.abs(n.y) < 0.92 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
    const t1 = new THREE.Vector3().crossVectors(helper, n).normalize();
    const t2 = new THREE.Vector3().crossVectors(n, t1).normalize();

    const eps = 0.0015;
    const p0 = this._sculptHeadVertex(n.x, n.y, n.z, new THREE.Vector3());

    const n1 = n.clone().addScaledVector(t1, eps).normalize();
    const p1 = this._sculptHeadVertex(n1.x, n1.y, n1.z, new THREE.Vector3());

    const n2 = n.clone().addScaledVector(t2, eps).normalize();
    const p2 = this._sculptHeadVertex(n2.x, n2.y, n2.z, new THREE.Vector3());

    const d1 = p1.sub(p0);
    const d2 = p2.sub(p0);
    target.crossVectors(d1, d2).normalize();
    if (target.dot(n) < 0) target.negate();
    return target;
  }

  /**
   * Mesma função de deformação soft-body executada no vertex shader da cabeça,
   * mantendo os óculos perfeitamente acoplados durante a deformação.
   */
  _evalHeadDeformCPU(pos, squash, jiggle, breathe, pokeDir, pokeAmt) {
    const out = pos.clone();
    const yNorm = THREE.MathUtils.clamp(out.y / this.headRy, -1.0, 1.0);

    const breathCheek = 1.0 + breathe * (0.72 + 0.38 * THREE.MathUtils.smoothstep(0.65, -0.75, yNorm));
    out.x *= breathCheek;
    out.z *= breathCheek;
    out.y = this.squashAnchorY + (out.y - this.squashAnchorY) * (1.0 + breathe * 0.55);

    const sy = Math.max(0.72, 1.0 + squash);
    const invSqrt = 1.0 / Math.sqrt(sy);
    const lowWeight = THREE.MathUtils.smoothstep(0.70, -0.75, yNorm);
    const mochiBulge = 1.0 + (invSqrt - 1.0) * (0.86 + 0.24 * lowWeight);
    const jiggleWave = 1.0 + jiggle * Math.sin(yNorm * 2.2 + 0.6) * 0.036;

    out.y = this.squashAnchorY + (out.y - this.squashAnchorY) * sy;
    out.x *= mochiBulge * jiggleWave;
    out.z *= mochiBulge * (1.0 - (jiggleWave - 1.0) * 0.32);

    const topFactor = THREE.MathUtils.smoothstep(yNorm, -0.85, 0.95);
    out.x -= pokeDir.x * pokeAmt * 0.11 * topFactor;
    out.y -= Math.max(0, pokeDir.y) * pokeAmt * 0.055 * topFactor;
    out.z -= pokeAmt * 0.065 * Math.exp(-Math.pow((yNorm - pokeDir.y * 0.45) / 0.72, 2));

    return out;
  }

  _initRenderer() {
    const w = this.container.clientWidth || 420;
    const h = this.container.clientHeight || 420;

    this.scene = new THREE.Scene();

    // Enquadramento centrado no rosto do mascote sem cortar os óculos.
    this.camera = new THREE.PerspectiveCamera(26, w / h, 0.1, 30);
    this.camera.position.set(0, 0.04, 5.8);
    this.camera.lookAt(0, 0, 0);

    this.renderer = new THREE.WebGLRenderer({
      alpha: true,
      antialias: true,
      powerPreference: 'low-power'
    });
    this.renderer.setSize(w, h, false);
    // Supersampling elevado para bordas ultra suaves em qualquer resolução
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NoToneMapping;
    this.container.appendChild(this.renderer.domElement);
  }

  /**
   * Helper de material vinil/argila 3D (mesma direção de luz, brilho acetinado e rim suave)
   * para materiais vinil reutilizáveis.
   */
  _createMaterials() {
    // 1. Shader soft-body da cabeça (vinil acetinado branco + olhos SDF + sombras)
    this.headMat = new THREE.ShaderMaterial({
      uniforms: {
        uColorTop:        { value: new THREE.Color(0xffffff) },
        uColorBase:       { value: new THREE.Color(0xf6f8fb) },
        uColorShadow:     { value: new THREE.Color(0xc4d0df) },
        uColorDeep:       { value: new THREE.Color(0x8899b0) },
        uBounceColor:     { value: new THREE.Color(0xdbe6f2) },
        uRimColor:        { value: new THREE.Color(0xffffff) },
        uBlushColor:      { value: new THREE.Color(0xffb8c9) },
        uEyeColor:        { value: new THREE.Color(0x111318) },
        uLightDir:        { value: new THREE.Vector3(-0.30, 0.68, 0.67).normalize() },

        // Soft-body uniforms
        uSquash:          { value: 0.0 },
        uJiggle:          { value: 0.0 },
        uBreathe:         { value: 0.0 },
        uPokeDir:         { value: new THREE.Vector2(0, 0) },
        uPokeAmt:         { value: 0.0 },
        uSquashAnchorY:   { value: this.squashAnchorY },
        uHeadRy:          { value: this.headRy },

        // Expressões SDF (0=pill, 1=happy, 2=squish, 3=dizzy, 4=effort/determinado)
        uEyeMode:         { value: 0 },
        uBlink:           { value: 0.0 },
        uEyeScale:        { value: 1.0 },
        uEyeOffset:       { value: new THREE.Vector2(0, 0) },
        uSpiralAngle:     { value: 0.0 },
        uHappyGlow:       { value: 0.0 },

        // Sombra dinâmica dos óculos no rosto
        uGlassesOffset:   { value: new THREE.Vector2(0, 0) },
        uGlassesTilt:     { value: 0.0 },
        uGlassesLift:     { value: 0.0 }
      },
      vertexShader: /* glsl */ `
        uniform float uSquash;
        uniform float uJiggle;
        uniform float uBreathe;
        uniform vec2 uPokeDir;
        uniform float uPokeAmt;
        uniform float uSquashAnchorY;
        uniform float uHeadRy;

        varying vec3 vNormalView;
        varying vec3 vViewDir;
        varying vec3 vRestPos;

        vec3 deformHead(vec3 p) {
          vec3 outP = p;
          float yNorm = clamp(outP.y / uHeadRy, -1.0, 1.0);

          float lowBreath = smoothstep(0.65, -0.75, yNorm);
          float breathCheek = 1.0 + uBreathe * (0.72 + 0.38 * lowBreath);
          outP.x *= breathCheek;
          outP.z *= breathCheek;
          outP.y = uSquashAnchorY + (outP.y - uSquashAnchorY) * (1.0 + uBreathe * 0.55);

          float sy = max(0.72, 1.0 + uSquash);
          float invSqrt = 1.0 / sqrt(sy);
          float lowWeight = smoothstep(0.70, -0.75, yNorm);
          float mochiBulge = 1.0 + (invSqrt - 1.0) * (0.86 + 0.24 * lowWeight);
          float jiggleWave = 1.0 + uJiggle * sin(yNorm * 2.2 + 0.6) * 0.036;

          outP.y = uSquashAnchorY + (outP.y - uSquashAnchorY) * sy;
          outP.x *= mochiBulge * jiggleWave;
          outP.z *= mochiBulge * (1.0 - (jiggleWave - 1.0) * 0.32);

          float topFactor = smoothstep(-0.85, 0.95, yNorm);
          outP.x -= uPokeDir.x * uPokeAmt * 0.11 * topFactor;
          outP.y -= max(0.0, uPokeDir.y) * uPokeAmt * 0.055 * topFactor;
          outP.z -= uPokeAmt * 0.065 * exp(-pow((yNorm - uPokeDir.y * 0.45) / 0.72, 2.0));

          return outP;
        }

        void main() {
          vRestPos = position;

          vec3 displaced = deformHead(position);

          vec3 n = normalize(normal);
          vec3 helper = abs(n.y) < 0.92 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
          vec3 t1 = normalize(cross(helper, n));
          vec3 t2 = normalize(cross(n, t1));

          float eps = 0.015;
          vec3 dt1 = deformHead(position + t1 * eps) - displaced;
          vec3 dt2 = deformHead(position + t2 * eps) - displaced;
          vec3 deformedNormal = normalize(cross(dt1, dt2));
          if (dot(deformedNormal, n) < 0.0) deformedNormal = -deformedNormal;

          vec4 mvPos = modelViewMatrix * vec4(displaced, 1.0);
          vNormalView = normalize(normalMatrix * deformedNormal);
          vViewDir = normalize(-mvPos.xyz);
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColorTop;
        uniform vec3 uColorBase;
        uniform vec3 uColorShadow;
        uniform vec3 uColorDeep;
        uniform vec3 uBounceColor;
        uniform vec3 uRimColor;
        uniform vec3 uBlushColor;
        uniform vec3 uEyeColor;
        uniform vec3 uLightDir;

        uniform int uEyeMode;
        uniform float uBlink;
        uniform float uEyeScale;
        uniform vec2 uEyeOffset;
        uniform float uSpiralAngle;
        uniform float uHappyGlow;

        uniform vec2 uGlassesOffset;
        uniform float uGlassesTilt;
        uniform float uGlassesLift;

        varying vec3 vNormalView;
        varying vec3 vViewDir;
        varying vec3 vRestPos;

        float sdRoundedBox(vec2 p, vec2 b, float r) {
          vec2 q = abs(p) - b + r;
          return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
        }

        float sdSegment(vec2 p, vec2 a, vec2 b) {
          vec2 pa = p - a;
          vec2 ba = b - a;
          float h = clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0);
          return length(pa - ba * h);
        }

        float evalEyeSDF(vec2 facePos) {
          float side = facePos.x < 0.0 ? -1.0 : 1.0;
          vec2 center = vec2(side * 0.445, 0.084) + uEyeOffset;
          vec2 p = (facePos - center) / max(0.7, uEyeScale);

          if (uEyeMode == 0) {
            // Olhos em pílula vertical marcantes
            float halfW = 0.114;
            float halfH = mix(0.205, 0.022, uBlink);
            float rad = min(halfW, halfH);
            return sdRoundedBox(p, vec2(halfW, halfH), rad);
          } else if (uEyeMode == 1) {
            // Olhos felizes em arco (^ ^)
            vec2 ap = p - vec2(0.0, -0.052);
            if (ap.y >= 0.0) {
              return abs(length(ap) - 0.126) - 0.036;
            }
            return min(length(ap - vec2(-0.126, 0.0)), length(ap - vec2(0.126, 0.0))) - 0.036;
          } else if (uEyeMode == 2) {
            // Olhos espremidos (> <)
            vec2 sp = vec2(p.x * side, abs(p.y));
            return sdSegment(sp, vec2(-0.078, 0.0), vec2(0.094, 0.102)) - 0.034;
          } else if (uEyeMode == 3) {
            // Olhos tontos em espiral girando (@ @)
            float ang = uSpiralAngle * side;
            float ca = cos(ang);
            float sa = sin(ang);
            vec2 rp = mat2(ca, -sa, sa, ca) * p;
            float r = length(rp);
            float theta = atan(rp.y, rp.x);
            float turns = 0.074;
            float n = floor((r - turns * theta / 6.2831853) / turns + 0.5);
            float targetR = max(0.0, (n + theta / 6.2831853) * turns);
            float d = abs(r - targetR) - 0.019;
            return max(d, r - 0.148);
          } else {
            // Olhos focados (pílula focada com corte diagonal de sobrancelha!)
            float halfW = 0.114;
            float halfH = mix(0.195, 0.022, uBlink);
            float rad = min(halfW, halfH);
            float dPill = sdRoundedBox(p, vec2(halfW, halfH), rad);
            // Corte diagonal superior voltado para o centro (olhar determinado fofo!)
            float browCut = (p.y - 0.075) - (p.x * side) * 0.42;
            return max(dPill, browCut);
          }
        }


        void main() {
          vec3 N = normalize(vNormalView);
          vec3 V = normalize(vViewDir);
          vec3 L = normalize(uLightDir);

          // 1. Iluminação vinil/argila estilo Numera
          float ndotl = dot(N, L);
          float wrapDiff = clamp((ndotl + 0.64) / 1.64, 0.0, 1.0);
          float facing = clamp(dot(N, V), 0.0, 1.0);
          float heightGrad = smoothstep(-0.98, 1.12, vRestPos.y);

          vec3 col = mix(uColorShadow, uColorBase, smoothstep(0.08, 0.72, wrapDiff));

          float topGlow = heightGrad * smoothstep(0.32, 0.96, wrapDiff);
          col = mix(col, uColorTop, topGlow * 0.44);

          float bottomShade = smoothstep(0.14, -0.88, N.y);
          col = mix(col, uColorShadow, bottomShade * 0.36);

          float bottomBounce = pow(1.0 - facing, 2.1) * smoothstep(-0.15, -0.85, N.y);
          col = mix(col, uBounceColor, bottomBounce * 0.35);

          vec3 H = normalize(L + V);
          float specBroad = pow(max(dot(N, H), 0.0), 16.0);
          float specTight = pow(max(dot(N, H), 0.0), 48.0);
          col += vec3(1.0, 1.0, 1.0) * (specBroad * 0.22 + specTight * 0.14);

          float fresnel = pow(1.0 - facing, 2.35);
          float upperMask = smoothstep(-0.45, 0.72, N.y);
          col = mix(col, uRimColor, fresnel * upperMask * 0.46);
          // 3. Sombra de contato aprimorada dos óculos no rosto
          if (vRestPos.z > 0.12) {
            float ct = cos(-uGlassesTilt);
            float st = sin(-uGlassesTilt);
            vec2 gp = vRestPos.xy - vec2(0.0, 0.105) - uGlassesOffset;
            gp = mat2(ct, -st, st, ct) * gp;

            vec2 shadowShift = vec2(-0.020, 0.054 + uGlassesLift * 0.45);
            vec2 sp = gp + shadowShift;
            vec2 symP = vec2(abs(sp.x), sp.y);

            float dLens = sdRoundedBox(symP - vec2(0.478, -0.024), vec2(0.365, 0.292), 0.170);
            float dRim = abs(dLens) - 0.062;
            float dBridge = sdRoundedBox(sp - vec2(0.0, 0.162), vec2(0.185, 0.056), 0.028);
            float dShadow = min(dRim, dBridge);

            float frontFade = smoothstep(0.12, 0.44, vRestPos.z);
            float liftFade = clamp(1.0 - uGlassesLift * 1.8, 0.25, 1.0);
            float crispShadow = smoothstep(0.052, -0.014, dShadow);
            float softPenumbra = smoothstep(0.145, -0.025, dShadow);

            float shadowMask = (crispShadow * 0.29 + softPenumbra * 0.18) * frontFade * liftFade;
            col = mix(col, uColorDeep, shadowMask);
          }

          // 4. Brilho fofo sutil nas bochechas durante hover
          if (uHappyGlow > 0.01 && vRestPos.z > 0.18) {
            vec2 blushP = vec2(abs(vRestPos.x) - 0.62, vRestPos.y + 0.26);
            float dBlush = length(blushP * vec2(1.0, 1.55));
            float blushMask = smoothstep(0.24, 0.04, dBlush) * smoothstep(0.22, 0.55, vRestPos.z);
            col = mix(col, uBlushColor, blushMask * uHappyGlow * 0.36);
          }

          // 5. Olhos vetoriais SDF (#111318) com anti-aliasing suave nas bordas
          if (vRestPos.z > 0.20) {
            float dEye = evalEyeSDF(vRestPos.xy);
            float aa = max(fwidth(dEye) * 1.4, 0.0055);
            float eyeAlpha = 1.0 - smoothstep(-aa, aa, dEye);
            vec3 eyeCol = uEyeColor + vec3(0.035, 0.045, 0.055) * specBroad;
            col = mix(col, eyeCol, eyeAlpha);
          }


          gl_FragColor = vec4(col, 1.0);
          #include <colorspace_fragment>
        }
      `
    });

    // 3. Matte-black frames with neutral highlights.
    this.blackGlassesMat = new THREE.ShaderMaterial({
      uniforms: {
        uHighlight:   { value: new THREE.Color(0x454545) },
        uBaseWhite:   { value: new THREE.Color(0x101010) },
        uShadowWhite: { value: new THREE.Color(0x060606) },
        uBlueBounce:  { value: new THREE.Color(0x232323) },
        uLightDir:    { value: new THREE.Vector3(-0.26, 0.74, 0.62).normalize() }
      },
      vertexShader: /* glsl */ `
        varying vec3 vNormalView;
        varying vec3 vViewDir;
        void main() {
          vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
          vNormalView = normalize(normalMatrix * normal);
          vViewDir = normalize(-mvPos.xyz);
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uHighlight;
        uniform vec3 uBaseWhite;
        uniform vec3 uShadowWhite;
        uniform vec3 uBlueBounce;
        uniform vec3 uLightDir;

        varying vec3 vNormalView;
        varying vec3 vViewDir;

        void main() {
          vec3 N = normalize(vNormalView);
          vec3 V = normalize(vViewDir);
          vec3 L = normalize(uLightDir);

          float wrap = clamp((dot(N, L) + 0.56) / 1.56, 0.0, 1.0);
          vec3 col = mix(uShadowWhite, uBaseWhite, smoothstep(0.10, 0.76, wrap));

          float backBounce = smoothstep(0.15, -0.85, N.z) * 0.35 + smoothstep(-0.2, -0.9, N.y) * 0.25;
          col = mix(col, uBlueBounce, clamp(backBounce, 0.0, 0.45) * 0.42);

          vec3 H = normalize(L + V);
          float spec = pow(max(dot(N, H), 0.0), 26.0);
          col = mix(col, uHighlight, clamp(spec * 0.85 + smoothstep(0.55, 0.95, N.y) * 0.32, 0.0, 1.0));

          gl_FragColor = vec4(col, 1.0);
          #include <colorspace_fragment>
        }
      `
    });

    // 4. Translucent neutral lenses.
    this.lensMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: {
        uGlintShift: { value: 0.0 }
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uGlintShift;
        varying vec2 vUv;
        void main() {
          float d = (vUv.x * 0.85 - vUv.y) + uGlintShift;
          float diag1 = smoothstep(0.18, 0.0, abs(d + 0.20));
          float diag2 = smoothstep(0.07, 0.0, abs(d - 0.07));
          float topMask = smoothstep(0.12, 0.94, vUv.y);
          float sheen = (diag1 * 0.13 + diag2 * 0.065) * topMask;
          float alpha = 0.065 + sheen;
          gl_FragColor = vec4(0.24, 0.24, 0.24, alpha);
          #include <colorspace_fragment>
        }
      `
    });

    // 5. Estrelinhas douradas (modo tontura)
    this.sparkleMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      uniforms: {
        uOpacity:   { value: 0.0 },
        uColorCore: { value: new THREE.Color(0xffffff) },
        uColorGold: { value: new THREE.Color(0xffd84d) }
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        void main() {
          vUv = uv;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uOpacity;
        uniform vec3 uColorCore;
        uniform vec3 uColorGold;
        varying vec2 vUv;

        void main() {
          vec2 p = vUv * 2.0 - 1.0;
          float ax = abs(p.x);
          float ay = abs(p.y);
          float dStar = pow(ax, 0.58) + pow(ay, 0.58);
          float starShape = smoothstep(0.96, 0.68, dStar);
          float halo = smoothstep(0.95, 0.10, length(p)) * 0.35;
          float mask = clamp(starShape + halo, 0.0, 1.0);
          if (mask < 0.02) discard;

          float core = smoothstep(0.42, 0.0, length(p));
          vec3 col = mix(uColorGold, uColorCore, core * 0.65);
          gl_FragColor = vec4(col, mask * uOpacity);
          #include <colorspace_fragment>
        }
      `
    });
  }

  /**
   * Construtor de malha loft por Transporte Paralelo (óculos e hastes).
   */
  _createLoftGeometry(curve, options = {}) {
    const {
      tubularSegments = 64,
      radialSegments = 24,
      closed = false,
      capEnds = false,
      capStart = capEnds,
      capEnd = capEnds,
      squirclePower = 1.0,
      initialBinormal = new THREE.Vector3(0, 0, 1),
      radiusFn = () => ({ rx: 0.06, ry: 0.06 })
    } = options;

    const points = [];
    const tangents = [];
    const radii = [];
    const startCapSteps = (!closed && capStart) ? 8 : 0;
    const endCapSteps = (!closed && capEnd) ? 8 : 0;

    for (let i = 0; i <= tubularSegments; i++) {
      const u = i / tubularSegments;
      points.push(curve.getPointAt(u));
      tangents.push(curve.getTangentAt(u).normalize());
      radii.push(radiusFn(u));
    }

    if (startCapSteps > 0) {
      const pStart = points[0].clone();
      const tStart = tangents[0].clone();
      const rStart = radii[0];
      const capLenStart = Math.min(rStart.rx, rStart.ry) * 0.85;

      const startPts = [], startTans = [], startRads = [];
      for (let c = startCapSteps; c >= 1; c--) {
        const a = (c / startCapSteps) * (Math.PI * 0.5);
        const scale = Math.max(0.002, Math.cos(a));
        startPts.push(pStart.clone().addScaledVector(tStart, -Math.sin(a) * capLenStart));
        startTans.push(tStart.clone());
        startRads.push({ rx: rStart.rx * scale, ry: rStart.ry * scale });
      }
      points.unshift(...startPts);
      tangents.unshift(...startTans);
      radii.unshift(...startRads);
    }

    if (endCapSteps > 0) {
      const pEnd = points[points.length - 1].clone();
      const tEnd = tangents[points.length - 1].clone();
      const rEnd = radii[radii.length - 1];
      const capLenEnd = Math.min(rEnd.rx, rEnd.ry) * 0.85;

      for (let c = 1; c <= endCapSteps; c++) {
        const a = (c / endCapSteps) * (Math.PI * 0.5);
        const scale = Math.max(0.002, Math.cos(a));
        points.push(pEnd.clone().addScaledVector(tEnd, Math.sin(a) * capLenEnd));
        tangents.push(tEnd.clone());
        radii.push({ rx: rEnd.rx * scale, ry: rEnd.ry * scale });
      }
    }

    const count = points.length;
    const normals = new Array(count);
    const binormals = new Array(count);

    let B = initialBinormal.clone().normalize();
    let T0 = tangents[0];
    if (Math.abs(B.dot(T0)) > 0.95) B.set(0, 1, 0);
    let N = new THREE.Vector3().crossVectors(B, T0).normalize();
    B = new THREE.Vector3().crossVectors(T0, N).normalize();
    normals[0] = N.clone();
    binormals[0] = B.clone();

    const q = new THREE.Quaternion();
    for (let i = 1; i < count; i++) {
      q.setFromUnitVectors(tangents[i - 1], tangents[i]);
      N = normals[i - 1].clone().applyQuaternion(q).normalize();
      N.addScaledVector(tangents[i], -N.dot(tangents[i])).normalize();
      B = new THREE.Vector3().crossVectors(tangents[i], N).normalize();
      normals[i] = N;
      binormals[i] = B;
    }

    if (closed) {
      const endN = normals[count - 1];
      const startN = normals[0];
      let twist = Math.acos(THREE.MathUtils.clamp(startN.dot(endN), -1, 1));
      if (tangents[0].dot(new THREE.Vector3().crossVectors(startN, endN)) > 0) twist = -twist;

      for (let i = 1; i < count; i++) {
        const frac = i / (count - 1);
        const rq = new THREE.Quaternion().setFromAxisAngle(tangents[i], twist * frac);
        normals[i].applyQuaternion(rq).normalize();
        binormals[i].applyQuaternion(rq).normalize();
      }
    }

    const vertices = [];
    const indices = [];
    const spow = (val, p) => Math.sign(val) * Math.pow(Math.abs(val), p);

    for (let i = 0; i < count; i++) {
      const pt = points[i];
      const ni = normals[i];
      const bi = binormals[i];
      const { rx, ry } = radii[i];

      for (let j = 0; j <= radialSegments; j++) {
        const v = (j / radialSegments) * Math.PI * 2;
        const cx = spow(Math.cos(v), squirclePower) * rx;
        const cy = spow(Math.sin(v), squirclePower) * ry;

        vertices.push(
          pt.x + ni.x * cx + bi.x * cy,
          pt.y + ni.y * cx + bi.y * cy,
          pt.z + ni.z * cx + bi.z * cy
        );
      }
    }

    for (let i = 0; i < count - 1; i++) {
      for (let j = 0; j < radialSegments; j++) {
        const a = (radialSegments + 1) * i + j;
        const b = (radialSegments + 1) * (i + 1) + j;
        const c = (radialSegments + 1) * (i + 1) + (j + 1);
        const d = (radialSegments + 1) * i + (j + 1);
        indices.push(a, d, b, b, d, c);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setIndex(indices);
    geo.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    geo.computeVertexNormals();
    return geo;
  }

  /**
   * Construtor de lente 3D curva subdividida em anéis radiais:
   * acompanha exatamente wrapZ(x) em todo o interior (nunca corta cordas retas sobre os olhos!).
   */
  _createCurvedLensGeometry(rimCurve, side, wrapZ) {
    const angularSteps = 72;
    const radialRings = 8;

    const perimeter = [];
    let cx = 0, cy = 0;
    for (let j = 0; j < angularSteps; j++) {
      const p = rimCurve.getPointAt(j / angularSteps);
      perimeter.push(p);
      cx += p.x;
      cy += p.y;
    }
    cx /= angularSteps;
    cy /= angularSteps;

    const vertices = [];
    const uvs = [];
    const indices = [];

    const pushVert = (x, y) => {
      const z = wrapZ(x) + 0.004; // Fica perfeitamente dentro do aro, sempre à frente do rosto!
      vertices.push(x, y, z);
      uvs.push((x * side - 0.12) / 0.78, (y + 0.34) / 0.60);
    };

    // Vértice central (índice 0)
    pushVert(cx, cy);

    // Anéis radiais internos do centro até a borda interna do aro
    for (let r = 1; r <= radialRings; r++) {
      const frac = (r / radialRings) * 0.96;
      for (let j = 0; j < angularSteps; j++) {
        const px = THREE.MathUtils.lerp(cx, perimeter[j].x, frac);
        const py = THREE.MathUtils.lerp(cy, perimeter[j].y, frac);
        pushVert(px, py);
      }
    }

    // Triângulos do leque central
    for (let j = 0; j < angularSteps; j++) {
      const next = (j + 1) % angularSteps;
      indices.push(0, 1 + j, 1 + next);
    }

    // Quads entre anéis consecutivos
    for (let r = 1; r < radialRings; r++) {
      const rowA = 1 + (r - 1) * angularSteps;
      const rowB = 1 + r * angularSteps;
      for (let j = 0; j < angularSteps; j++) {
        const next = (j + 1) % angularSteps;
        indices.push(rowA + j, rowB + j, rowB + next);
        indices.push(rowA + j, rowB + next, rowA + next);
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setIndex(indices);
    geo.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.computeVertexNormals();
    return geo;
  }

  _buildMascot() {
    this.root = new THREE.Group();
    this.scene.add(this.root);

    this.bodyGroup = new THREE.Group();
    this.root.add(this.bodyGroup);

    this._buildHead();
    this._buildGlasses();
    this._buildDizzySparkles();
  }

  /**
   * Cabeça construída sobre IcosahedronGeometry(1, 22) (~10.580 triângulos, 115 segmentos no contorno)
   * + normais analíticas C∞: 100% livre de costuras e de qualquer faceta poligonal visível!
   */
  _buildHead() {
    const geo = new THREE.IcosahedronGeometry(1, 22);
    const pos = geo.attributes.position;
    const normals = new Float32Array(pos.count * 3);
    const v = new THREE.Vector3();
    const outP = new THREE.Vector3();
    const outN = new THREE.Vector3();

    for (let i = 0; i < pos.count; i++) {
      v.fromBufferAttribute(pos, i).normalize();
      this._sculptHeadVertex(v.x, v.y, v.z, outP);
      this._sculptHeadNormal(v.x, v.y, v.z, outN);
      pos.setXYZ(i, outP.x, outP.y, outP.z);
      normals[i * 3] = outN.x;
      normals[i * 3 + 1] = outN.y;
      normals[i * 3 + 2] = outN.z;
    }
    geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));

    this.headMesh = new THREE.Mesh(geo, this.headMat);
    this.bodyGroup.add(this.headMesh);
  }

  _buildGlasses() {
    this.glassesGroup = new THREE.Group();
    this.bodyGroup.add(this.glassesGroup);

    const wrapZ = (x) => 0.885 - 0.275 * x * x;

    const buildRim = (side) => {
      const rawPts = [
        [0.140,  0.192],
        [0.485,  0.254],
        [0.855,  0.200],
        [0.895, -0.022],
        [0.770, -0.280],
        [0.485, -0.335],
        [0.210, -0.252],
        [0.120, -0.010]
      ];

      const pts3D = rawPts.map(([rx, ry]) => {
        const x = rx * side;
        return new THREE.Vector3(x, ry, wrapZ(x));
      });
      if (side < 0) pts3D.reverse();

      const rimCurve = new THREE.CatmullRomCurve3(pts3D, true, 'catmullrom', 0.48);

      const rimGeo = this._createLoftGeometry(rimCurve, {
        tubularSegments: 160,
        radialSegments: 36,
        closed: true,
        squirclePower: 0.58,
        initialBinormal: new THREE.Vector3(0, 0, 1),
        radiusFn: (u) => {
          const p = rimCurve.getPointAt(u);
          const browBoost = THREE.MathUtils.smoothstep(p.y, 0.02, 0.25) * 0.016;
          return {
            rx: 0.068 + browBoost,
            ry: 0.048 + browBoost * 0.35
          };
        }
      });
      this.glassesGroup.add(new THREE.Mesh(rimGeo, this.blackGlassesMat));

      // Lente 3D curva subdividida — zero clipping com a cabeça/olhos!
      const lensGeo = this._createCurvedLensGeometry(rimCurve, side, wrapZ);
      this.glassesGroup.add(new THREE.Mesh(lensGeo, this.lensMat));
    };

    buildRim(1);
    buildRim(-1);

    // Ponte central: termina estritamente DENTRO da parede interna sólida dos aros (x=±0.135)
    // sem tampas laterais para nunca atravessar para dentro das lentes!
    const bridgeCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-0.135, 0.184, wrapZ(-0.135)),
      new THREE.Vector3(-0.065, 0.194, wrapZ(-0.065) + 0.004),
      new THREE.Vector3( 0.000, 0.197, wrapZ( 0.000) + 0.006),
      new THREE.Vector3( 0.065, 0.194, wrapZ( 0.065) + 0.004),
      new THREE.Vector3( 0.135, 0.184, wrapZ( 0.135))
    ]);
    const bridgeGeo = this._createLoftGeometry(bridgeCurve, {
      tubularSegments: 48,
      radialSegments: 32,
      closed: false,
      capStart: false,
      capEnd: false,
      squirclePower: 0.60,
      initialBinormal: new THREE.Vector3(0, 0, 1),
      radiusFn: () => ({ rx: 0.052, ry: 0.043 })
    });
    this.glassesGroup.add(new THREE.Mesh(bridgeGeo, this.blackGlassesMat));

    // Hastes laterais: nascem na borda EXTERNA do aro (side * 0.905) sem tampa inicial,
    // garantindo zero penetração no interior das lentes!
    const buildTempleArm = (side) => {
      const armCurve = new THREE.CatmullRomCurve3([
        new THREE.Vector3(side * 0.905, 0.168, wrapZ(0.895) - 0.010),
        new THREE.Vector3(side * 1.020, 0.144,  0.44),
        new THREE.Vector3(side * 1.098, 0.076,  0.05),
        new THREE.Vector3(side * 1.092, -0.045, -0.30),
        new THREE.Vector3(side * 1.012, -0.200, -0.50)
      ]);
      const armGeo = this._createLoftGeometry(armCurve, {
        tubularSegments: 76,
        radialSegments: 32,
        closed: false,
        capStart: false,
        capEnd: true,
        squirclePower: 0.64,
        initialBinormal: new THREE.Vector3(0, 1, 0),
        radiusFn: (u) => ({
          rx: THREE.MathUtils.lerp(0.040, 0.034, u),
          ry: THREE.MathUtils.lerp(0.056, 0.050, u)
        })
      });
      this.glassesGroup.add(new THREE.Mesh(armGeo, this.blackGlassesMat));
    };

    buildTempleArm(1);
    buildTempleArm(-1);
  }

  _buildDizzySparkles() {
    this.sparkleGroup = new THREE.Group();
    this.bodyGroup.add(this.sparkleGroup);
    this.sparkles = [];

    const sparkleGeo = new THREE.PlaneGeometry(0.28, 0.28);
    const count = 5;
    for (let i = 0; i < count; i++) {
      const mesh = new THREE.Mesh(sparkleGeo, this.sparkleMat);
      mesh.userData = {
        angleOffset: (i / count) * Math.PI * 2,
        radius: 0.72 + (i % 2) * 0.14,
        yBase: 0.44 + (i % 3) * 0.08,
        scaleBase: 0.78 + (i % 3) * 0.26
      };
      this.sparkleGroup.add(mesh);
      this.sparkles.push(mesh);
    }
  }

  _setEyeMode(modeIndex) {
    this.headMat.uniforms.uEyeMode.value = modeIndex;
  }

  /**
   * Bloqueia qualquer cancelamento enquanto uma animação especial estiver em andamento.
   */
  isSpecialActive() {
    return this.state === 'dizzy' || this.state === 'recover';
  }

  /**
   * Cutucada elástica. Três cliques rápidos ativam a tontura (@ @).
   */
  triggerPoke(dirX = 0, dirY = 0.25) {
    if (this.isSpecialActive()) return;

    const now = performance.now();
    this.pokeTimestamps = this.pokeTimestamps.filter((ts) => now - ts < 1500);
    this.pokeTimestamps.push(now);

    if (this.pokeTimestamps.length >= 3) {
      this.pokeTimestamps = [];
      this.triggerDizzy();
      return;
    }

    this.squashVel = -2.85;
    this.jiggleVel = 5.8;
    this.hopVel = 1.45;

    this.pokeDir.set(THREE.MathUtils.clamp(dirX, -1, 1), THREE.MathUtils.clamp(dirY, -1, 1));
    this.pokeAmtVel = 7.2;

    this.glassesYVel = 1.45;
    this.glassesTiltVel = (dirX >= 0 ? -1 : 1) * 2.1;
    this.glassesPopZVel = 0.75;

    this.state = 'squish';
    this.stateTimer = 0.48;
    this._setEyeMode(2);
    this.onOpenChat();
  }

  triggerDizzy() {
    if (this.isSpecialActive()) return;
    this.isPointerDown = false;
    this.pokeTimestamps = [];

    this.state = 'dizzy';
    this.stateTimer = 2.10;
    this._setEyeMode(3);

    this.squashVel = -2.6;
    this.jiggleVel = 9.0;
    this.hopVel = 1.5;
    this.glassesYVel = 1.85;
    this.glassesTiltVel = 3.1;
    this.glassesPopZVel = 0.9;
  }

  toggleSidePreview() {
    this.sidePreviewIdx = (this.sidePreviewIdx + 1) % this.sidePreviewAngles.length;
    this.sidePreviewAngle = this.sidePreviewAngles[this.sidePreviewIdx];
    return this.sidePreviewIdx;
  }

  resize() {
    const w = this.container.clientWidth || 165;
    const h = this.container.clientHeight || 165;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    if (this.reducedMotion) this.renderer.render(this.scene,this.camera);
  }

  _updatePointerNDC(e) {
    const rect = this.container.getBoundingClientRect();
    this.pointerNDC.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointerNDC.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  }

  _bindEvents() {
    const options = { signal:this.events.signal };
    window.addEventListener('pointermove', (e) => {
      this.mouseGlobal.x = (e.clientX / window.innerWidth) * 2 - 1;
      this.mouseGlobal.y = -(e.clientY / window.innerHeight) * 2 + 1;
      this._updatePointerNDC(e);
    }, options);

    this.container.addEventListener('pointerdown', (e) => {
      // Não interrompe nem cancela nenhuma animação especial em andamento!
      if (this.isSpecialActive()) return;

      this._updatePointerNDC(e);
      this.raycaster.setFromCamera(this.pointerNDC, this.camera);
      const hits = this.raycaster.intersectObject(this.headMesh);
      if (hits.length === 0) return;

      const localHit = this.headMesh.worldToLocal(hits[0].point.clone());
      this.pokeDir.set(
        THREE.MathUtils.clamp(localHit.x / this.headRx, -1, 1),
        THREE.MathUtils.clamp(localHit.y / this.headRy, -1, 1)
      );

      this.isPointerDown = true;
      this.pressHoldTime = 0;

      this.state = 'press';
      this._setEyeMode(2);
      this.squashVel = Math.min(this.squashVel, -2.4);
      this.glassesYVel = -0.6;
      this.glassesTiltVel = -this.pokeDir.x * 1.4;
    }, options);

    const handleRelease = () => {
      if (!this.isPointerDown) return;
      this.isPointerDown = false;
      if (this.isSpecialActive()) return;

      if (this.state === 'press') {
        if (this.pressHoldTime > 0.22) {
          this.squashVel = 4.4;
          this.jiggleVel = 9.5;
          this.hopVel = 2.3;
          this.glassesYVel = 2.0;
          this.glassesTiltVel = (Math.random() > 0.5 ? 1 : -1) * 1.8;
          this.glassesPopZVel = 0.8;

          this.state = 'squish';
          this.stateTimer = 0.34;
          this.onOpenChat();
        } else {
          this.triggerPoke(this.pokeDir.x, this.pokeDir.y);
        }
      }
    };

    window.addEventListener('pointerup', handleRelease, options);
    window.addEventListener('pointercancel', handleRelease, options);
  }

  dispose() {
    this.events.abort();
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
    this.scene.traverse(object => {
      object.geometry?.dispose();
      object.material?.dispose();
    });
    this.renderer.dispose();
  }

  _animate() {
    if (!this.reducedMotion) this.frame = requestAnimationFrame(() => this._animate());

    const now = performance.now();
    const dt = Math.min((now - this.lastFrameTime) * 0.001, 0.05);
    this.lastFrameTime = now;
    this.elapsed += dt;
    const t = this.elapsed;

    // 1. Detecção de hover estável (com histerese na esfera de repouso e cooldown de pulo — nunca voa!)
    this.hoverHopCooldown = Math.max(0, this.hoverHopCooldown - dt);
    this.raycaster.setFromCamera(this.pointerNDC, this.camera);
    const hitsHead = this.raycaster.intersectObject(this.headMesh).length > 0;
    const hoveredNow = hitsHead || (this.isHovered && this.raycaster.ray.intersectsSphere(this.restHoverSphere));
    this.container.style.cursor = this.isPointerDown ? 'grabbing' : (hoveredNow && !this.isSpecialActive() ? 'pointer' : 'default');

    if (hoveredNow && !this.isHovered && this.state === 'idle') {
      this.state = 'hover';
      this._setEyeMode(1);
      if (this.hoverHopCooldown <= 0 && this.hopY < 0.09) {
        this.hoverHopCooldown = 0.65;
        const headroom = Math.max(0, 1.0 - Math.max(0, this.hopY) / 0.22);
        this.hopVel = Math.max(this.hopVel, 1.85 * headroom);
        this.squashVel = Math.max(this.squashVel, 1.75);
        this.glassesYVel = 1.05;
      }
    } else if (!hoveredNow && this.isHovered && this.state === 'hover') {
      this.state = 'idle';
      this._setEyeMode(0);
    }
    this.isHovered = hoveredNow;

    // 2. Máquina de estados e metas físicas
    let targetSquash = 0;
    let targetPokeAmt = 0;
    let targetEyeScale = 1.0;
    let targetHappyGlow = this.state === 'hover' ? 1.0 : 0.0;

    if (this.state === 'press') {
      this.pressHoldTime += dt;
      const holdDepth = Math.min(1.0, this.pressHoldTime / 0.26);
      targetSquash = -0.17 - holdDepth * 0.04;
      targetPokeAmt = 0.72;
      targetEyeScale = 0.94;
    } else if (this.state === 'hover') {
      targetSquash = 0.022 + Math.sin(t * 5.2) * 0.010;
      targetEyeScale = 1.05;
    } else if (this.state === 'squish') {
      this.stateTimer -= dt;
      if (this.stateTimer <= 0) {
        this.state = this.isHovered ? 'hover' : 'idle';
        this._setEyeMode(this.isHovered ? 1 : 0);
      }
    } else if (this.state === 'dizzy') {
      this.stateTimer -= dt;
      this.spiralAngle += 10.5 * dt;
      this.headMat.uniforms.uSpiralAngle.value = this.spiralAngle;
      if (this.stateTimer <= 0) {
        this.state = 'recover';
        this.stateTimer = 0.36;
        this.squashVel = 2.4;
        this._setEyeMode(0);
      }
    } else if (this.state === 'recover') {
      this.stateTimer -= dt;
      if (this.stateTimer <= 0) {
        this.state = this.isHovered ? 'hover' : 'idle';
        this._setEyeMode(this.isHovered ? 1 : 0);
      }

    }

    // 3. Física de molas suaves (compactação mochi + jiggle)
    const squashStiff = this.state === 'press' ? 160 : 210;
    const squashDamp = this.state === 'press' ? 16 : 11.5;
    this.squashVel += (targetSquash - this.squash) * squashStiff * dt;
    this.squashVel *= Math.exp(-squashDamp * dt);
    this.squash = THREE.MathUtils.clamp(this.squash + this.squashVel * dt, -0.25, 0.20);

    this.jiggleVel += -240 * this.jiggle * dt;
    this.jiggleVel *= Math.exp(-7.8 * dt);
    this.jiggle += this.jiggleVel * dt;


    this.pokeAmtVel += (targetPokeAmt - this.pokeAmt) * 145 * dt;
    this.pokeAmtVel *= Math.exp(-11.5 * dt);
    this.pokeAmt = THREE.MathUtils.clamp(this.pokeAmt + this.pokeAmtVel * dt, 0, 1.35);

    const breathe = Math.sin(t * 2.35) * 0.018;

    // 4. Flutuação + pulo com teto físico seguro (nunca acumula altura nem voa fora da tela!)
    this.hopVel += -28 * this.hopY * dt;
    this.hopVel *= Math.exp(-7.8 * dt);
    this.hopY += this.hopVel * dt;
    if (this.hopY > 0.24) {
      this.hopY = 0.24;
      if (this.hopVel > 0) this.hopVel = 0;
    } else if (this.hopY < -0.14) {
      this.hopY = -0.14;
      if (this.hopVel < 0) this.hopVel = 0;
    }

    const idleBob = Math.sin(t * 2.15) * 0.048;
    const pressSink = this.state === 'press' ? -0.05 : 0;
    const totalY = idleBob + this.hopY + pressSink;
    this.root.position.y = totalY;

    // 5. Rastreamento suave do cursor + posturas especiais
    this.smoothLook.lerp(this.mouseGlobal, 1 - Math.exp(-8.5 * dt));

    const lookInfluence = 1.0;

    const curiosityX = THREE.MathUtils.clamp(this.smoothLook.x * 0.06 * lookInfluence, -0.07, 0.07);
    this.root.position.x = THREE.MathUtils.lerp(this.root.position.x, curiosityX, 1 - Math.exp(-6 * dt));

    const dizzyWeight = this.state === 'dizzy' ? Math.min(1.0, this.stateTimer * 0.85) : 0;
    const dizzyWobbleY = this.state === 'dizzy' ? Math.sin(t * 14.0) * 0.24 * dizzyWeight : 0;
    const dizzyWobbleX = this.state === 'dizzy' ? Math.cos(t * 10.5) * 0.12 * dizzyWeight : 0;
    const dizzyRollZ = this.state === 'dizzy' ? Math.sin(t * 7.2) * 0.16 * dizzyWeight : 0;

    const recoverShake = this.state === 'recover'
      ? Math.sin(this.stateTimer * 52.0) * 0.22 * (this.stateTimer / 0.36)
      : 0;

    const idleTiltZ = Math.sin(t * 1.45) * 0.025;
    const pressTiltZ = this.state === 'press' ? -this.pokeDir.x * 0.11 : 0;
    const hoverTiltZ = this.state === 'hover' ? Math.sin(t * 4.4) * 0.045 : 0;

    const targetRotY = this.sidePreviewAngle +
                       THREE.MathUtils.clamp(this.smoothLook.x * 0.35, -0.38, 0.38) * lookInfluence +
                       dizzyWobbleY + recoverShake;
    const targetRotX = THREE.MathUtils.clamp(-this.smoothLook.y * 0.22, -0.24, 0.24) * lookInfluence +
                       dizzyWobbleX + (this.state === 'press' ? 0.08 : 0);
    const targetRotZ = idleTiltZ + pressTiltZ + hoverTiltZ + dizzyRollZ + recoverShake * 0.45;

    const rotSmooth = 1 - Math.exp(-10.5 * dt);
    this.bodyGroup.rotation.y = THREE.MathUtils.lerp(this.bodyGroup.rotation.y, targetRotY, rotSmooth);
    this.bodyGroup.rotation.x = THREE.MathUtils.lerp(this.bodyGroup.rotation.x, targetRotX, rotSmooth);
    this.bodyGroup.rotation.z = THREE.MathUtils.lerp(this.bodyGroup.rotation.z, targetRotZ, rotSmooth);

    // 6. Uniforms soft-body e expressão da cabeça
    const uHead = this.headMat.uniforms;
    uHead.uSquash.value = this.squash;
    uHead.uJiggle.value = this.jiggle;
    uHead.uBreathe.value = breathe;
    uHead.uPokeDir.value.copy(this.pokeDir);
    uHead.uPokeAmt.value = this.pokeAmt;

    this.happyGlow = THREE.MathUtils.lerp(this.happyGlow, targetHappyGlow, 1 - Math.exp(-8.0 * dt));
    uHead.uHappyGlow.value = this.happyGlow;
    uHead.uEyeScale.value = THREE.MathUtils.lerp(uHead.uEyeScale.value, targetEyeScale, 1 - Math.exp(-12.0 * dt));

    // 7. Olhos SDF + piscar natural
    let eyeOffsetX = THREE.MathUtils.clamp(this.smoothLook.x * 0.072, -0.082, 0.082) * lookInfluence;
    let eyeOffsetY = THREE.MathUtils.clamp(this.smoothLook.y * 0.056, -0.065, 0.065) * lookInfluence;
    uHead.uEyeOffset.value.set(eyeOffsetX, eyeOffsetY);

    this.blinkTimer -= dt;
    if (this.blinkTimer <= 0 && this.state === 'idle') {
      this.blinkPhase = 1.0;
      if (!this.pendingDoubleBlink && Math.random() < 0.24) {
        this.pendingDoubleBlink = true;
        this.blinkTimer = 0.20;
      } else {
        this.pendingDoubleBlink = false;
        this.blinkTimer = 2.6 + Math.random() * 3.0;
      }
    }
    let blinkVal = 0;
    if (this.blinkPhase > 0) {
      this.blinkPhase = Math.max(0, this.blinkPhase - dt * 8.2);
      blinkVal = Math.sin(this.blinkPhase * Math.PI);
    }
    uHead.uBlink.value = blinkVal;

    // 9. Micro-física elástica dos óculos
    const targetGlassesTilt = this.state === 'dizzy'
      ? Math.sin(t * 9.5) * 0.11 * dizzyWeight
      : 0;
    const targetGlassesY = this.state === 'dizzy'
      ? (0.045 + Math.abs(Math.sin(t * 7.0)) * 0.035) * dizzyWeight
      : 0;

    this.glassesYVel += (targetGlassesY - this.glassesY) * 185 * dt;
    this.glassesYVel *= Math.exp(-9.5 * dt);
    this.glassesY += this.glassesYVel * dt;

    this.glassesTiltVel += (targetGlassesTilt - this.glassesTilt) * 160 * dt;
    this.glassesTiltVel *= Math.exp(-8.5 * dt);
    this.glassesTilt += this.glassesTiltVel * dt;

    this.glassesPopZVel += -170 * this.glassesPopZ * dt;
    this.glassesPopZVel *= Math.exp(-10.5 * dt);
    this.glassesPopZ += this.glassesPopZVel * dt;

    const faceCenterDeformed = this._evalHeadDeformCPU(
      new THREE.Vector3(0, this.faceOffsetY, this.headRz),
      this.squash, this.jiggle, breathe, this.pokeDir, this.pokeAmt
    );
    const syCur = Math.max(0.72, 1.0 + this.squash);
    const gScaleX = 1.0 / Math.sqrt(syCur);
    const gScaleY = THREE.MathUtils.lerp(1.0, syCur, 0.56);

    const gParallaxX = eyeOffsetX * 0.30;
    const gParallaxY = eyeOffsetY * 0.26;

    this.glassesGroup.position.set(
      faceCenterDeformed.x + gParallaxX,
      faceCenterDeformed.y + gParallaxY + this.glassesY,
      (faceCenterDeformed.z - this.headRz) + this.glassesPopZ
    );
    this.glassesGroup.rotation.z = this.glassesTilt;
    this.glassesGroup.scale.set(
      THREE.MathUtils.lerp(1.0, gScaleX, 0.78),
      gScaleY,
      THREE.MathUtils.lerp(1.0, gScaleX, 0.52)
    );

    uHead.uGlassesOffset.value.set(gParallaxX, gParallaxY + this.glassesY);
    uHead.uGlassesTilt.value = this.glassesTilt;
    uHead.uGlassesLift.value = Math.max(0, this.glassesY + this.glassesPopZ * 0.5);
    this.lensMat.uniforms.uGlintShift.value = -this.bodyGroup.rotation.y * 0.55;

    // 10. Sparkles / estrelinhas orbitando no modo tontura
    const targetDizzyAlpha = this.state === 'dizzy' ? 1.0 : 0.0;
    this.dizzyAlpha = THREE.MathUtils.lerp(this.dizzyAlpha, targetDizzyAlpha, 1 - Math.exp(-9.0 * dt));
    this.sparkleMat.uniforms.uOpacity.value = this.dizzyAlpha;
    this.sparkleGroup.visible = this.dizzyAlpha > 0.01;

    if (this.sparkleGroup.visible) {
      for (let i = 0; i < this.sparkles.length; i++) {
        const sp = this.sparkles[i];
        const d = sp.userData;
        const ang = t * 3.8 + d.angleOffset;
        sp.position.set(
          Math.cos(ang) * d.radius,
          d.yBase + faceCenterDeformed.y + Math.sin(t * 6.5 + i * 1.3) * 0.07,
          0.72 + Math.sin(ang) * 0.26
        );
        const pulse = d.scaleBase * (0.78 + 0.32 * Math.sin(t * 9.0 + i * 2.1));
        sp.scale.setScalar(pulse * (0.6 + 0.4 * this.dizzyAlpha));
        sp.rotation.z = Math.sin(t * 4.5 + i) * 0.35;
      }
    }

    this.renderer.render(this.scene, this.camera);
  }
}
