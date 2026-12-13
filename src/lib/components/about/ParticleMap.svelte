<script>
  import { onMount, onDestroy } from "svelte";
  import { BP_MD } from "$lib/breakpoints";

  let {
    ambientMovement = 0.06,
    numParticles = 6000,
    spreadScale = .8,
    cursorSize = 5.0,
    pointSize = 12.0,
    pulse = false,
    nycColorTop = "#00D2FF",
    nycColorBottom = "#0066FF",
    amsColorTop = "#FFB347",
    amsColorBottom = "#FF6B35",
    city = "nyc",
    nycLocationX = 0.01,
    nycLocationY = -0.04,
    amsLocationX = -0.09,
    amsLocationY = 0.06,
    hasStroke = false,
    scrollFade = false, // NEW: spread + fade particles on window scroll
    scrollFadeDistance = 0.9, // portion of a viewport to fully fade over — lower = fades faster
    scrollSpread = 300.0, // how far particles fly apart on scroll — higher = particles fly farther apart
  } = $props();

  let THREE;

  let viewportWidth = $state(
    typeof window !== "undefined" ? window.innerWidth : 1024,
  );

  // Location marker — kept consistent at 180 across breakpoints. (Mobile used
  // to be 360, but that's disproportionately large next to the smaller mobile
  // particles, and the half-height mobile canvas already enlarges the framing.)
  const markerSize = 240.0;

  // City particles render ~50% smaller on mobile.
  let effectivePointSize = $derived(
    viewportWidth < BP_MD ? pointSize * 0.5 : pointSize,
  );

  // Rendered canvas height: half the window on mobile, full height otherwise.
  // Keep in sync with the .particle-map-container height in the styles below.
  const viewHeight = () =>
    window.innerWidth < BP_MD ? window.innerHeight * 0.5 : window.innerHeight;

  let movementDistance = $derived(
    typeof ambientMovement === "boolean"
      ? ambientMovement
        ? 0.08
        : 0.0
      : typeof ambientMovement === "number"
        ? ambientMovement
        : 0.08,
  );

  let container;
  let animationFrameId;
  let scene,
    camera,
    renderer,
    particlesMaterial,
    particlesGeometry,
    particlesMesh;
  let locationMesh, locationMaterial; // NEW: tracking the location marker

  let mouseWorld;
  let targetMouseWorld;
  let prevMouseWorld;
  let mouseVelocity;
  let raycaster;
  let mouse;
  let plane;

  // --- City switch timing (Material 3 motion) ---
  // NYC <-> AMS morph runs on M3 "standard" easing. The marker starts a beat
  // later and runs longer, so it lands after the particles.
  const SWITCH_DURATION = 700; // ms for the particles (M3 extra-long1)
  const SWITCH_MARKER_DELAY = 100; // ms before the marker starts moving
  const SWITCH_MARKER_DURATION = 850; // ms for the marker's arc
  // M3 standard — for elements that move between two on-screen positions
  const STANDARD = [0.2, 0.0, 0.0, 1.0];

  // A time-based tween that can be retargeted mid-flight: it restarts from
  // wherever it currently is, so interrupting a switch never jumps.
  function createTween(duration, delay = 0) {
    return { from: 0, to: 0, start: 0, duration, delay, value: 0 };
  }
  function retarget(tw, to, now) {
    tw.from = tw.value;
    tw.to = to;
    tw.start = now;
  }
  function snap(tw, to) {
    tw.from = tw.to = tw.value = to;
  }
  function stepTween(tw, now) {
    const t = Math.min(
      Math.max((now - tw.start - tw.delay) / tw.duration, 0),
      1,
    );
    tw.value = tw.from + (tw.to - tw.from) * cubicBezier(STANDARD, t);
    return tw.value;
  }

  const particleSwitch = createTween(SWITCH_DURATION);
  const markerSwitch = createTween(SWITCH_MARKER_DURATION, SWITCH_MARKER_DELAY);
  let switchReady = false; // first city is shown without animating

  function setCityTarget(to) {
    if (!switchReady) {
      snap(particleSwitch, to);
      snap(markerSwitch, to);
      return;
    }
    if (to === particleSwitch.to) return;
    const now = performance.now();
    retarget(particleSwitch, to, now);
    retarget(markerSwitch, to, now);
  }

  // --- Intro timing (Material 3 motion) ---
  // Every particle flies in on M3 "emphasized decelerate" for INTRO_DURATION,
  // starting in a wave that radiates out from the location marker over
  // INTRO_STAGGER. The marker then scales/fades in last.
  const INTRO_DURATION = 1000; // ms per particle (M3 extra-long4)
  const INTRO_STAGGER = 600; // ms from first to last particle start
  const INTRO_STAGGER_JITTER = 0.15; // 0 = perfect ring wave, higher = looser
  const INTRO_FADE = 200; // ms linear opacity fade at the start of each flight
  const INTRO_DIST_MIN = 40.0; // world units a particle starts out from its spot
  const INTRO_DIST_MAX = 80.0;
  const MARKER_INTRO_DELAY = INTRO_STAGGER + INTRO_DURATION * 0.7; // ms — once particles have visually settled
  const MARKER_INTRO_DURATION = 300; // ms (M3 medium2)
  const MARKER_INTRO_SCALE = 0.4; // marker grows from this scale to 1
  // M3 emphasized decelerate — for elements entering the screen
  const EMPHASIZED_DECELERATE = [0.05, 0.7, 0.1, 1.0];

  let introStart = null; // performance.now() when the intro begins
  let markerPulseTime = 0.0; // pulse clock starts only once the marker is in

  // CSS-style cubic-bezier(x1, y1, x2, y2) evaluated at progress x (0–1).
  // Bisection on the x curve, then evaluate y. Mirrors bezierEase() in GLSL.
  function cubicBezier([x1, y1, x2, y2], x) {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    const bez = (a, b, t) =>
      3 * a * (1 - t) * (1 - t) * t + 3 * b * (1 - t) * t * t + t * t * t;
    let lo = 0;
    let hi = 1;
    let t = x;
    for (let i = 0; i < 16; i++) {
      t = (lo + hi) / 2;
      if (bez(x1, x2, t) < x) lo = t;
      else hi = t;
    }
    return bez(y1, y2, t);
  }

  // NEW: scroll-driven spread/fade (0 = top of page, 1 = scrolled away)
  let currentScroll = 0.0;
  let targetScroll = 0.0;
  let scrollVelocity = 0.0;
  // Roughly how long (seconds) the scroll fade takes to catch up with the
  // page. A critically damped spring follows the scroll, so it eases in and
  // out instead of snapping. Higher = smoother and laggier.
  const SCROLL_SMOOTH_TIME = 0.35;
  let lastFrameTime = null;

  // Critically damped spring toward `target` (frame-rate independent).
  // Returns [value, velocity].
  function smoothDamp(current, target, velocity, smoothTime, dt) {
    const omega = 2 / smoothTime;
    const x = omega * dt;
    const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
    const change = current - target;
    const temp = (velocity + omega * change) * dt;
    const newVelocity = (velocity - omega * temp) * exp;
    let value = target + (change + temp) * exp;
    // Don't overshoot past the target
    if ((target - current > 0) === (value > target)) {
      return [target, 0];
    }
    return [value, newVelocity];
  }

  let maxAspect = 1.0;

  const vertexShader = `
    uniform float uTime;
    uniform vec2 uMouse;
    uniform vec2 uMouseVelocity;
    uniform float uPointSize;
    uniform float uAmbientMovement;
    uniform float uCursorSize;
    uniform float uMapHeight;
    uniform float uTransition;
    uniform float uIntroTime;     // ms since the intro started
    uniform float uIntroDuration; // ms per particle flight
    uniform float uIntroStagger;  // ms spread of start times
    uniform float uIntroJitter;   // randomness mixed into the wave stagger
    uniform float uIntroFade;     // ms opacity fade at flight start
    uniform vec2  uIntroDist;     // (min, max) start distance in world units
    uniform vec2  uIntroOrigin;   // wave origin (the location marker)
    uniform float uIntroMaxDist;  // farthest particle from the origin
    uniform vec4  uIntroEase;     // cubic-bezier control points
    uniform float uScroll;        // NEW: 0 = at top, 1 = scrolled away
    uniform float uScrollSpread;  // NEW: max outward distance on scroll

    attribute vec2 aRandomOffset;
    attribute vec3 aPosition2;
    
    varying float vPulseOffset;
    varying float vGradientT;
    varying float vIntroAlpha; // NEW

    // CSS-style cubic-bezier easing: solve x(t) = x by bisection, return y(t).
    float bezierComp(float a, float b, float t) {
        float mt = 1.0 - t;
        return 3.0 * a * mt * mt * t + 3.0 * b * mt * t * t + t * t * t;
    }
    float bezierEase(vec4 cp, float x) {
        if (x <= 0.0) return 0.0;
        if (x >= 1.0) return 1.0;
        float lo = 0.0;
        float hi = 1.0;
        float t = x;
        for (int i = 0; i < 16; i++) {
            t = 0.5 * (lo + hi);
            if (bezierComp(cp.x, cp.z, t) < x) lo = t; else hi = t;
        }
        return bezierComp(cp.y, cp.w, t);
    }

    void main() {
        vPulseOffset = aRandomOffset.x;
        
        vec3 pos1 = position;
        vec3 pos2 = aPosition2;
        
        if (uAmbientMovement > 0.0) {
            vec2 mov = vec2(
                sin(uTime * 1.5 + aRandomOffset.x) * uAmbientMovement,
                cos(uTime * 1.5 + aRandomOffset.y) * uAmbientMovement
            );
            pos1.xy += mov;
            pos2.xy += mov;
        }
        
        vec3 pos = mix(pos1, pos2, uTransition); // uTransition is pre-eased (M3 standard)
        
        // --- Intro: wave-staggered fly-in (Material 3 emphasized decelerate) ---
        // Start time grows with distance from the marker, so the map builds
        // outward in a wave; a little per-particle jitter keeps it organic.
        float wave = clamp(length(pos.xy - uIntroOrigin) / uIntroMaxDist, 0.0, 1.0);
        float jitter = fract(aRandomOffset.y * 34.56);
        float startMs = mix(wave, jitter, uIntroJitter) * uIntroStagger;
        float localMs = uIntroTime - startMs;

        float pIntro = clamp(localMs / uIntroDuration, 0.0, 1.0);
        float introForce = 1.0 - bezierEase(uIntroEase, pIntro);

        // 360-degree radial spread (both X and Y axes)
        float angle = fract(aRandomOffset.x * 78.91) * 6.283185; // 0 to 2*PI

        // Start close enough that the fast opening of the curve is on screen
        float spreadDist = mix(uIntroDist.x, uIntroDist.y, fract(aRandomOffset.y * 12.34));

        // Displace outward radially
        pos.x += cos(angle) * introForce * spreadDist;
        pos.y += sin(angle) * introForce * spreadDist;

        // Quick linear fade-in at the start of each particle's flight
        vIntroAlpha = clamp(localMs / uIntroFade, 0.0, 1.0);
        // -------------------------------------

        // --- NEW: Scroll Spread + Fade ---
        // Push each particle outward radially (reusing the intro angle) and
        // fade it out as the page scrolls down.
        float scrollT = smoothstep(0.0, 1.0, uScroll);
        // per-particle distance, scaled by uScrollSpread (range ~0.4x – 1.0x)
        float scrollDist = scrollT * uScrollSpread * (0.4 + 0.6 * fract(aRandomOffset.y * 56.78));
        pos.x += cos(angle) * scrollDist;
        pos.y += sin(angle) * scrollDist;
        vIntroAlpha *= (1.0 - scrollT);
        // ---------------------------------

        // Calculate linear gradient from top to bottom
        vGradientT = (pos.y / uMapHeight) + 0.5;
        vGradientT = smoothstep(0.0, 1.0, vGradientT); 
        
        vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
        gl_Position = projectionMatrix * mvPosition;
        gl_PointSize = floor(uPointSize * (30.0 / -mvPosition.z) + 0.5);
    }
  `;

  const fragmentShader = `
    uniform vec3 uNycTop;
    uniform vec3 uNycBottom;
    uniform vec3 uAmsTop;
    uniform vec3 uAmsBottom;
    uniform float uTransition;
    uniform float uTime;
    uniform float uPulse;
    
    varying float vPulseOffset;
    varying float vGradientT;
    varying float vIntroAlpha; // NEW
    
    void main() {
        vec2 cxy = 2.0 * gl_PointCoord - 1.0;
        float r = length(cxy);
        if (r > 1.0) discard;

        // Solid disc: full coverage inside, ~1px anti-aliased rim so the
        // edge stays crisp without going jagged.
        float edge = fwidth(r);
        float coverage = 1.0 - smoothstep(1.0 - edge, 1.0, r);

        vec3 nycColor = mix(uNycBottom, uNycTop, vGradientT);
        vec3 amsColor = mix(uAmsBottom, uAmsTop, vGradientT);
        vec3 linearColor = mix(nycColor, amsColor, uTransition);
        vec3 color = pow(linearColor, vec3(1.0 / 2.2));

        float brightness = uPulse > 0.5
          ? 0.2 + 0.8 * (0.5 + 0.5 * sin(uTime * 1.8 + vPulseOffset))
          : 1.0;

        // Multiply final alpha by the intro transition alpha
        float alpha = coverage * 0.85 * vIntroAlpha;
        gl_FragColor = vec4(color * brightness, alpha);
    }
  `;

  async function loadMapData(url) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.src = url;
      img.onload = () => {
        const canvas = document.createElement("canvas");
        const w = img.width;
        const h = img.height;
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0);
        const imgData = ctx.getImageData(0, 0, w, h).data;
        const valid = [];
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const idx = (y * w + x) * 4;
            if (imgData[idx] < 128) {
              valid.push({ x: x / w - 0.5, y: -(y / h - 0.5) });
            }
          }
        }
        resolve({ validPixels: valid, aspect: h / w });
      };
      img.onerror = reject;
    });
  }

  function buildParticleArrays(pixels, n, spread, aspect) {
    const positions = new Float32Array(n * 3);
    const randomOffsets = new Float32Array(n * 2);
    const mapW = 30;
    const mapH = 30 * aspect;

    for (let i = 0; i < n; i++) {
      const baseP =
        pixels.length > 0
          ? pixels[Math.floor(Math.random() * pixels.length)]
          : { x: Math.random() - 0.5, y: Math.random() - 0.5 };

      const jitterX = (Math.random() - 0.5) * spread * 0.005;
      const jitterY = (Math.random() - 0.5) * spread * 0.005;

      positions[i * 3] = (baseP.x + jitterX) * mapW;
      positions[i * 3 + 1] = (baseP.y + jitterY) * mapH;
      positions[i * 3 + 2] = 0;

      randomOffsets[i * 2] = Math.random() * 100;
      randomOffsets[i * 2 + 1] = Math.random() * 100;
    }

    return { positions, randomOffsets };
  }

  onMount(async () => {
    THREE = await import("https://esm.sh/three@0.158.0");

    mouseWorld = new THREE.Vector2(9999, 9999);
    targetMouseWorld = new THREE.Vector2(9999, 9999);
    prevMouseWorld = new THREE.Vector2(9999, 9999);
    mouseVelocity = new THREE.Vector2(0, 0);
    raycaster = new THREE.Raycaster();
    mouse = new THREE.Vector2(-9999, -9999);

    let nycData, amsData;
    try {
      nycData = await loadMapData("/images/city-nyc.png");
      amsData = await loadMapData("/images/city-ams.png");
      maxAspect = Math.max(nycData.aspect, amsData.aspect);
    } catch (e) {
      console.error("Failed to load map image data", e);
    }

    const nycArrays = buildParticleArrays(
      nycData.validPixels,
      numParticles,
      spreadScale,
      nycData.aspect,
    );
    const amsArrays = buildParticleArrays(
      amsData.validPixels,
      numParticles,
      spreadScale,
      amsData.aspect,
    );

    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(
      45,
      window.innerWidth / viewHeight(),
      0.1,
      100,
    );
    camera.position.z = 25;

    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setSize(window.innerWidth, viewHeight());
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    container.appendChild(renderer.domElement);

    updateCameraDistance();

    const mapHeightWorld = 30 * maxAspect;

    particlesGeometry = new THREE.BufferGeometry();
    particlesGeometry.setAttribute(
      "position",
      new THREE.BufferAttribute(nycArrays.positions, 3),
    );
    particlesGeometry.setAttribute(
      "aPosition2",
      new THREE.BufferAttribute(amsArrays.positions, 3),
    );
    particlesGeometry.setAttribute(
      "aRandomOffset",
      new THREE.BufferAttribute(nycArrays.randomOffsets, 2),
    );

    particlesMaterial = new THREE.ShaderMaterial({
      vertexShader,
      fragmentShader,
      uniforms: {
        uTime: { value: 0 },
        uMouse: { value: new THREE.Vector2(9999, 9999) },
        uMouseVelocity: { value: new THREE.Vector2(0, 0) },
        uNycTop: { value: new THREE.Color(nycColorTop) },
        uNycBottom: { value: new THREE.Color(nycColorBottom) },
        uAmsTop: { value: new THREE.Color(amsColorTop) },
        uAmsBottom: { value: new THREE.Color(amsColorBottom) },
        uPointSize: {
          value: effectivePointSize * Math.min(window.devicePixelRatio, 2),
        },
        uAmbientMovement: { value: movementDistance },
        uCursorSize: { value: cursorSize },
        uPulse: { value: pulse ? 1.0 : 0.0 },
        uMapHeight: { value: mapHeightWorld },
        uTransition: { value: 0.0 },
        uIntroTime: { value: 0.0 },
        uIntroDuration: { value: INTRO_DURATION },
        uIntroStagger: { value: INTRO_STAGGER },
        uIntroJitter: { value: INTRO_STAGGER_JITTER },
        uIntroFade: { value: INTRO_FADE },
        uIntroDist: { value: new THREE.Vector2(INTRO_DIST_MIN, INTRO_DIST_MAX) },
        uIntroOrigin: { value: new THREE.Vector2(0, 0) }, // set once the marker position is known
        uIntroMaxDist: { value: 1.0 },
        uIntroEase: { value: new THREE.Vector4(...EMPHASIZED_DECELERATE) },
        uScroll: { value: 0.0 }, // NEW
        uScrollSpread: { value: scrollSpread }, // NEW
      },
      transparent: true,
      blending: THREE.NormalBlending,
      depthWrite: false,
    });

    particlesMesh = new THREE.Points(particlesGeometry, particlesMaterial);
    scene.add(particlesMesh);

    // --- NEW: THE LOCATION MARKER ---
    // Single vertex geometry
    const locGeo = new THREE.BufferGeometry();
    locGeo.setAttribute(
      "position",
      new THREE.BufferAttribute(new Float32Array([0, 0, 0]), 3),
    );

    // Convert the normalized prop values into actual WebGL space
    const locNycPos = new THREE.Vector3(
      nycLocationX * 30,
      nycLocationY * mapHeightWorld,
      1.0,
    );
    const locAmsPos = new THREE.Vector3(
      amsLocationX * 30,
      amsLocationY * mapHeightWorld,
      1.0,
    );

    // Intro wave radiates from the marker of the city shown first.
    const introOrigin = city === "ams" ? locAmsPos : locNycPos;
    const introPositions =
      city === "ams" ? amsArrays.positions : nycArrays.positions;
    let introMaxDist = 0;
    for (let i = 0; i < introPositions.length; i += 3) {
      const d = Math.hypot(
        introPositions[i] - introOrigin.x,
        introPositions[i + 1] - introOrigin.y,
      );
      if (d > introMaxDist) introMaxDist = d;
    }
    particlesMaterial.uniforms.uIntroOrigin.value.set(
      introOrigin.x,
      introOrigin.y,
    );
    particlesMaterial.uniforms.uIntroMaxDist.value = introMaxDist || 1.0;

    locationMaterial = new THREE.ShaderMaterial({
      vertexShader: `
        uniform vec3 uPosNyc;
        uniform vec3 uPosAms;
        uniform float uMarkerTransition;
        uniform float uMarkerIntro;      // 0 → 1, already eased (emphasized decelerate)
        uniform float uMarkerIntroScale; // starting scale for the intro
        uniform float uMarkerSize;       // NEW: Import uniform
        uniform float uScroll;           // NEW
        varying float vIntroAlpha;

        void main() {
          float t = uMarkerTransition; // pre-eased (M3 standard)
          vec3 basePos = mix(uPosNyc, uPosAms, t);
          
          vec2 dir = uPosAms.xy - uPosNyc.xy;
          vec2 normal = length(dir) > 0.0 ? normalize(vec2(-dir.y, dir.x)) : vec2(0.0, 1.0);
          
          float arcT = sin(t * 3.14159265);
          basePos.xy += normal * arcT * 3.0; 
          
          // Fade the marker out faster than the particles (gone by ~55% scroll)
          vIntroAlpha = uMarkerIntro * (1.0 - smoothstep(0.0, 0.55, uScroll));
          vec4 mvPosition = modelViewMatrix * vec4(basePos, 1.0);
          gl_Position = projectionMatrix * mvPosition;

          // Grow from uMarkerIntroScale to full size as it fades in
          float introScale = mix(uMarkerIntroScale, 1.0, uMarkerIntro);
          gl_PointSize = floor(uMarkerSize * introScale * (30.0 / -mvPosition.z) + 0.5);
        }
      `,
      fragmentShader: `
        uniform float uTime;
        uniform float uMarkerTransition; 
        uniform vec3 uColorNycMarker;
        uniform vec3 uColorAmsMarker;
        uniform float uHasStroke;
        varying float vIntroAlpha;
        
        void main() {
          vec2 cxy = 2.0 * gl_PointCoord - 1.0;
          float r = length(cxy);
          
          if (r > 1.0) discard;
          
          float fullDot = 1.0 - smoothstep(0.12, 0.15, r); 
          float colorDot = 1.0 - smoothstep(0.08, 0.11, r); 
          
          float pulseTime = fract(uTime * 0.15); 
          float outWave = smoothstep(pulseTime - 0.2, pulseTime, r) 
                        - smoothstep(pulseTime, pulseTime + 0.05, r);
          
          float pulseAlpha = outWave * (1.0 - pulseTime) * 0.4;
          
          vec3 linearColor = mix(uColorNycMarker, uColorAmsMarker, uMarkerTransition);
          vec3 dotColor = pow(linearColor, vec3(1.0 / 2.2));
          
          // Layer the colored dot on top of pure white (the stroke)
          vec3 strokedDot = mix(vec3(1.0), dotColor, colorDot);
          
          // Switch between the stroked dot and the pure colored dot
          vec3 finalDot = mix(dotColor, strokedDot, uHasStroke);
          
          // Mask size depends on if stroke is active
          float coreMask = mix(colorDot, fullDot, uHasStroke);
          
          vec3 color = mix(vec3(0.5), finalDot, coreMask);
          
          float finalAlpha = max(coreMask, pulseAlpha) * vIntroAlpha;
          if (finalAlpha < 0.01) discard;
          
          gl_FragColor = vec4(color, finalAlpha);
        }
      `,
      uniforms: {
        uTime: { value: 0 },
        uPosNyc: { value: locNycPos },
        uPosAms: { value: locAmsPos },
        uMarkerTransition: { value: 0 },
        uMarkerIntro: { value: 0 },
        uMarkerIntroScale: { value: MARKER_INTRO_SCALE },
        uScroll: { value: 0 }, // NEW
        uMarkerSize: { value: markerSize }, // NEW: Register uniform
        uColorNycMarker: { value: new THREE.Color(amsColorBottom) },
        uColorAmsMarker: { value: new THREE.Color(nycColorBottom) },
        uHasStroke: { value: hasStroke ? 1.0 : 0.0 },
      },
      transparent: true,
      depthTest: false,
      blending: THREE.NormalBlending,
    });

    locationMesh = new THREE.Points(locGeo, locationMaterial);
    // Push it physically slightly towards the camera to guarantee z-order
    locationMesh.position.z = 2.0;
    scene.add(locationMesh);
    // ---------------------------------

    plane = new THREE.Mesh(
      new THREE.PlaneGeometry(1000, 1000),
      new THREE.MeshBasicMaterial({ visible: false }),
    );
    scene.add(plane);

    window.addEventListener("resize", onWindowResize);
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseleave", onMouseLeave);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll(); // initialise in case the page loads already scrolled

    animate();

    // Trigger the intro animation 10ms after mounting
    setTimeout(() => {
      introStart = performance.now();
    }, 10);
  });

  onDestroy(() => {
    if (typeof window !== "undefined") {
      window.removeEventListener("resize", onWindowResize);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseleave", onMouseLeave);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll);
    }
    if (animationFrameId) cancelAnimationFrame(animationFrameId);
    if (renderer) renderer.dispose();
    if (particlesMaterial) particlesMaterial.dispose();
    if (locationMaterial) locationMaterial.dispose(); // NEW
  });

  $effect(() => {
    if (particlesMaterial)
      particlesMaterial.uniforms.uAmbientMovement.value = movementDistance;
  });
  $effect(() => {
    if (particlesMaterial)
      particlesMaterial.uniforms.uCursorSize.value = cursorSize;
  });
  $effect(() => {
    if (particlesMaterial)
      particlesMaterial.uniforms.uPulse.value = pulse ? 1.0 : 0.0;
  });
  $effect(() => {
    if (particlesMaterial)
      particlesMaterial.uniforms.uNycTop.value.set(nycColorTop);
  });
  $effect(() => {
    if (particlesMaterial)
      particlesMaterial.uniforms.uNycBottom.value.set(nycColorBottom);
  });
  $effect(() => {
    if (particlesMaterial)
      particlesMaterial.uniforms.uAmsTop.value.set(amsColorTop);
  });
  $effect(() => {
    if (particlesMaterial)
      particlesMaterial.uniforms.uAmsBottom.value.set(amsColorBottom);

    // Keep location marker updated if props change
    if (locationMaterial)
      locationMaterial.uniforms.uColorNycMarker.value.set(amsColorBottom);
  });

  $effect(() => {
    if (particlesMaterial)
      particlesMaterial.uniforms.uNycBottom.value.set(nycColorBottom);

    // Keep location marker updated if props change
    if (locationMaterial)
      locationMaterial.uniforms.uColorAmsMarker.value.set(nycColorBottom);
  });

  // NEW: React to stroke prop changes
  $effect(() => {
    if (locationMaterial) {
      locationMaterial.uniforms.uHasStroke.value = hasStroke ? 1.0 : 0.0;
      locationMaterial.uniforms.uMarkerSize.value = markerSize; // NEW: React to size changes
    }
  });

  $effect(() => {
    if (particlesMaterial)
      particlesMaterial.uniforms.uScrollSpread.value = scrollSpread;
  });

  // React to the responsive point size (e.g. when crossing the mobile
  // breakpoint on resize). Read `effectivePointSize` first so the effect always
  // subscribes to it — otherwise, on the initial run `particlesMaterial` is
  // still undefined and the short-circuit would skip the read, leaving the
  // effect unsubscribed and the size frozen.
  $effect(() => {
    const size = effectivePointSize * Math.min(window.devicePixelRatio, 2);
    if (particlesMaterial) particlesMaterial.uniforms.uPointSize.value = size;
  });

  $effect(() => {
    setCityTarget(city === "ams" ? 1.0 : 0.0);
    switchReady = true; // later changes animate
  });

  function onWindowResize() {
    viewportWidth = window.innerWidth; // keep responsive particle size in sync
    if (!camera || !renderer) return;
    camera.aspect = window.innerWidth / viewHeight();
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, viewHeight());
    updateCameraDistance();
  }

  function updateCameraDistance() {
    if (!camera || !renderer) return;
    const renderH = viewHeight();
    const mapW = 30;
    const mapH = 30 * maxAspect;
    // Fit the map at full-window scale, then scale the framing down to the
    // rendered height. This keeps the particles the same on-screen size when
    // the canvas is shorter (mobile = 50vh) instead of zooming/smushing them.
    const fullAspect = window.innerWidth / window.innerHeight;
    const neededHeight =
      Math.max(mapH, mapW / fullAspect) * (renderH / window.innerHeight);
    const margin = 1.15;
    const fovRad = (camera.fov * Math.PI) / 180;
    camera.position.z = (neededHeight * margin) / (2 * Math.tan(fovRad / 2));
    camera.position.y = 0;
  }

  function onKeyDown(event) {
    if (event.code === "Space") {
      event.preventDefault();
      setCityTarget(particleSwitch.to === 0.0 ? 1.0 : 0.0);
    }
  }

  function onMouseMove(event) {
    mouse.x = (event.clientX / window.innerWidth) * 2 - 1;
    mouse.y = -(event.clientY / window.innerHeight) * 2 + 1;
    raycaster.setFromCamera(mouse, camera);
    const intersects = raycaster.intersectObject(plane);
    if (intersects.length > 0) {
      targetMouseWorld.x = intersects[0].point.x;
      targetMouseWorld.y = intersects[0].point.y;
    }
  }

  function onMouseLeave() {
    targetMouseWorld.set(9999, 9999);
  }

  function onScroll() {
    if (!scrollFade) return;
    // Fully spread/faded after `scrollFadeDistance` viewports of scrolling.
    const denom = window.innerHeight * scrollFadeDistance || 1;
    targetScroll = Math.min(Math.max(window.scrollY / denom, 0), 1);
  }

  function animate() {
    animationFrameId = requestAnimationFrame(animate);

    if (container) {
      prevMouseWorld.copy(mouseWorld);
      mouseWorld.lerp(targetMouseWorld, 0.08);
      mouseVelocity.subVectors(mouseWorld, prevMouseWorld);
    }

    // City switch: time-based M3 standard tweens (marker trails the particles)
    const now = performance.now();
    const currentTransition = stepTween(particleSwitch, now);
    const currentMarkerTransition = stepTween(markerSwitch, now);

    // Time-based intro clock (frame-rate independent)
    const introMs = introStart === null ? 0 : performance.now() - introStart;
    const markerT = Math.min(
      Math.max((introMs - MARKER_INTRO_DELAY) / MARKER_INTRO_DURATION, 0),
      1,
    );
    const markerIntro = cubicBezier(EMPHASIZED_DECELERATE, markerT);

    // Smoothly ease the scroll spread/fade toward its target (spring, time-based).
    // dt is capped so returning to a background tab doesn't jump.
    const frameNow = performance.now();
    const dt =
      lastFrameTime === null
        ? 1 / 60
        : Math.min((frameNow - lastFrameTime) / 1000, 0.1);
    lastFrameTime = frameNow;
    [currentScroll, scrollVelocity] = smoothDamp(
      currentScroll,
      targetScroll,
      scrollVelocity,
      SCROLL_SMOOTH_TIME,
      dt,
    );

    if (particlesMaterial) {
      particlesMaterial.uniforms.uTime.value += 0.01;
      particlesMaterial.uniforms.uMouse.value.copy(mouseWorld);
      particlesMaterial.uniforms.uMouseVelocity.value.copy(mouseVelocity);
      particlesMaterial.uniforms.uTransition.value = currentTransition;
      particlesMaterial.uniforms.uIntroTime.value = introMs;
      particlesMaterial.uniforms.uScroll.value = currentScroll;
    }

    if (locationMaterial) {
      // Hold the pulse clock until the marker has finished its entrance
      if (markerT >= 1) markerPulseTime += 0.02;
      locationMaterial.uniforms.uTime.value = markerPulseTime;
      locationMaterial.uniforms.uMarkerTransition.value =
        currentMarkerTransition; // Pass the separate slower value
      locationMaterial.uniforms.uMarkerIntro.value = markerIntro;
      locationMaterial.uniforms.uScroll.value = currentScroll;
    }

    renderer.render(scene, camera);
  }

  export function setLive(key, value) {
    if (!particlesMaterial?.uniforms[key]) return;
    const u = particlesMaterial.uniforms[key].value;
    if (u && typeof u.set === "function" && typeof value === "string")
      u.set(value);
    else particlesMaterial.uniforms[key].value = value;
  }
</script>

<div bind:this={container} class="particle-map-container"></div>

<style>
  .particle-map-container {
    position: fixed;
    top: 0;
    left: 0;
    width: 100vw;
    height: 100vh;
    z-index: 0;
    background-color: #ffffff;
    overflow: hidden;
    /* CSS fade removed entirely, handled in shader */
  }

  /* Mobile: half the window height, pushed below the fixed nav (80px).
     (Matches BP_MD / viewHeight() in script.) */
  @media (max-width: 767px) {
    .particle-map-container {
      top: 80px;
      height: 50vh;
    }
  }
</style>
