(() => {
  'use strict';

  /* =====================================================================
   * 1. Constants & Configuration
   * ===================================================================== */
  const WIDTH = 360;
  const HEIGHT = 640;

  // Corridor rails (generous space above for HUD & below for balance)
  const CEILING_Y = 128;
  const FLOOR_Y = 512;
  const CORRIDOR_H = FLOOR_Y - CEILING_Y;

  // Player geometry & physics
  const PLAYER_X = 88;
  const PLAYER_W = 28;
  const PLAYER_H = 36;
  const HIT_INSET_X = 4;
  const HIT_INSET_Y = 3;
  const TRAVEL_DIST = CORRIDOR_H - PLAYER_H;

  // Snappy flip feel with guaranteed worst-case transit time (~0.275s)
  const FLIP_IMPULSE = 640;
  const GRAVITY_ACCEL = 5800;
  const MAX_VY = 1500;

  // Speed progression (increases smoothly every 15 seconds)
  const BASE_SPEED = 240;
  const SPEED_STEP = 28;
  const SPEED_INTERVAL = 15; // seconds
  const SPEED_RAMP_DURATION = 1.0; // seconds to ease up smoothly
  const MAX_SPEED = 480;

  // Scoring & coins
  const DISTANCE_PER_POINT = 28;
  const COIN_VALUE = 10;
  const COIN_RADIUS = 9;
  const COIN_PICKUP_RADIUS = 17;

  // Crash feel & timing
  const CRASH_LOCK_MS = 380;
  const HITSTOP_DURATION = 0.055;
  const SHAKE_DURATION = 0.36;
  const SHAKE_STRENGTH = 11;

  // Storage keys
  const BEST_STORAGE_KEY = 'gravity_flip_best_score';
  const MUTE_STORAGE_KEY = 'gravity_flip_muted';

  // States
  const STATE_START = 'start';
  const STATE_PLAYING = 'playing';
  const STATE_CRASHING = 'crashing';
  const STATE_GAMEOVER = 'gameover';

  /* =====================================================================
   * 2. Pure Physics / Solvability Math
   * ===================================================================== */
  function computeFlipTransitTime(distance) {
    const accelTime = (MAX_VY - FLIP_IMPULSE) / GRAVITY_ACCEL;
    const accelDist = FLIP_IMPULSE * accelTime + 0.5 * GRAVITY_ACCEL * accelTime * accelTime;
    if (distance <= accelDist) {
      // Solve 0.5*a*t^2 + v0*t - d = 0
      const disc = FLIP_IMPULSE * FLIP_IMPULSE + 2 * GRAVITY_ACCEL * distance;
      return (-FLIP_IMPULSE + Math.sqrt(Math.max(0, disc))) / GRAVITY_ACCEL;
    }
    return accelTime + (distance - accelDist) / MAX_VY;
  }

  const WORST_CASE_FLIP_TIME = computeFlipTransitTime(TRAVEL_DIST);

  function computeMinSwitchGap(speed) {
    // Player needs room to clear trailing edge of previous obstacle,
    // complete a full gravity flip, and land cleanly before the next obstacle.
    const travelWhileFlipping = speed * WORST_CASE_FLIP_TIME;
    const reactionBuffer = Math.max(84, speed * 0.25);
    return travelWhileFlipping + PLAYER_W + reactionBuffer;
  }

  function computeMinSameSideGap(speed) {
    return Math.max(128, speed * 0.46);
  }

  function randRange(min, max) {
    return min + Math.random() * (max - min);
  }

  function randInt(min, max) {
    return Math.floor(min + Math.random() * (max - min + 1));
  }

  function clamp(val, min, max) {
    return Math.max(min, Math.min(max, val));
  }

  function safeStorageGet(key) {
    try {
      return window.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function safeStorageSet(key, value) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Ignore storage errors (private browsing / restricted mode)
    }
  }

  /* =====================================================================
   * 3. DOM References
   * ===================================================================== */
  const stageEl = document.getElementById('stage');
  const canvas = document.getElementById('gameCanvas');
  const ctx = canvas.getContext('2d');

  const muteBtn = document.getElementById('muteBtn');
  const hudEl = document.getElementById('hud');
  const hudScoreEl = document.getElementById('hudScore');
  const hudBestEl = document.getElementById('hudBest');
  const hudSpeedEl = document.getElementById('hudSpeed');
  const hudSpeedPill = document.getElementById('hudSpeedPill');
  const speedBannerEl = document.getElementById('speedBanner');
  const runHintEl = document.getElementById('runHint');

  const startScreenEl = document.getElementById('startScreen');
  const startBestChipEl = document.getElementById('startBestChip');
  const startBestValueEl = document.getElementById('startBestValue');
  const playBtn = document.getElementById('playBtn');

  const gameOverScreenEl = document.getElementById('gameOverScreen');
  const newBestBadgeEl = document.getElementById('newBestBadge');
  const finalScoreEl = document.getElementById('finalScore');
  const finalBestEl = document.getElementById('finalBest');
  const finalCoinsEl = document.getElementById('finalCoins');
  const finalSpeedEl = document.getElementById('finalSpeed');
  const restartBtn = document.getElementById('restartBtn');

  /* =====================================================================
   * 4. Procedural Web Audio Engine
   * ===================================================================== */
  const audio = (() => {
    let ac = null;
    let noiseBuffer = null;
    let muted = safeStorageGet(MUTE_STORAGE_KEY) === '1';

    function ensureContext() {
      if (muted) return null;
      if (!ac) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return null;
        try {
          ac = new AudioCtx();
          // Pre-build short white noise buffer for crash burst
          const len = Math.floor(ac.sampleRate * 0.45);
          noiseBuffer = ac.createBuffer(1, len, ac.sampleRate);
          const data = noiseBuffer.getChannelData(0);
          for (let i = 0; i < len; i++) {
            data[i] = Math.random() * 2 - 1;
          }
        } catch {
          return null;
        }
      }
      if (ac.state === 'suspended') {
        ac.resume().catch(() => {});
      }
      return ac;
    }

    function unlock() {
      ensureContext();
    }

    function isMuted() {
      return muted;
    }

    function toggleMute() {
      muted = !muted;
      safeStorageSet(MUTE_STORAGE_KEY, muted ? '1' : '0');
      updateMuteUI();
      if (!muted) {
        ensureContext();
        playButton();
      }
    }

    function playButton() {
      const ctxA = ensureContext();
      if (!ctxA) return;
      const now = ctxA.currentTime;
      const osc = ctxA.createOscillator();
      const gain = ctxA.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime(840, now + 0.06);
      gain.gain.setValueAtTime(0.09, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.075);
      osc.connect(gain);
      gain.connect(ctxA.destination);
      osc.start(now);
      osc.stop(now + 0.08);
    }

    function playFlip(toCeiling) {
      const ctxA = ensureContext();
      if (!ctxA) return;
      const now = ctxA.currentTime;
      const osc = ctxA.createOscillator();
      const osc2 = ctxA.createOscillator();
      const gain = ctxA.createGain();

      osc.type = 'sine';
      osc2.type = 'triangle';
      if (toCeiling) {
        osc.frequency.setValueAtTime(210, now);
        osc.frequency.exponentialRampToValueAtTime(620, now + 0.13);
        osc2.frequency.setValueAtTime(420, now);
        osc2.frequency.exponentialRampToValueAtTime(920, now + 0.1);
      } else {
        osc.frequency.setValueAtTime(540, now);
        osc.frequency.exponentialRampToValueAtTime(185, now + 0.13);
        osc2.frequency.setValueAtTime(840, now);
        osc2.frequency.exponentialRampToValueAtTime(340, now + 0.1);
      }

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.11, now + 0.014);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.145);

      osc.connect(gain);
      osc2.connect(gain);
      gain.connect(ctxA.destination);
      osc.start(now);
      osc2.start(now);
      osc.stop(now + 0.15);
      osc2.stop(now + 0.12);
    }

    function playLand() {
      const ctxA = ensureContext();
      if (!ctxA) return;
      const now = ctxA.currentTime;
      const osc = ctxA.createOscillator();
      const gain = ctxA.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(140, now);
      osc.frequency.exponentialRampToValueAtTime(58, now + 0.06);
      gain.gain.setValueAtTime(0.06, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.07);
      osc.connect(gain);
      gain.connect(ctxA.destination);
      osc.start(now);
      osc.stop(now + 0.075);
    }

    function playCoin(combo) {
      const ctxA = ensureContext();
      if (!ctxA) return;
      const now = ctxA.currentTime;
      const pitchShift = Math.pow(1.06, Math.min(combo, 8));
      const base = 740 * pitchShift;

      const osc1 = ctxA.createOscillator();
      const osc2 = ctxA.createOscillator();
      const gain = ctxA.createGain();

      osc1.type = 'sine';
      osc2.type = 'triangle';
      osc1.frequency.setValueAtTime(base, now);
      osc1.frequency.setValueAtTime(base * 1.333, now + 0.05);
      osc2.frequency.setValueAtTime(base * 2, now);
      osc2.frequency.exponentialRampToValueAtTime(base * 2.666, now + 0.07);

      gain.gain.setValueAtTime(0.001, now);
      gain.gain.linearRampToValueAtTime(0.095, now + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.18);

      osc1.connect(gain);
      osc2.connect(gain);
      gain.connect(ctxA.destination);
      osc1.start(now);
      osc2.start(now);
      osc1.stop(now + 0.19);
      osc2.stop(now + 0.16);
    }

    function playSpeedUp() {
      const ctxA = ensureContext();
      if (!ctxA) return;
      const now = ctxA.currentTime;
      const notes = [440, 554.37, 659.25, 880];
      notes.forEach((freq, i) => {
        const t = now + i * 0.065;
        const osc = ctxA.createOscillator();
        const gain = ctxA.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, t);
        gain.gain.setValueAtTime(0.001, t);
        gain.gain.linearRampToValueAtTime(0.085, t + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
        osc.connect(gain);
        gain.connect(ctxA.destination);
        osc.start(t);
        osc.stop(t + 0.17);
      });
    }

    function playCrash() {
      const ctxA = ensureContext();
      if (!ctxA) return;
      const now = ctxA.currentTime;

      // Low descending impact boom
      const osc = ctxA.createOscillator();
      const oscGain = ctxA.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(190, now);
      osc.frequency.exponentialRampToValueAtTime(38, now + 0.34);
      oscGain.gain.setValueAtTime(0.18, now);
      oscGain.gain.exponentialRampToValueAtTime(0.001, now + 0.36);

      const filter = ctxA.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(900, now);
      filter.frequency.exponentialRampToValueAtTime(160, now + 0.34);

      osc.connect(filter);
      filter.connect(oscGain);
      oscGain.connect(ctxA.destination);
      osc.start(now);
      osc.stop(now + 0.38);

      // Filtered noise shatter burst
      if (noiseBuffer) {
        const src = ctxA.createBufferSource();
        src.buffer = noiseBuffer;
        const nFilter = ctxA.createBiquadFilter();
        nFilter.type = 'bandpass';
        nFilter.frequency.setValueAtTime(1200, now);
        nFilter.frequency.exponentialRampToValueAtTime(260, now + 0.32);
        nFilter.Q.value = 0.8;
        const nGain = ctxA.createGain();
        nGain.gain.setValueAtTime(0.16, now);
        nGain.gain.exponentialRampToValueAtTime(0.001, now + 0.32);
        src.connect(nFilter);
        nFilter.connect(nGain);
        nGain.connect(ctxA.destination);
        src.start(now);
        src.stop(now + 0.35);
      }
    }

    return { unlock, isMuted, toggleMute, playButton, playFlip, playLand, playCoin, playSpeedUp, playCrash };
  })();

  function updateMuteUI() {
    const muted = audio.isMuted();
    muteBtn.classList.toggle('is-muted', muted);
    muteBtn.setAttribute('aria-pressed', String(muted));
    muteBtn.setAttribute('aria-label', muted ? 'Unmute sound' : 'Mute sound');
  }

  /* =====================================================================
   * 5. Game State & Entities
   * ===================================================================== */
  let state = STATE_START;
  let globalTime = 0;
  let runTime = 0;
  let distance = 0;
  let bonusPoints = 0;
  let coinCount = 0;
  let score = 0;
  let bestScore = Math.max(0, parseInt(safeStorageGet(BEST_STORAGE_KEY) || '0', 10) || 0);
  let beatBestThisRun = false;

  // Speed ramp state
  let currentSpeed = BASE_SPEED;
  let speedStart = BASE_SPEED;
  let speedTarget = BASE_SPEED;
  let speedRampTimer = 0;
  let speedLevel = 0;
  let maxSpeedReached = BASE_SPEED;
  let railPulse = 0;

  // Crash / Juice timers
  let hitstopTimer = 0;
  let shakeTimer = 0;
  let flashAlpha = 0;
  let crashElapsedMs = 0;

  // Coin combo
  let coinCombo = 0;
  let lastCoinTime = -10;

  // Hint timer
  let hintTimer = 0;

  // Track grid offset
  let scrollOffset = 0;

  // Player state
  const player = {
    x: PLAYER_X,
    y: FLOOR_Y - PLAYER_H,
    vy: 0,
    gravityDir: 1, // 1 = floor, -1 = ceiling
    grounded: true,
    visualScaleY: 1, // smoothly flips between +1 and -1
    flipFrom: 1,
    flipProgress: 1,
    flipDuration: 0.21,
    squashTimer: 0,
    runPhase: 0,
    stepEmitTimer: 0,
    visible: true,
    trail: []
  };

  // World collections
  let obstacles = [];
  let coins = [];
  let particles = [];
  let floatingTexts = [];
  let shockwaves = [];

  // Spawner state
  let lastObstacle = null;
  let sameSideStreak = 0;
  let nextObstacleId = 1;

  // Track last rendered HUD numbers to avoid redundant DOM writes
  let renderedScore = -1;
  let renderedBest = -1;
  let renderedSpeedText = '';
  let scorePopTimer = 0;

  /* =====================================================================
   * 6. Background: Parallax Starfield, Nebula & Planet
   * ===================================================================== */
  const starLayers = [
    { speedFactor: 0.08, stars: [] },
    { speedFactor: 0.2, stars: [] },
    { speedFactor: 0.42, stars: [] }
  ];
  const streaks = [];

  function initStarfield() {
    const counts = [42, 26, 14];
    const palette = ['#ffffff', '#bff8ff', '#dfc7ff', '#ffd6ea'];
    starLayers.forEach((layer, idx) => {
      layer.stars = [];
      for (let i = 0; i < counts[idx]; i++) {
        layer.stars.push({
          x: Math.random() * WIDTH,
          y: Math.random() * HEIGHT,
          r: randRange(0.5 + idx * 0.32, 1.05 + idx * 0.52),
          alpha: randRange(0.32, 0.92),
          twinkleSpeed: randRange(1.2, 3.8),
          twinklePhase: Math.random() * Math.PI * 2,
          color: palette[Math.floor(Math.random() * palette.length)]
        });
      }
    });

    streaks.length = 0;
    for (let i = 0; i < 6; i++) {
      streaks.push({
        x: Math.random() * WIDTH,
        y: randRange(CEILING_Y + 18, FLOOR_Y - 18),
        len: randRange(24, 58),
        speedMul: randRange(0.9, 1.5),
        alpha: randRange(0.06, 0.16),
        color: Math.random() < 0.5 ? '#2ef2ff' : '#9b5cff'
      });
    }
  }

  let planetX = 278;

  function updateBackground(dt, activeSpeed) {
    scrollOffset += activeSpeed * dt;
    planetX -= activeSpeed * 0.018 * dt;
    if (planetX < -120) planetX = WIDTH + 120;

    for (const layer of starLayers) {
      const v = activeSpeed * layer.speedFactor;
      for (const s of layer.stars) {
        s.x -= v * dt;
        if (s.x < -4) {
          s.x = WIDTH + 4;
          s.y = Math.random() * HEIGHT;
        }
      }
    }

    for (const st of streaks) {
      st.x -= activeSpeed * st.speedMul * dt;
      if (st.x + st.len < 0) {
        st.x = WIDTH + randRange(20, 180);
        st.y = randRange(CEILING_Y + 18, FLOOR_Y - 18);
        st.len = randRange(26, 68);
      }
    }
  }

  /* =====================================================================
   * 7. Particles, Shockwaves & Floating Texts
   * ===================================================================== */
  function spawnParticles(x, y, count, opts) {
    const cap = 220;
    for (let i = 0; i < count; i++) {
      if (particles.length >= cap) {
        particles.shift();
      }
      const angle = opts.angle !== undefined
        ? opts.angle + randRange(-(opts.spread || Math.PI), opts.spread || Math.PI)
        : Math.random() * Math.PI * 2;
      const spd = randRange(opts.minSpeed || 40, opts.maxSpeed || 180);
      particles.push({
        x: x + randRange(-(opts.jitterX || 0), opts.jitterX || 0),
        y: y + randRange(-(opts.jitterY || 0), opts.jitterY || 0),
        vx: Math.cos(angle) * spd,
        vy: Math.sin(angle) * spd,
        size: randRange(opts.minSize || 1.8, opts.maxSize || 4.2),
        life: randRange(opts.minLife || 0.22, opts.maxLife || 0.5),
        maxLife: 1,
        color: opts.colors[Math.floor(Math.random() * opts.colors.length)],
        drag: opts.drag !== undefined ? opts.drag : 0.94,
        gravity: opts.gravity || 0,
        shape: opts.shape || 'circle'
      });
      const p = particles[particles.length - 1];
      p.maxLife = p.life;
    }
  }

  function spawnShockwave(x, y, color, maxRadius, duration) {
    shockwaves.push({ x, y, color, radius: 6, maxRadius, life: duration, maxLife: duration });
  }

  function spawnFloatingText(x, y, text, color) {
    floatingTexts.push({ x, y, text, color, life: 0.72, maxLife: 0.72, vy: -56 });
  }

  function updateEffects(dt) {
    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.life -= dt;
      if (p.life <= 0) {
        particles.splice(i, 1);
        continue;
      }
      p.vx *= Math.pow(p.drag, dt * 60);
      p.vy *= Math.pow(p.drag, dt * 60);
      p.vy += p.gravity * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
    }

    for (let i = shockwaves.length - 1; i >= 0; i--) {
      const sw = shockwaves[i];
      sw.life -= dt;
      if (sw.life <= 0) {
        shockwaves.splice(i, 1);
        continue;
      }
      const prog = 1 - sw.life / sw.maxLife;
      const eased = 1 - Math.pow(1 - prog, 3);
      sw.radius = 6 + (sw.maxRadius - 6) * eased;
    }

    for (let i = floatingTexts.length - 1; i >= 0; i--) {
      const ft = floatingTexts[i];
      ft.life -= dt;
      if (ft.life <= 0) {
        floatingTexts.splice(i, 1);
        continue;
      }
      ft.y += ft.vy * dt;
      ft.vy *= Math.pow(0.92, dt * 60);
    }

    if (railPulse > 0) railPulse = Math.max(0, railPulse - dt * 1.4);
    if (flashAlpha > 0) flashAlpha = Math.max(0, flashAlpha - dt * 3.1);
    if (shakeTimer > 0) shakeTimer = Math.max(0, shakeTimer - dt);
  }

  /* =====================================================================
   * 8. Guaranteed-Solvable Obstacle & Coin Spawner
   * ===================================================================== */
  function chooseObstacleShape(speed) {
    const r = Math.random();
    if (r < 0.44) {
      return {
        kind: 'spire',
        width: Math.round(randRange(28, 36)),
        height: Math.round(randRange(54, Math.min(86, 62 + (speed - BASE_SPEED) * 0.1)))
      };
    }
    if (r < 0.78) {
      return {
        kind: 'block',
        width: Math.round(randRange(38, 52)),
        height: Math.round(randRange(56, Math.min(92, 66 + (speed - BASE_SPEED) * 0.12)))
      };
    }
    return {
      kind: 'bar',
      width: Math.round(randRange(62, 86)),
      height: Math.round(randRange(38, 50))
    };
  }

  function coinClearOfObstacles(cx, cy, margin) {
    for (const obs of obstacles) {
      if (
        cx + COIN_RADIUS + margin > obs.x &&
        cx - COIN_RADIUS - margin < obs.x + obs.width &&
        cy + COIN_RADIUS + margin > obs.y &&
        cy - COIN_RADIUS - margin < obs.y + obs.height
      ) {
        return false;
      }
    }
    return true;
  }

  function addCoinSafe(cx, cy, phaseOffset) {
    const clampedY = clamp(cy, CEILING_Y + 26, FLOOR_Y - 26);
    if (!coinClearOfObstacles(cx, clampedY, 10)) return;
    coins.push({
      x: cx,
      y: clampedY,
      phase: phaseOffset,
      collected: false
    });
  }

  function spawnObstacleWithCoins(forceFirst) {
    const speed = Math.max(currentSpeed, speedTarget);
    let side;
    let gap;
    let shape;

    if (forceFirst || !lastObstacle) {
      side = 'floor';
      shape = { kind: 'spire', width: 32, height: 60 };
      const startX = WIDTH + 190;
      const obs = {
        id: nextObstacleId++,
        side,
        kind: shape.kind,
        x: startX,
        y: FLOOR_Y - shape.height,
        width: shape.width,
        height: shape.height,
        pulse: Math.random() * Math.PI * 2
      };
      obstacles.push(obs);
      lastObstacle = obs;
      sameSideStreak = 1;

      // Inviting starter coin trail on the floor leading toward the first hazard,
      // then nudging the eye up toward the safe ceiling lane!
      for (let i = 0; i < 3; i++) {
        addCoinSafe(WIDTH + 48 + i * 32, FLOOR_Y - 28, i * 0.5);
      }
      addCoinSafe(obs.x + obs.width * 0.5, CEILING_Y + 34, 1.5);
      return;
    }

    // Decide whether to switch sides (never exceed 3 in a row on same side)
    const switchChance = sameSideStreak === 1 ? 0.66 : sameSideStreak === 2 ? 0.85 : 1.0;
    const shouldSwitch = Math.random() < switchChance;
    side = shouldSwitch ? (lastObstacle.side === 'floor' ? 'ceiling' : 'floor') : lastObstacle.side;
    sameSideStreak = shouldSwitch ? 1 : sameSideStreak + 1;

    shape = chooseObstacleShape(speed);

    // Enforce exact dynamic gap invariants so EVERY layout is mathematically solvable
    const minGap = shouldSwitch ? computeMinSwitchGap(speed) : computeMinSameSideGap(speed);
    const maxExtra = shouldSwitch ? Math.min(110, speed * 0.28) : Math.min(130, speed * 0.34);
    gap = minGap + randRange(12, maxExtra);

    const prevEnd = lastObstacle.x + lastObstacle.width;
    const obsX = Math.max(WIDTH + 32, prevEnd + gap);
    const obsY = side === 'floor' ? FLOOR_Y - shape.height : CEILING_Y;

    const obs = {
      id: nextObstacleId++,
      side,
      kind: shape.kind,
      x: obsX,
      y: obsY,
      width: shape.width,
      height: shape.height,
      pulse: Math.random() * Math.PI * 2
    };
    obstacles.push(obs);

    // Spawn coins either as a flip-arc connecting alternating safe lanes,
    // or along the safe opposite lane above/below the new obstacle.
    const safeY = side === 'floor' ? CEILING_Y + 36 : FLOOR_Y - 36;
    const prevSafeY = lastObstacle.side === 'floor' ? CEILING_Y + 36 : FLOOR_Y - 36;
    const actualGap = obsX - prevEnd;

    if (shouldSwitch && actualGap >= 150 && Math.random() < 0.72) {
      // Smooth curved arc guiding the player from previous safe rail to next safe rail
      const count = actualGap > 240 ? 4 : 3;
      for (let i = 0; i < count; i++) {
        const t = (i + 1) / (count + 1);
        const cx = prevEnd + actualGap * t;
        const smoothT = t * t * (3 - 2 * t);
        const cy = prevSafeY + (safeY - prevSafeY) * smoothT;
        addCoinSafe(cx, cy, i * 0.45);
      }
    } else if (Math.random() < 0.78) {
      // Safe-lane coin line opposite this obstacle
      const count = shape.width >= 58 ? 3 : randInt(1, 2);
      const span = count === 1 ? 0 : (count - 1) * 30;
      const centerX = obsX + shape.width * 0.5;
      for (let i = 0; i < count; i++) {
        const cx = centerX - span * 0.5 + i * 30;
        addCoinSafe(cx, safeY, i * 0.5);
      }
    }

    lastObstacle = obs;
  }

  function updateSpawner() {
    // Keep obstacles spawned well ahead of the right viewport edge
    const lookaheadEdge = WIDTH + 260;
    while (!lastObstacle || lastObstacle.x + lastObstacle.width < lookaheadEdge) {
      spawnObstacleWithCoins(false);
    }
  }

  /* =====================================================================
   * 9. Collision Detection (Forgiving & Shape-Accurate)
   * ===================================================================== */
  function getPlayerHitbox() {
    return {
      x: player.x + HIT_INSET_X,
      y: player.y + HIT_INSET_Y,
      w: PLAYER_W - HIT_INSET_X * 2,
      h: PLAYER_H - HIT_INSET_Y * 2
    };
  }

  function rectHitsObstacle(p, obs) {
    if (obs.kind === 'spire') {
      // Match the tapering neon spire silhouette so players never die on empty corners
      const padBottom = 3;
      const padSide = 3;
      const oyTop = obs.y;
      const oyBottom = obs.y + obs.height;
      const pyTop = p.y;
      const pyBottom = p.y + p.h;

      if (pyBottom <= oyTop + 4 || pyTop >= oyBottom - padBottom) return false;

      // Check vertical slice overlap against the tapered triangle width
      const sampleY = obs.side === 'floor'
        ? Math.min(pyBottom, oyBottom - 1)
        : Math.max(pyTop, oyTop + 1);
      const depthFromTip = obs.side === 'floor'
        ? clamp((sampleY - oyTop) / obs.height, 0, 1)
        : clamp((oyBottom - sampleY) / obs.height, 0, 1);

      const halfWidthAtY = Math.max(3, (obs.width * 0.5 - padSide) * (0.2 + 0.8 * depthFromTip));
      const centerX = obs.x + obs.width * 0.5;
      return p.x + p.w > centerX - halfWidthAtY && p.x < centerX + halfWidthAtY;
    }

    // Reactor block & energy bar: 3px inner forgiveness
    const inset = 3;
    return (
      p.x + p.w > obs.x + inset &&
      p.x < obs.x + obs.width - inset &&
      p.y + p.h > obs.y + inset &&
      p.y < obs.y + obs.height - inset
    );
  }

  function rectHitsCircle(p, cx, cy, r) {
    const nearX = clamp(cx, p.x, p.x + p.w);
    const nearY = clamp(cy, p.y, p.y + p.h);
    const dx = cx - nearX;
    const dy = cy - nearY;
    return dx * dx + dy * dy <= r * r;
  }

  /* =====================================================================
   * 10. Game Actions & Lifecycle
   * ===================================================================== */
  function syncUI() {
    if (score !== renderedScore) {
      renderedScore = score;
      hudScoreEl.textContent = String(score);
    }
    if (bestScore !== renderedBest) {
      renderedBest = bestScore;
      hudBestEl.textContent = String(bestScore);
      startBestValueEl.textContent = String(bestScore);
      startBestChipEl.hidden = bestScore <= 0;
    }
    const multText = `${(currentSpeed / BASE_SPEED).toFixed(1)}×`;
    if (multText !== renderedSpeedText) {
      renderedSpeedText = multText;
      hudSpeedEl.textContent = multText;
    }
  }

  function triggerScorePop() {
    scorePopTimer = 0.22;
    hudScoreEl.classList.remove('is-pop');
    // Force reflow to restart animation reliably
    void hudScoreEl.offsetWidth;
    hudScoreEl.classList.add('is-pop');
  }

  function showSpeedBanner() {
    speedBannerEl.classList.remove('is-visible');
    void speedBannerEl.offsetWidth;
    speedBannerEl.classList.add('is-visible');

    hudSpeedPill.classList.remove('is-boost');
    void hudSpeedPill.offsetWidth;
    hudSpeedPill.classList.add('is-boost');
  }

  function setScreenVisibility(newState) {
    const showStart = newState === STATE_START;
    const showHud = newState === STATE_PLAYING || newState === STATE_CRASHING;
    const showGameOver = newState === STATE_GAMEOVER;

    startScreenEl.classList.toggle('is-hidden', !showStart);
    startScreenEl.setAttribute('aria-hidden', String(!showStart));

    hudEl.classList.toggle('is-hidden', !showHud);
    hudEl.setAttribute('aria-hidden', String(!showHud));

    gameOverScreenEl.classList.toggle('is-hidden', !showGameOver);
    gameOverScreenEl.setAttribute('aria-hidden', String(!showGameOver));
  }

  function resetPlayer() {
    player.x = PLAYER_X;
    player.y = FLOOR_Y - PLAYER_H;
    player.vy = 0;
    player.gravityDir = 1;
    player.grounded = true;
    player.visualScaleY = 1;
    player.flipFrom = 1;
    player.flipProgress = 1;
    player.squashTimer = 0;
    player.runPhase = 0;
    player.stepEmitTimer = 0;
    player.visible = true;
    player.trail = [];
  }

  function startGame() {
    audio.unlock();
    audio.playButton();

    state = STATE_PLAYING;
    runTime = 0;
    distance = 0;
    bonusPoints = 0;
    coinCount = 0;
    score = 0;
    beatBestThisRun = false;

    currentSpeed = BASE_SPEED;
    speedStart = BASE_SPEED;
    speedTarget = BASE_SPEED;
    speedRampTimer = 0;
    speedLevel = 0;
    maxSpeedReached = BASE_SPEED;
    railPulse = 0.35;

    hitstopTimer = 0;
    shakeTimer = 0;
    flashAlpha = 0;
    crashElapsedMs = 0;
    coinCombo = 0;
    lastCoinTime = -10;
    hintTimer = 4.2;

    obstacles = [];
    coins = [];
    particles = [];
    floatingTexts = [];
    shockwaves = [];
    lastObstacle = null;
    sameSideStreak = 0;

    resetPlayer();
    spawnObstacleWithCoins(true);
    updateSpawner();

    renderedScore = -1;
    renderedSpeedText = '';
    speedBannerEl.classList.remove('is-visible');
    runHintEl.classList.add('is-visible');
    syncUI();
    setScreenVisibility(STATE_PLAYING);
  }

  function flipGravity() {
    if (state !== STATE_PLAYING) return;
    audio.unlock();

    const prevDir = player.gravityDir;
    const newDir = -prevDir;
    player.gravityDir = newDir;
    player.grounded = false;
    player.vy = newDir * FLIP_IMPULSE;

    // Smooth visual flip interpolation from current visualScaleY to newDir
    player.flipFrom = player.visualScaleY;
    player.flipProgress = 0;
    player.squashTimer = 0;

    // Hide tutorial hint once player actively flips
    if (hintTimer > 0.35) hintTimer = 0.35;

    // Flip sound & juicy burst particles
    audio.playFlip(newDir === -1);
    const cx = player.x + PLAYER_W * 0.5;
    const cy = player.y + PLAYER_H * 0.5;
    spawnParticles(cx, cy, 12, {
      angle: prevDir === 1 ? -Math.PI / 2 : Math.PI / 2,
      spread: Math.PI * 0.62,
      minSpeed: 55,
      maxSpeed: 195,
      minSize: 2,
      maxSize: 4.5,
      minLife: 0.18,
      maxLife: 0.38,
      colors: ['#2ef2ff', '#9b5cff', '#ffffff']
    });
    spawnShockwave(cx, cy, newDir === -1 ? '#9b5cff' : '#2ef2ff', 30, 0.24);
  }

  function triggerCrash() {
    if (state !== STATE_PLAYING) return;
    state = STATE_CRASHING;
    crashElapsedMs = 0;
    hitstopTimer = HITSTOP_DURATION;
    shakeTimer = SHAKE_DURATION;
    flashAlpha = 0.68;
    player.visible = false;
    runHintEl.classList.remove('is-visible');

    audio.playCrash();

    const cx = player.x + PLAYER_W * 0.5;
    const cy = player.y + PLAYER_H * 0.5;

    // Layered crash explosion shards & sparks
    spawnParticles(cx, cy, 36, {
      minSpeed: 70,
      maxSpeed: 310,
      minSize: 2.5,
      maxSize: 6.5,
      minLife: 0.32,
      maxLife: 0.85,
      drag: 0.93,
      gravity: 160 * player.gravityDir,
      colors: ['#2ef2ff', '#ff2e88', '#ffd84d', '#ffffff'],
      shape: 'shard'
    });
    spawnShockwave(cx, cy, '#ff2e88', 74, 0.42);
    spawnShockwave(cx, cy, '#2ef2ff', 50, 0.3);

    // Finalize & persist best score
    if (beatBestThisRun || score > bestScore) {
      if (score > bestScore) {
        bestScore = score;
        beatBestThisRun = true;
      }
      safeStorageSet(BEST_STORAGE_KEY, String(bestScore));
    }
    syncUI();
  }

  function finishCrashToGameOver() {
    state = STATE_GAMEOVER;
    finalScoreEl.textContent = String(score);
    finalBestEl.textContent = String(bestScore);
    finalCoinsEl.textContent = String(coinCount);
    finalSpeedEl.textContent = `${(maxSpeedReached / BASE_SPEED).toFixed(1)}×`;
    newBestBadgeEl.hidden = !beatBestThisRun;
    setScreenVisibility(STATE_GAMEOVER);
  }

  /* =====================================================================
   * 11. Simulation Update
   * ===================================================================== */
  function updatePlayer(dt, speed, allowEmit) {
    // Run cycle animation
    const cycleRate = player.grounded ? speed * 0.056 : speed * 0.025;
    player.runPhase += cycleRate * dt;

    // Vertical gravity integration
    if (!player.grounded) {
      player.vy += player.gravityDir * GRAVITY_ACCEL * dt;
      player.vy = clamp(player.vy, -MAX_VY, MAX_VY);
      player.y += player.vy * dt;

      if (player.gravityDir === 1 && player.y >= FLOOR_Y - PLAYER_H) {
        player.y = FLOOR_Y - PLAYER_H;
        player.vy = 0;
        player.grounded = true;
        player.squashTimer = 0.11;
        if (allowEmit) {
          audio.playLand();
          spawnParticles(player.x + PLAYER_W * 0.5, FLOOR_Y - 2, 7, {
            angle: -Math.PI / 2,
            spread: Math.PI * 0.46,
            minSpeed: 35,
            maxSpeed: 120,
            minSize: 1.6,
            maxSize: 3.4,
            minLife: 0.16,
            maxLife: 0.32,
            colors: ['#2ef2ff', '#ffffff']
          });
        }
      } else if (player.gravityDir === -1 && player.y <= CEILING_Y) {
        player.y = CEILING_Y;
        player.vy = 0;
        player.grounded = true;
        player.squashTimer = 0.11;
        if (allowEmit) {
          audio.playLand();
          spawnParticles(player.x + PLAYER_W * 0.5, CEILING_Y + 2, 7, {
            angle: Math.PI / 2,
            spread: Math.PI * 0.46,
            minSpeed: 35,
            maxSpeed: 120,
            minSize: 1.6,
            maxSize: 3.4,
            minLife: 0.16,
            maxLife: 0.32,
            colors: ['#ff7be5', '#2ef2ff', '#ffffff']
          });
        }
      }
    }

    // Smooth flip visual scaleY interpolation
    if (player.flipProgress < 1) {
      player.flipProgress = Math.min(1, player.flipProgress + dt / player.flipDuration);
      const ease = 1 - Math.pow(1 - player.flipProgress, 3);
      player.visualScaleY = player.flipFrom + (player.gravityDir - player.flipFrom) * ease;
    } else {
      player.visualScaleY = player.gravityDir;
    }

    if (player.squashTimer > 0) {
      player.squashTimer = Math.max(0, player.squashTimer - dt);
    }

    // Motion trail ribbon points (shift existing points left with world speed)
    for (let i = player.trail.length - 1; i >= 0; i--) {
      player.trail[i].x -= speed * dt;
      player.trail[i].life -= dt * 3.8;
      if (player.trail[i].life <= 0) {
        player.trail.splice(i, 1);
      }
    }
    player.trail.push({
      x: player.x + PLAYER_W * 0.38,
      y: player.y + PLAYER_H * 0.52,
      life: 1
    });
    if (player.trail.length > 18) {
      player.trail.shift();
    }

    // Subtle ground footstep spark particles
    if (player.grounded && allowEmit) {
      player.stepEmitTimer += dt;
      if (player.stepEmitTimer >= 0.08) {
        player.stepEmitTimer = 0;
        const footY = player.gravityDir === 1 ? FLOOR_Y - 1 : CEILING_Y + 1;
        spawnParticles(player.x + 8, footY, 1, {
          angle: player.gravityDir === 1 ? -Math.PI * 0.78 : Math.PI * 0.78,
          spread: 0.38,
          minSpeed: 28,
          maxSpeed: 80,
          minSize: 1.4,
          maxSize: 2.6,
          minLife: 0.14,
          maxLife: 0.28,
          colors: ['#2ef2ff', '#9b5cff']
        });
      }
    }
  }

  function update(dt) {
    globalTime += dt;

    if (state === STATE_START) {
      const idleSpeed = 135;
      updateBackground(dt, idleSpeed);
      updatePlayer(dt, idleSpeed, true);
      updateEffects(dt);
      return;
    }

    if (state === STATE_CRASHING) {
      crashElapsedMs += dt * 1000;
      if (hitstopTimer > 0) {
        hitstopTimer = Math.max(0, hitstopTimer - dt);
        updateEffects(dt * 0.25);
      } else {
        updateBackground(dt, currentSpeed * 0.12);
        updateEffects(dt);
      }
      if (crashElapsedMs >= CRASH_LOCK_MS) {
        finishCrashToGameOver();
      }
      return;
    }

    if (state === STATE_GAMEOVER) {
      updateBackground(dt, 40);
      updateEffects(dt);
      return;
    }

    // STATE_PLAYING
    runTime += dt;

    // Fade out first-run control hint
    if (hintTimer > 0) {
      hintTimer -= dt;
      if (hintTimer <= 0) {
        runHintEl.classList.remove('is-visible');
      }
    }

    // Speed progression every 15 seconds
    const targetLevel = Math.floor(runTime / SPEED_INTERVAL);
    const desiredSpeed = Math.min(MAX_SPEED, BASE_SPEED + targetLevel * SPEED_STEP);
    if (targetLevel > speedLevel && desiredSpeed > speedTarget) {
      speedLevel = targetLevel;
      speedStart = currentSpeed;
      speedTarget = desiredSpeed;
      speedRampTimer = SPEED_RAMP_DURATION;
      railPulse = 1;
      showSpeedBanner();
      audio.playSpeedUp();
    }

    if (speedRampTimer > 0) {
      speedRampTimer = Math.max(0, speedRampTimer - dt);
      const t = 1 - speedRampTimer / SPEED_RAMP_DURATION;
      const eased = 1 - Math.pow(1 - t, 3);
      currentSpeed = speedStart + (speedTarget - speedStart) * eased;
    } else {
      currentSpeed = speedTarget;
    }
    if (currentSpeed > maxSpeedReached) maxSpeedReached = currentSpeed;

    // Advance background & distance score
    updateBackground(dt, currentSpeed);
    distance += currentSpeed * dt;
    score = Math.floor(distance / DISTANCE_PER_POINT) + bonusPoints;

    if (score > bestScore) {
      bestScore = score;
      beatBestThisRun = true;
    }

    // Update player
    updatePlayer(dt, currentSpeed, true);

    // Move obstacles & cull off-screen
    for (let i = obstacles.length - 1; i >= 0; i--) {
      const obs = obstacles[i];
      obs.x -= currentSpeed * dt;
      obs.pulse += dt * 4.5;
      if (obs.x + obs.width < -60) {
        if (lastObstacle === obs) lastObstacle = null;
        obstacles.splice(i, 1);
      }
    }

    // Move coins & collect
    const pBox = getPlayerHitbox();
    for (let i = coins.length - 1; i >= 0; i--) {
      const c = coins[i];
      c.x -= currentSpeed * dt;
      c.phase += dt * 5;

      if (!c.collected && rectHitsCircle(pBox, c.x, c.y, COIN_PICKUP_RADIUS)) {
        c.collected = true;
        coinCount += 1;
        bonusPoints += COIN_VALUE;
        score = Math.floor(distance / DISTANCE_PER_POINT) + bonusPoints;
        if (score > bestScore) {
          bestScore = score;
          beatBestThisRun = true;
        }

        if (globalTime - lastCoinTime < 1.35) {
          coinCombo = Math.min(coinCombo + 1, 10);
        } else {
          coinCombo = 0;
        }
        lastCoinTime = globalTime;

        audio.playCoin(coinCombo);
        triggerScorePop();
        spawnParticles(c.x, c.y, 12, {
          minSpeed: 50,
          maxSpeed: 165,
          minSize: 1.8,
          maxSize: 4.0,
          minLife: 0.22,
          maxLife: 0.45,
          colors: ['#ffd84d', '#fff4b0', '#2ef2ff']
        });
        spawnFloatingText(c.x, c.y - 10, `+${COIN_VALUE}`, '#ffd84d');
        coins.splice(i, 1);
        continue;
      }

      if (c.x < -40) {
        coins.splice(i, 1);
      }
    }

    // Spawn upcoming solvable obstacles
    updateSpawner();

    // Check obstacle collisions
    for (const obs of obstacles) {
      if (rectHitsObstacle(pBox, obs)) {
        triggerCrash();
        break;
      }
    }

    updateEffects(dt);
    syncUI();
  }

  /* =====================================================================
   * 12. Rendering (Neon Space Theme)
   * ===================================================================== */
  function roundRectPath(c, x, y, w, h, r) {
    const rr = Math.min(r, w * 0.5, h * 0.5);
    c.beginPath();
    c.moveTo(x + rr, y);
    c.lineTo(x + w - rr, y);
    c.quadraticCurveTo(x + w, y, x + w, y + rr);
    c.lineTo(x + w, y + h - rr);
    c.quadraticCurveTo(x + w, y + h, x + w - rr, y + h);
    c.lineTo(x + rr, y + h);
    c.quadraticCurveTo(x, y + h, x, y + h - rr);
    c.lineTo(x, y + rr);
    c.quadraticCurveTo(x, y, x + rr, y);
    c.closePath();
  }

  function drawBackground() {
    // Deep space sky gradient
    const bgGrad = ctx.createLinearGradient(0, 0, 0, HEIGHT);
    bgGrad.addColorStop(0, '#040511');
    bgGrad.addColorStop(0.24, '#090d28');
    bgGrad.addColorStop(0.5, '#0b0a24');
    bgGrad.addColorStop(0.76, '#120a2c');
    bgGrad.addColorStop(1, '#040511');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);

    // Subtle nebula glow pools
    const neb1 = ctx.createRadialGradient(78, 220, 10, 78, 220, 190);
    neb1.addColorStop(0, 'rgba(46, 242, 255, 0.08)');
    neb1.addColorStop(1, 'rgba(46, 242, 255, 0)');
    ctx.fillStyle = neb1;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);

    const neb2 = ctx.createRadialGradient(290, 420, 10, 290, 420, 210);
    neb2.addColorStop(0, 'rgba(255, 46, 136, 0.09)');
    neb2.addColorStop(1, 'rgba(255, 46, 136, 0)');
    ctx.fillStyle = neb2;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);

    // Distant ringed neon planet
    ctx.save();
    const py = 250;
    const pr = 46;
    const pGrad = ctx.createRadialGradient(planetX - 16, py - 14, 6, planetX, py, pr);
    pGrad.addColorStop(0, 'rgba(130, 88, 255, 0.34)');
    pGrad.addColorStop(0.65, 'rgba(46, 20, 92, 0.25)');
    pGrad.addColorStop(1, 'rgba(12, 8, 32, 0.06)');
    ctx.fillStyle = pGrad;
    ctx.beginPath();
    ctx.arc(planetX, py, pr, 0, Math.PI * 2);
    ctx.fill();

    // Planet ring
    ctx.translate(planetX, py);
    ctx.rotate(-0.28);
    ctx.strokeStyle = 'rgba(46, 242, 255, 0.16)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.ellipse(0, 0, 74, 15, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = 'rgba(255, 46, 136, 0.12)';
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.ellipse(0, 0, 86, 18, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    // Parallax starfield
    for (const layer of starLayers) {
      for (const s of layer.stars) {
        const tw = 0.65 + 0.35 * Math.sin(globalTime * s.twinkleSpeed + s.twinklePhase);
        ctx.globalAlpha = s.alpha * tw;
        ctx.fillStyle = s.color;
        ctx.beginPath();
        ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;

    // Subtle horizontal hyperspace speed streaks inside corridor
    const speedIntensity = clamp((currentSpeed - BASE_SPEED) / (MAX_SPEED - BASE_SPEED), 0, 1);
    for (const st of streaks) {
      ctx.globalAlpha = st.alpha * (0.65 + speedIntensity * 1.15);
      ctx.strokeStyle = st.color;
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.moveTo(st.x, st.y);
      ctx.lineTo(st.x + st.len * (1 + speedIntensity * 0.6), st.y);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // Faint horizon guide grid inside corridor
    ctx.save();
    ctx.strokeStyle = 'rgba(155, 92, 255, 0.065)';
    ctx.lineWidth = 1;
    const gridSpacing = 48;
    const offset = scrollOffset % gridSpacing;
    for (let x = WIDTH - offset; x > -gridSpacing; x -= gridSpacing) {
      ctx.beginPath();
      ctx.moveTo(x, CEILING_Y);
      ctx.lineTo(x, FLOOR_Y);
      ctx.stroke();
    }
    // Midline subtle dash
    ctx.setLineDash([8, 14]);
    ctx.strokeStyle = 'rgba(46, 242, 255, 0.07)';
    ctx.beginPath();
    ctx.moveTo(0, (CEILING_Y + FLOOR_Y) * 0.5);
    ctx.lineTo(WIDTH, (CEILING_Y + FLOOR_Y) * 0.5);
    ctx.stroke();
    ctx.restore();
  }

  function drawRails() {
    const pulseBoost = railPulse * 0.6;

    // Top deck band & bottom deck band with moving perspective chevron ticks
    const topBand = ctx.createLinearGradient(0, 0, 0, CEILING_Y);
    topBand.addColorStop(0, 'rgba(6, 7, 22, 0.92)');
    topBand.addColorStop(1, 'rgba(20, 16, 56, 0.86)');
    ctx.fillStyle = topBand;
    ctx.fillRect(0, 0, WIDTH, CEILING_Y);

    const botBand = ctx.createLinearGradient(0, FLOOR_Y, 0, HEIGHT);
    botBand.addColorStop(0, 'rgba(14, 22, 56, 0.86)');
    botBand.addColorStop(1, 'rgba(5, 6, 18, 0.94)');
    ctx.fillStyle = botBand;
    ctx.fillRect(0, FLOOR_Y, WIDTH, HEIGHT - FLOOR_Y);

    // Moving perspective floor & ceiling grid lines for vivid speed sensation
    const step = 44;
    const off = scrollOffset % step;
    ctx.save();
    ctx.strokeStyle = `rgba(155, 92, 255, ${0.22 + pulseBoost * 0.25})`;
    ctx.lineWidth = 1.25;
    for (let x = -step; x < WIDTH + step; x += step) {
      const gx = x - off;
      // Ceiling ribs angling up
      ctx.beginPath();
      ctx.moveTo(gx, CEILING_Y);
      ctx.lineTo(gx - 20, CEILING_Y - 34);
      ctx.stroke();
      // Floor ribs angling down
      ctx.beginPath();
      ctx.moveTo(gx, FLOOR_Y);
      ctx.lineTo(gx - 20, FLOOR_Y + 34);
      ctx.stroke();
    }
    ctx.restore();

    // Glowing ceiling neon rail
    ctx.save();
    ctx.strokeStyle = `rgba(195, 110, 255, ${0.42 + pulseBoost * 0.45})`;
    ctx.lineWidth = 8 + railPulse * 5;
    ctx.beginPath();
    ctx.moveTo(0, CEILING_Y - 1);
    ctx.lineTo(WIDTH, CEILING_Y - 1);
    ctx.stroke();

    ctx.shadowColor = railPulse > 0.2 ? '#ff2e88' : '#b86bff';
    ctx.shadowBlur = 14 + railPulse * 14;
    ctx.strokeStyle = railPulse > 0.3 ? '#ff9ee0' : '#d2a4ff';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(0, CEILING_Y);
    ctx.lineTo(WIDTH, CEILING_Y);
    ctx.stroke();

    // Glowing floor neon rail
    ctx.shadowBlur = 0;
    ctx.strokeStyle = `rgba(46, 242, 255, ${0.42 + pulseBoost * 0.45})`;
    ctx.lineWidth = 8 + railPulse * 5;
    ctx.beginPath();
    ctx.moveTo(0, FLOOR_Y + 1);
    ctx.lineTo(WIDTH, FLOOR_Y + 1);
    ctx.stroke();

    ctx.shadowColor = railPulse > 0.2 ? '#ff2e88' : '#2ef2ff';
    ctx.shadowBlur = 14 + railPulse * 14;
    ctx.strokeStyle = railPulse > 0.3 ? '#c6fbff' : '#7ef9ff';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(0, FLOOR_Y);
    ctx.lineTo(WIDTH, FLOOR_Y);
    ctx.stroke();
    ctx.restore();
  }

  function drawObstacles() {
    for (const obs of obstacles) {
      const glow = 0.72 + 0.28 * Math.sin(obs.pulse);
      ctx.save();

      if (obs.kind === 'spire') {
        const cx = obs.x + obs.width * 0.5;
        const baseY = obs.side === 'floor' ? FLOOR_Y : CEILING_Y;
        const tipY = obs.side === 'floor' ? obs.y : obs.y + obs.height;
        const dir = obs.side === 'floor' ? 1 : -1;

        ctx.shadowColor = '#ff2e88';
        ctx.shadowBlur = 14 * glow;

        // Outer neon crystalline spire
        const grad = ctx.createLinearGradient(cx, baseY, cx, tipY);
        grad.addColorStop(0, '#5a0e3a');
        grad.addColorStop(0.55, '#ff2e88');
        grad.addColorStop(1, '#ff9ecb');
        ctx.fillStyle = grad;

        ctx.beginPath();
        ctx.moveTo(obs.x, baseY);
        ctx.lineTo(obs.x + obs.width, baseY);
        ctx.lineTo(cx + 3, tipY + dir * 3);
        ctx.lineTo(cx - 3, tipY + dir * 3);
        ctx.closePath();
        ctx.fill();

        // Crisp white-hot rim highlight
        ctx.strokeStyle = '#ffd1e8';
        ctx.lineWidth = 1.6;
        ctx.stroke();

        // Inner energy core line
        ctx.shadowBlur = 0;
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.75)';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.moveTo(cx, baseY - dir * 6);
        ctx.lineTo(cx, tipY + dir * 10);
        ctx.stroke();

        // Base anchor bar
        ctx.fillStyle = '#ff6aa8';
        ctx.fillRect(obs.x - 2, obs.side === 'floor' ? FLOOR_Y - 5 : CEILING_Y, obs.width + 4, 5);
      } else if (obs.kind === 'block') {
        const grad = ctx.createLinearGradient(obs.x, obs.y, obs.x + obs.width, obs.y + obs.height);
        grad.addColorStop(0, '#440b2d');
        grad.addColorStop(0.5, '#b81a62');
        grad.addColorStop(1, '#ff2e7a');

        ctx.shadowColor = '#ff2e88';
        ctx.shadowBlur = 13 * glow;
        ctx.fillStyle = grad;
        roundRectPath(ctx, obs.x, obs.y, obs.width, obs.height, 6);
        ctx.fill();

        ctx.strokeStyle = '#ff9bc6';
        ctx.lineWidth = 2;
        ctx.stroke();

        // Glowing inner reactor window
        ctx.shadowBlur = 0;
        const pad = 7;
        ctx.fillStyle = 'rgba(20, 4, 24, 0.72)';
        roundRectPath(ctx, obs.x + pad, obs.y + pad, obs.width - pad * 2, obs.height - pad * 2, 3);
        ctx.fill();

        // Diagonal hazard stripes
        ctx.save();
        ctx.beginPath();
        roundRectPath(ctx, obs.x + pad + 1, obs.y + pad + 1, obs.width - pad * 2 - 2, obs.height - pad * 2 - 2, 2);
        ctx.clip();
        ctx.strokeStyle = `rgba(255, 110, 165, ${0.42 + 0.25 * glow})`;
        ctx.lineWidth = 4;
        for (let sx = -obs.height; sx < obs.width + obs.height; sx += 12) {
          ctx.beginPath();
          ctx.moveTo(obs.x + sx, obs.y + obs.height);
          ctx.lineTo(obs.x + sx + obs.height * 0.65, obs.y);
          ctx.stroke();
        }
        ctx.restore();
      } else {
        // 'bar' — wide glowing low-profile plasma barrier anchored to rail
        const grad = ctx.createLinearGradient(obs.x, obs.y, obs.x, obs.y + obs.height);
        if (obs.side === 'floor') {
          grad.addColorStop(0, '#ff477e');
          grad.addColorStop(1, '#5d0b34');
        } else {
          grad.addColorStop(0, '#5d0b34');
          grad.addColorStop(1, '#ff477e');
        }

        ctx.shadowColor = '#ff386e';
        ctx.shadowBlur = 14 * glow;
        ctx.fillStyle = grad;
        roundRectPath(ctx, obs.x, obs.y, obs.width, obs.height, 8);
        ctx.fill();

        ctx.strokeStyle = '#ffb3cb';
        ctx.lineWidth = 2;
        ctx.stroke();

        // Pulsing horizontal plasma slit
        ctx.shadowBlur = 0;
        const slitY = obs.y + obs.height * 0.5 - 3;
        ctx.fillStyle = `rgba(255, 240, 248, ${0.65 + 0.35 * glow})`;
        roundRectPath(ctx, obs.x + 8, slitY, obs.width - 16, 6, 3);
        ctx.fill();
      }

      ctx.restore();
    }
  }

  function drawCoins() {
    for (const c of coins) {
      const bob = Math.sin(c.phase) * 3;
      const cy = c.y + bob;
      const spinScale = 0.68 + 0.32 * Math.abs(Math.cos(c.phase * 0.9));

      ctx.save();
      ctx.translate(c.x, cy);

      // Soft outer halo
      const halo = ctx.createRadialGradient(0, 0, 2, 0, 0, 17);
      halo.addColorStop(0, 'rgba(255, 216, 77, 0.52)');
      halo.addColorStop(1, 'rgba(255, 216, 77, 0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(0, 0, 17, 0, Math.PI * 2);
      ctx.fill();

      // Spinning coin body
      ctx.scale(spinScale, 1);
      ctx.shadowColor = '#ffd84d';
      ctx.shadowBlur = 10;
      ctx.fillStyle = '#ffbe2e';
      ctx.strokeStyle = '#fff5bd';
      ctx.lineWidth = 1.8;
      ctx.beginPath();
      ctx.arc(0, 0, COIN_RADIUS, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Inner diamond emblem
      ctx.shadowBlur = 0;
      ctx.fillStyle = '#fffbe0';
      ctx.beginPath();
      ctx.moveTo(0, -4.5);
      ctx.lineTo(3.5, 0);
      ctx.lineTo(0, 4.5);
      ctx.lineTo(-3.5, 0);
      ctx.closePath();
      ctx.fill();

      ctx.restore();
    }
  }

  function drawPlayerTrail() {
    if (player.trail.length < 2) return;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let i = 1; i < player.trail.length; i++) {
      const a = player.trail[i - 1];
      const b = player.trail[i];
      const alpha = Math.max(0, b.life) * (player.grounded ? 0.42 : 0.78);
      ctx.strokeStyle = player.gravityDir === -1
        ? `rgba(184, 114, 255, ${alpha})`
        : `rgba(46, 242, 255, ${alpha})`;
      ctx.lineWidth = Math.max(1, b.life * (player.grounded ? 5 : 10));
      ctx.beginPath();
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawPlayer() {
    if (!player.visible) return;
    drawPlayerTrail();

    const cx = player.x + PLAYER_W * 0.5;
    const cy = player.y + PLAYER_H * 0.5;

    // Squash & stretch juice
    let sx = 1;
    let sy = 1;
    if (player.squashTimer > 0) {
      const t = player.squashTimer / 0.11;
      sx = 1 + t * 0.24;
      sy = 1 - t * 0.22;
    } else if (!player.grounded) {
      const stretch = clamp(Math.abs(player.vy) / MAX_VY, 0, 1) * 0.18;
      sx = 1 - stretch * 0.55;
      sy = 1 + stretch;
    }

    // Clamp minimum scaleY slightly during zero-crossing so sprite stays crisp
    const flipScaleY = player.visualScaleY >= 0
      ? Math.max(0.08, player.visualScaleY)
      : Math.min(-0.08, player.visualScaleY);

    const stride = player.grounded ? Math.sin(player.runPhase) : 0.4;
    const lean = player.grounded ? 0.14 : clamp(player.vy / MAX_VY, -1, 1) * 0.18 * player.gravityDir;
    const bodyAccent = player.gravityDir === -1 ? '#c882ff' : '#2ef2ff';

    ctx.save();
    ctx.translate(cx, cy);
    ctx.scale(sx, flipScaleY * sy);
    ctx.rotate(lean);

    // Subtle ground contact glow when running on rail
    if (player.grounded) {
      ctx.fillStyle = player.gravityDir === -1 ? 'rgba(184, 114, 255, 0.35)' : 'rgba(46, 242, 255, 0.35)';
      ctx.beginPath();
      ctx.ellipse(0, 17, 13, 3.5, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // Jetpack flame
    const flameLen = (player.grounded ? 8 : 13) + Math.sin(globalTime * 48) * 3;
    ctx.fillStyle = bodyAccent;
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    ctx.moveTo(-10, -4);
    ctx.lineTo(-10 - flameLen, 0);
    ctx.lineTo(-10, 5);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;

    // Back leg
    ctx.strokeStyle = '#7398ff';
    ctx.lineWidth = 4.6;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(-2, 6);
    ctx.lineTo(-2 - stride * 8, 16);
    ctx.stroke();

    // Front leg
    ctx.strokeStyle = '#e7f8ff';
    ctx.beginPath();
    ctx.moveTo(2, 6);
    ctx.lineTo(2 + stride * 9, 16);
    ctx.stroke();

    // Jetpack module
    ctx.fillStyle = '#1b2654';
    ctx.strokeStyle = bodyAccent;
    ctx.lineWidth = 1.6;
    roundRectPath(ctx, -13, -7, 7, 14, 2.5);
    ctx.fill();
    ctx.stroke();

    // Torso armor
    ctx.shadowColor = bodyAccent;
    ctx.shadowBlur = 12;
    ctx.fillStyle = '#eef8ff';
    roundRectPath(ctx, -7, -6, 15, 16, 5);
    ctx.fill();

    // Neon chest core stripe
    ctx.shadowBlur = 0;
    ctx.fillStyle = bodyAccent;
    roundRectPath(ctx, -1, -2, 6, 8, 2);
    ctx.fill();

    // Helmet
    ctx.shadowColor = bodyAccent;
    ctx.shadowBlur = 12;
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.arc(1, -11, 8.2, 0, Math.PI * 2);
    ctx.fill();

    // Glowing visor
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#07142e';
    roundRectPath(ctx, 1, -14.5, 8.5, 6.2, 2.8);
    ctx.fill();
    ctx.fillStyle = bodyAccent;
    roundRectPath(ctx, 2.2, -13.5, 6.2, 4.1, 2);
    ctx.fill();

    ctx.restore();
  }

  function drawEffects() {
    // Shockwave rings
    for (const sw of shockwaves) {
      const alpha = Math.max(0, sw.life / sw.maxLife);
      ctx.save();
      ctx.globalAlpha = alpha * 0.85;
      ctx.strokeStyle = sw.color;
      ctx.lineWidth = 2.5 * alpha + 1;
      ctx.beginPath();
      ctx.arc(sw.x, sw.y, sw.radius, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // Particles
    for (const p of particles) {
      const alpha = Math.max(0, p.life / p.maxLife);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.fillStyle = p.color;
      if (p.shape === 'shard') {
        ctx.translate(p.x, p.y);
        ctx.rotate(Math.atan2(p.vy, p.vx));
        ctx.fillRect(-p.size * 0.9, -p.size * 0.35, p.size * 1.8, p.size * 0.7);
      } else {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size * (0.45 + 0.55 * alpha), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    // Floating "+10" texts
    for (const ft of floatingTexts) {
      const alpha = Math.max(0, ft.life / ft.maxLife);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.font = '800 14px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.shadowColor = ft.color;
      ctx.shadowBlur = 10;
      ctx.fillStyle = ft.color;
      ctx.fillText(ft.text, ft.x, ft.y);
      ctx.restore();
    }
  }

  function render() {
    ctx.save();

    // Subtle decaying screen shake on crash
    if (shakeTimer > 0) {
      const intensity = (shakeTimer / SHAKE_DURATION);
      const mag = SHAKE_STRENGTH * intensity * intensity;
      ctx.translate(randRange(-mag, mag), randRange(-mag, mag));
    }

    drawBackground();
    drawRails();
    drawObstacles();
    drawCoins();
    drawPlayer();
    drawEffects();

    // Brief white/magenta impact flash on crash
    if (flashAlpha > 0) {
      ctx.fillStyle = `rgba(255, 86, 150, ${flashAlpha * 0.42})`;
      ctx.fillRect(-20, -20, WIDTH + 40, HEIGHT + 40);
      ctx.fillStyle = `rgba(255, 255, 255, ${flashAlpha * 0.25})`;
      ctx.fillRect(-20, -20, WIDTH + 40, HEIGHT + 40);
    }

    ctx.restore();
  }

  /* =====================================================================
   * 13. Canvas DPR Sizing & Main Loop
   * ===================================================================== */
  function resizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    canvas.width = Math.round(WIDTH * dpr);
    canvas.height = Math.round(HEIGHT * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  let lastFrameTime = 0;
  function frame(now) {
    if (!lastFrameTime) lastFrameTime = now;
    const rawDt = (now - lastFrameTime) / 1000;
    lastFrameTime = now;
    // Clamp dt so tab switches / stutter frames never teleport through hazards
    const dt = Math.min(Math.max(rawDt, 0), 0.05);

    update(dt);
    render();
    requestAnimationFrame(frame);
  }

  /* =====================================================================
   * 14. Input Listeners (Touch, Pointer, Keyboard)
   * ===================================================================== */
  muteBtn.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
  });
  muteBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    audio.toggleMute();
    muteBtn.blur();
  });

  playBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    playBtn.blur();
    startGame();
  });

  restartBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    restartBtn.blur();
    startGame();
  });

  canvas.addEventListener('pointerdown', (e) => {
    // Only respond to primary touch/left-click
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (state === STATE_PLAYING) {
      e.preventDefault();
      flipGravity();
    }
  });

  // Prevent accidental double-tap zoom / scroll inside the stage
  stageEl.addEventListener('touchmove', (e) => {
    e.preventDefault();
  }, { passive: false });

  window.addEventListener('keydown', (e) => {
    if (e.code === 'Space' || e.code === 'ArrowUp' || e.code === 'ArrowDown') {
      e.preventDefault();
    }
    if (e.repeat) return;

    if (e.code === 'Space' || e.code === 'ArrowUp' || e.code === 'ArrowDown') {
      if (state === STATE_PLAYING) {
        flipGravity();
      } else if (e.code === 'Space' && (state === STATE_START || state === STATE_GAMEOVER)) {
        startGame();
      }
    } else if (e.code === 'Enter') {
      if (state === STATE_START || state === STATE_GAMEOVER) {
        startGame();
      }
    } else if (e.code === 'KeyM') {
      audio.toggleMute();
    }
  });

  // Reset frame clock when returning from background tab to avoid sudden jump
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      lastFrameTime = 0;
    }
  });

  window.addEventListener('resize', resizeCanvas);

  /* =====================================================================
   * 15. Boot
   * ===================================================================== */
  initStarfield();
  resizeCanvas();
  updateMuteUI();
  syncUI();
  setScreenVisibility(STATE_START);
  render();
  requestAnimationFrame(frame);
})();
