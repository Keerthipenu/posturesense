/**
 * PostureSense — script.js
 * Webcam-based posture detection using MediaPipe Pose.
 *
 * ANGLE LOGIC:
 *   We measure forward head lean by computing the angle that the
 *   vector from [shoulder-midpoint → nose] makes with the vertical axis.
 *
 *   Formula:
 *     dx = nose.x - midShoulder.x
 *     dy = nose.y - midShoulder.y        (canvas coords, y grows downward)
 *     angle = Math.atan2(Math.abs(dx), -dy) * (180 / Math.PI)
 *
 *   When the head is perfectly upright, dx ≈ 0 → angle ≈ 0°.
 *   As the head leans forward (nose moves away from shoulder midpoint
 *   in the horizontal plane), dx grows → angle grows.
 *
 *   We smooth the raw angle with an exponential moving average (EMA)
 *   to eliminate jitter: smoothed = α * raw + (1-α) * prev_smoothed
 */

'use strict';

/* ── DOM References ──────────────────────────────────────────── */
const videoEl          = document.getElementById('webcam');
const canvasEl         = document.getElementById('poseCanvas');
const ctx              = canvasEl.getContext('2d');
const cameraPlaceholder= document.getElementById('cameraPlaceholder');

// Status elements
const statusOrb        = document.getElementById('statusOrb');
const cameraStatusBadge= document.getElementById('cameraStatusBadge');
const cameraStatusText = document.getElementById('cameraStatusText');
const statusPulseDot   = document.getElementById('statusPulseDot');
const angleValueBig    = document.getElementById('angleValueBig');

// Metrics
const leanAngleDisplay = document.getElementById('leanAngleDisplay');
const postureStatusText= document.getElementById('postureStatusText');
const badPostureDuration=document.getElementById('badPostureDuration');
const leanBarFill      = document.getElementById('leanBarFill');
const statusMetricIcon = document.getElementById('statusMetricIcon');

// Score
const scoreNumber      = document.getElementById('scoreNumber');
const scoreRingProgress= document.getElementById('scoreRingProgress');
const goodFramesEl     = document.getElementById('goodFrames');
const badFramesEl      = document.getElementById('badFrames');

// Settings
const thresholdSlider  = document.getElementById('thresholdSlider');
const thresholdValue   = document.getElementById('thresholdValue');
const alertToggle      = document.getElementById('alertToggle');
const soundToggle      = document.getElementById('soundToggle');
const skeletonToggle   = document.getElementById('skeletonToggle');
const soundToggleBtn   = document.getElementById('soundToggleBtn');

// Calibration
const calibrateBtn     = document.getElementById('calibrateBtn');
const calibrationModal = document.getElementById('calibrationModal');
const calibStartBtn    = document.getElementById('calibStartBtn');
const calibCancelBtn   = document.getElementById('calibCancelBtn');
const calibCountdown   = document.getElementById('calibCountdown');
const calibrationBadge = document.getElementById('calibrationBadge');
const calibrationText  = document.getElementById('calibrationText');

// Timer
const sessionTimerEl   = document.getElementById('sessionTimer');
const resetBtn         = document.getElementById('resetBtn');

// Toast
const toastContainer   = document.getElementById('toastContainer');

/* ── State ───────────────────────────────────────────────────── */
let threshold       = 20;       // degrees
let alertsEnabled   = true;
let soundEnabled    = false;
let skeletonEnabled = true;

let smoothedAngle   = 0;        // EMA-smoothed angle
const EMA_ALPHA     = 0.2;      // smoothing factor (lower = more smoothing)

let isGoodPosture   = true;
let badPostureStart = null;     // timestamp when bad posture began
let badPostureSec   = 0;
let alertCooldown   = false;    // prevent spam alerts

let goodFrameCount  = 0;
let badFrameCount   = 0;

let calibratedBaseline = null;  // offset from calibration
let isCalibrating   = false;
let calibSamples    = [];

// Session timer
let sessionStartTime = Date.now();
let sessionInterval;

// AudioContext for sound
let audioCtx = null;

/* ── Circumference of score ring (r=50, C=2πr) ───────────────── */
const RING_CIRCUMFERENCE = 2 * Math.PI * 50; // ≈ 314.16

/* ── Init MediaPipe Pose ─────────────────────────────────────── */
const pose = new Pose({
  locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/pose/${file}`
});

pose.setOptions({
  modelComplexity: 1,
  smoothLandmarks: true,
  enableSegmentation: false,
  smoothSegmentation: false,
  minDetectionConfidence: 0.6,
  minTrackingConfidence: 0.5
});

pose.onResults(onPoseResults);

/* ── Start Camera ────────────────────────────────────────────── */
const camera = new Camera(videoEl, {
  onFrame: async () => {
    await pose.send({ image: videoEl });
  },
  width: 1280,
  height: 720
});

camera.start().then(() => {
  cameraPlaceholder.classList.add('hidden');
}).catch((err) => {
  console.error('Camera error:', err);
  cameraStatusText.textContent = 'Camera Error';
  showToast('Camera Error', 'Could not access webcam. Check permissions.', 'err');
});

/* ── Main Pose Result Handler ────────────────────────────────── */
function onPoseResults(results) {
  // Match canvas size to video
  canvasEl.width  = videoEl.videoWidth  || 1280;
  canvasEl.height = videoEl.videoHeight || 720;

  ctx.clearRect(0, 0, canvasEl.width, canvasEl.height);

  if (!results.poseLandmarks) {
    setIdleState();
    return;
  }

  const lm = results.poseLandmarks;

  // MediaPipe landmark indices:
  // 0  = nose
  // 11 = left shoulder
  // 12 = right shoulder
  const nose        = lm[0];
  const leftShoulder= lm[11];
  const rightShoulder=lm[12];

  // Check visibility — skip if landmarks are off-screen
  if (nose.visibility < 0.3 || leftShoulder.visibility < 0.3 || rightShoulder.visibility < 0.3) {
    setIdleState();
    return;
  }

  // Shoulder midpoint
  const midShoulderX = (leftShoulder.x + rightShoulder.x) / 2;
  const midShoulderY = (leftShoulder.y + rightShoulder.y) / 2;

  /**
   * ANGLE CALCULATION
   * We work in normalized [0,1] coords from MediaPipe.
   * dx = horizontal offset of nose from shoulder midpoint
   * dy = vertical offset (nose is above shoulders, so dy is negative in screen coords)
   *
   * angle = atan2(|dx|, -dy) → 0° when perfectly upright
   *
   * Apply calibration offset if available.
   */
  const dx    = nose.x - midShoulderX;
  const dy    = nose.y - midShoulderY;  // negative when nose is above shoulders
  let rawAngle = Math.atan2(Math.abs(dx), -dy) * (180 / Math.PI);

  // Subtract calibrated baseline
  if (calibratedBaseline !== null) {
    rawAngle = Math.max(0, rawAngle - calibratedBaseline);
  }

  // Collect calibration samples
  if (isCalibrating) {
    calibSamples.push(rawAngle);
  }

  // EMA smoothing
  smoothedAngle = EMA_ALPHA * rawAngle + (1 - EMA_ALPHA) * smoothedAngle;
  const displayAngle = Math.round(smoothedAngle * 10) / 10;

  // Draw skeleton overlay
  if (skeletonEnabled) {
    drawSkeleton(results, lm, midShoulderX, midShoulderY, nose);
  }

  // Update posture state
  updatePostureState(displayAngle);

  // Update UI
  updateAngleUI(displayAngle);
}

/* ── Draw Skeleton & Lean Line ───────────────────────────────── */
function drawSkeleton(results, lm, midX, midY, nose) {
  const W = canvasEl.width;
  const H = canvasEl.height;

  // Draw full pose connections using MediaPipe drawing utils
  drawConnectors(ctx, results.poseLandmarks, POSE_CONNECTIONS, {
    color: 'rgba(255,255,255,0.15)',
    lineWidth: 1.5
  });

  // Draw landmark dots
  drawLandmarks(ctx, results.poseLandmarks, {
    color: 'rgba(79,142,247,0.7)',
    fillColor: 'rgba(79,142,247,0.4)',
    radius: 3,
    lineWidth: 1
  });

  // Draw the lean line: shoulder midpoint → nose
  const sx = midX * W;
  const sy = midY * H;
  const nx = nose.x * W;
  const ny = nose.y * H;

  const isGood = smoothedAngle <= threshold;
  const lineColor = isGood ? 'rgba(34,217,160,0.85)' : 'rgba(255,79,109,0.85)';

  // Glow effect
  ctx.save();
  ctx.shadowBlur = 12;
  ctx.shadowColor = isGood ? 'rgba(34,217,160,0.6)' : 'rgba(255,79,109,0.6)';

  // Draw line
  ctx.beginPath();
  ctx.moveTo(sx, sy);
  ctx.lineTo(nx, ny);
  ctx.strokeStyle = lineColor;
  ctx.lineWidth = 3;
  ctx.lineCap = 'round';
  ctx.stroke();

  // Draw shoulder midpoint circle
  ctx.beginPath();
  ctx.arc(sx, sy, 8, 0, Math.PI * 2);
  ctx.fillStyle = lineColor;
  ctx.fill();

  // Draw nose circle
  ctx.beginPath();
  ctx.arc(nx, ny, 6, 0, Math.PI * 2);
  ctx.fillStyle = lineColor;
  ctx.fill();

  ctx.restore();

  // Draw shoulder line (left to right shoulder)
  const lx = lm[11].x * W;
  const ly = lm[11].y * H;
  const rx = lm[12].x * W;
  const ry = lm[12].y * H;

  ctx.save();
  ctx.shadowBlur = 8;
  ctx.shadowColor = 'rgba(79,142,247,0.5)';
  ctx.beginPath();
  ctx.moveTo(lx, ly);
  ctx.lineTo(rx, ry);
  ctx.strokeStyle = 'rgba(79,142,247,0.7)';
  ctx.lineWidth = 2.5;
  ctx.lineCap = 'round';
  ctx.stroke();
  ctx.restore();
}

/* ── Update Posture State ────────────────────────────────────── */
function updatePostureState(angle) {
  const bad = angle > threshold;

  if (bad) {
    isGoodPosture = false;
    if (!badPostureStart) badPostureStart = Date.now();

    badPostureSec = Math.floor((Date.now() - badPostureStart) / 1000);
    badFrameCount++;

    // Trigger alert after 5 consecutive bad seconds
    if (badPostureSec >= 5 && !alertCooldown) {
      triggerAlert();
      alertCooldown = true;
      setTimeout(() => { alertCooldown = false; }, 15000); // 15s cooldown
    }

  } else {
    isGoodPosture = true;
    badPostureStart = null;
    badPostureSec   = 0;
    goodFrameCount++;
  }

  updateScoreDisplay();
  updateBadDuration();
}

/* ── Update UI based on angle ────────────────────────────────── */
function updateAngleUI(angle) {
  const isGood = angle <= threshold;
  const isMarginal = angle > threshold * 0.8 && angle <= threshold;

  // Big angle overlay
  animateNumber(angleValueBig, angle + '°', isGood ? 'color-good' : 'color-bad');

  // Metrics card
  animateNumber(leanAngleDisplay, angle + '');
  if (isGood) {
    leanAngleDisplay.className = 'metric-value color-good';
    postureStatusText.textContent = 'Good Posture ✓';
    postureStatusText.className = 'metric-value status-text color-good';
    statusMetricIcon.style.background = 'rgba(34,217,160,0.12)';
    statusMetricIcon.style.borderColor = 'rgba(34,217,160,0.25)';
    statusMetricIcon.style.color = 'var(--accent-green)';
  } else {
    leanAngleDisplay.className = 'metric-value color-bad';
    postureStatusText.textContent = 'Lean > ' + Math.round(threshold) + '°';
    postureStatusText.className = 'metric-value status-text color-bad';
    statusMetricIcon.style.background = 'rgba(255,79,109,0.1)';
    statusMetricIcon.style.borderColor = 'rgba(255,79,109,0.2)';
    statusMetricIcon.style.color = 'var(--accent-red)';
  }

  // Lean bar fill (0-40° range)
  const pct = Math.min(100, (angle / 40) * 100);
  leanBarFill.style.width = pct + '%';
  leanBarFill.style.background = isGood
    ? (isMarginal ? 'var(--accent-yellow)' : 'var(--accent-green)')
    : 'var(--accent-red)';

  // Camera status badge
  if (isGood) {
    cameraStatusBadge.className = 'camera-status-badge good';
    cameraStatusText.textContent = 'Good Posture';
    statusPulseDot.style.background = 'var(--accent-green)';
  } else {
    cameraStatusBadge.className = 'camera-status-badge bad';
    cameraStatusText.textContent = 'Lean > ' + Math.round(threshold) + '°';
  }

  // Global status orb
  if (isGood) {
    statusOrb.className = 'status-orb';
  } else {
    statusOrb.className = 'status-orb bad';
  }
}

/* ── Idle State (no landmarks detected) ─────────────────────── */
function setIdleState() {
  cameraStatusBadge.className = 'camera-status-badge';
  cameraStatusText.textContent = 'No pose detected';
  statusPulseDot.style.background = 'var(--text-muted)';
  angleValueBig.textContent = '—';
  angleValueBig.className = 'angle-value-big color-idle';
  postureStatusText.textContent = 'Waiting…';
  postureStatusText.className = 'metric-value status-text color-idle';
  leanAngleDisplay.textContent = '—';
  statusOrb.className = 'status-orb idle';
}

/* ── Score Display ───────────────────────────────────────────── */
function updateScoreDisplay() {
  const total = goodFrameCount + badFrameCount;
  if (total === 0) return;

  const score = Math.round((goodFrameCount / total) * 100);
  animateNumber(scoreNumber, score + '');

  // Update ring progress (dashoffset: 0 = full, 314 = empty)
  const offset = RING_CIRCUMFERENCE * (1 - score / 100);
  scoreRingProgress.style.strokeDashoffset = offset;

  // Color the ring
  let strokeColor;
  if (score >= 80) {
    strokeColor = 'url(#scoreGrad)';
    scoreNumber.className = 'score-number color-good';
  } else if (score >= 50) {
    strokeColor = 'var(--accent-yellow)';
    scoreNumber.className = 'score-number color-warn';
  } else {
    strokeColor = 'var(--accent-red)';
    scoreNumber.className = 'score-number color-bad';
  }
  scoreRingProgress.style.stroke = strokeColor;

  goodFramesEl.textContent = goodFrameCount;
  badFramesEl.textContent  = badFrameCount;
}

/* ── Bad Duration Counter ────────────────────────────────────── */
function updateBadDuration() {
  badPostureDuration.textContent = badPostureSec;
  if (badPostureSec >= 5) {
    badPostureDuration.className = 'metric-value color-bad';
  } else if (badPostureSec > 0) {
    badPostureDuration.className = 'metric-value color-warn';
  } else {
    badPostureDuration.className = 'metric-value';
  }
}

/* ── Alert Trigger ───────────────────────────────────────────── */
function triggerAlert() {
  if (alertsEnabled) {
    showToast('Posture Alert', 'Sit straight! You\'re leaning too far forward.', 'warn');
  }
  if (soundEnabled) {
    playAlertSound();
  }
}

/* ── Toast System ────────────────────────────────────────────── */
function showToast(title, message, type = 'warn') {
  const icons = {
    warn: '⚠️',
    err:  '❌',
    ok:   '✅'
  };

  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `
    <div class="toast-icon">${icons[type] || '🔔'}</div>
    <div class="toast-body">
      <span class="toast-title">${title}</span>
      <span class="toast-msg">${message}</span>
    </div>
    <button class="toast-close" onclick="dismissToast(this.parentElement)">✕</button>
  `;

  toastContainer.appendChild(toast);

  // Trigger animation
  requestAnimationFrame(() => {
    requestAnimationFrame(() => toast.classList.add('show'));
  });

  // Auto-dismiss after 4 seconds
  setTimeout(() => dismissToast(toast), 4000);
}

function dismissToast(toast) {
  if (!toast || toast._dismissing) return;
  toast._dismissing = true;
  toast.classList.remove('show');
  toast.classList.add('hide');
  setTimeout(() => toast.remove(), 300);
}

/* ── Sound Alert ─────────────────────────────────────────────── */
function playAlertSound() {
  try {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();

    // Simple two-tone beep
    const osc1 = audioCtx.createOscillator();
    const osc2 = audioCtx.createOscillator();
    const gain = audioCtx.createGain();

    osc1.connect(gain);
    osc2.connect(gain);
    gain.connect(audioCtx.destination);

    osc1.frequency.value = 880;
    osc2.frequency.value = 660;
    gain.gain.setValueAtTime(0.15, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + 0.5);

    osc1.start(audioCtx.currentTime);
    osc2.start(audioCtx.currentTime + 0.08);
    osc1.stop(audioCtx.currentTime + 0.4);
    osc2.stop(audioCtx.currentTime + 0.5);
  } catch(e) {
    console.warn('AudioContext error:', e);
  }
}

/* ── Animated Number Update ──────────────────────────────────── */
function animateNumber(el, newVal, colorClass) {
  if (el.textContent === newVal) return;
  el.textContent = newVal;
  if (colorClass) el.className = el.className.replace(/color-\w+/g, '') + ' ' + colorClass;
  el.classList.remove('num-pop');
  void el.offsetWidth; // reflow
  el.classList.add('num-pop');
}

/* ── Session Timer ───────────────────────────────────────────── */
function startSessionTimer() {
  sessionStartTime = Date.now();
  clearInterval(sessionInterval);
  sessionInterval = setInterval(() => {
    const elapsed = Date.now() - sessionStartTime;
    const mins = Math.floor(elapsed / 60000);
    const secs = Math.floor((elapsed % 60000) / 1000);
    sessionTimerEl.textContent =
      String(mins).padStart(2,'0') + ':' + String(secs).padStart(2,'0');
  }, 1000);
}

/* ── Reset Session ───────────────────────────────────────────── */
function resetSession() {
  goodFrameCount   = 0;
  badFrameCount    = 0;
  badPostureStart  = null;
  badPostureSec    = 0;
  alertCooldown    = false;
  smoothedAngle    = 0;

  scoreNumber.textContent = '100';
  goodFramesEl.textContent = '0';
  badFramesEl.textContent  = '0';
  scoreRingProgress.style.strokeDashoffset = '0';
  badPostureDuration.textContent = '0';

  startSessionTimer();
  showToast('Session Reset', 'Your session stats have been cleared.', 'ok');
}

/* ── Calibration ─────────────────────────────────────────────── */
calibrateBtn.addEventListener('click', () => {
  calibrationModal.classList.add('open');
  calibCountdown.textContent = '';
  calibStartBtn.disabled = false;
});

calibCancelBtn.addEventListener('click', () => {
  calibrationModal.classList.remove('open');
  isCalibrating = false;
  calibSamples  = [];
});

calibStartBtn.addEventListener('click', () => {
  calibStartBtn.disabled = true;
  calibSamples  = [];
  isCalibrating = true;

  let count = 3;
  calibCountdown.textContent = count;

  const interval = setInterval(() => {
    count--;
    if (count > 0) {
      calibCountdown.textContent = count;
      calibCountdown.style.transform = 'scale(1.3)';
      setTimeout(() => { calibCountdown.style.transform = 'scale(1)'; }, 150);
    } else {
      clearInterval(interval);
      calibCountdown.textContent = '✓';
      isCalibrating = false;

      // Average the collected samples
      if (calibSamples.length > 0) {
        calibratedBaseline = calibSamples.reduce((a, b) => a + b, 0) / calibSamples.length;
        smoothedAngle = 0;
        calibrationBadge.classList.add('calibrated');
        calibrationText.textContent = 'Calibrated';
        showToast('Calibration Complete', 'Baseline set at ' + calibratedBaseline.toFixed(1) + '°.', 'ok');
      } else {
        showToast('Calibration Failed', 'No pose detected. Try again.', 'err');
      }

      setTimeout(() => {
        calibrationModal.classList.remove('open');
        calibCountdown.textContent = '';
        calibSamples = [];
      }, 800);
    }
  }, 1000);
});

/* ── Settings Listeners ──────────────────────────────────────── */
thresholdSlider.addEventListener('input', () => {
  threshold = parseInt(thresholdSlider.value);
  thresholdValue.textContent = threshold + '°';
  alertCooldown = false; // reset cooldown on threshold change
});

alertToggle.addEventListener('change', () => {
  alertsEnabled = alertToggle.checked;
});

soundToggle.addEventListener('change', () => {
  soundEnabled = soundToggle.checked;
  soundToggleBtn.classList.toggle('active', soundEnabled);
  // Sync the icon btn with the settings toggle
  updateSoundIcon();
});

soundToggleBtn.addEventListener('click', () => {
  soundToggle.checked = !soundToggle.checked;
  soundEnabled = soundToggle.checked;
  soundToggleBtn.classList.toggle('active', soundEnabled);
  updateSoundIcon();
});

function updateSoundIcon() {
  const icon = document.getElementById('soundIcon');
  if (soundEnabled) {
    icon.innerHTML = '<path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/>';
  } else {
    icon.innerHTML = '<path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/>';
  }
}

skeletonToggle.addEventListener('change', () => {
  skeletonEnabled = skeletonToggle.checked;
});

resetBtn.addEventListener('click', resetSession);

/* ── Keyboard Shortcut: 'C' to calibrate, 'R' to reset ──────── */
document.addEventListener('keydown', (e) => {
  if (e.key === 'c' || e.key === 'C') calibrateBtn.click();
  if (e.key === 'r' || e.key === 'R') resetSession();
});

/* ── Boot ────────────────────────────────────────────────────── */
startSessionTimer();
showToast('PostureSense Ready', 'Sit in front of your camera and start your session.', 'ok');