# PostureSense 🧍

> See the problem. Fix it before it hurts.

A **webcam-based posture detection** web app that runs 100% in your browser using Google MediaPipe Pose. No server, no data storage, no installation required.

---

## 🚀 Quick Start

1. **Open `index.html`** in a modern browser (Chrome, Edge, or Firefox).
2. Allow camera access when prompted.
3. Sit in front of the camera so your head and shoulders are visible.
4. (Optional) Click **Calibrate Posture** to set your personal baseline.
5. Work normally — PostureSense will monitor you in the background.

> **Note:** Must be served via a local server or opened from VS Code's Live Server extension for camera permissions to work correctly on most browsers.
>
> In VS Code: Install the **Live Server** extension → right-click `index.html` → **Open with Live Server**

---

## 📁 Project Structure

```
/posturesense
├── index.html     # Layout & UI structure
├── style.css      # Full design system (glassmorphism, animations)
├── script.js      # MediaPipe integration & all posture logic
└── README.md      # This file
```

---

## 🧠 How It Works

### Landmark Detection
MediaPipe Pose detects 33 body landmarks per frame. PostureSense focuses on:
- **Landmark 0** — Nose
- **Landmark 11** — Left Shoulder
- **Landmark 12** — Right Shoulder

### Angle Calculation

```
midShoulder = average(leftShoulder, rightShoulder)
dx = nose.x - midShoulder.x
dy = nose.y - midShoulder.y

lean_angle = atan2(|dx|, -dy) × (180 / π)
```

- `0°` = head directly above shoulders (perfect posture)
- `>20°` (default threshold) = bad posture alert

### EMA Smoothing
Raw angle is smoothed using an Exponential Moving Average to eliminate jitter:
```
smoothed = 0.2 × raw + 0.8 × previous_smoothed
```

### Session Score
```
score = (good_frames / total_frames) × 100
```
- Green: 80–100%
- Yellow: 50–79%
- Red: < 50%

### Alert Logic
- Bad posture must persist for **5 consecutive seconds** before an alert fires
- **15-second cooldown** between alerts to prevent spam
- Alerts auto-dismiss after 4 seconds

---

## ⚙️ Settings

| Setting | Description |
|---|---|
| **Lean Threshold** | Angle (5–40°) above which posture is flagged bad |
| **Alerts** | Toggle toast notifications |
| **Sound** | Audible beep on alert |
| **Skeleton Overlay** | Draw MediaPipe landmarks on video |

---

## ⌨️ Keyboard Shortcuts

| Key | Action |
|-----|--------|
| `C` | Open calibration modal |
| `R` | Reset session stats |

---

## 🔒 Privacy

Everything runs **entirely in your browser**:
- No video is uploaded anywhere
- No data is stored (not even locally)
- No analytics or tracking

---

## 🛠️ Tech Stack

- **HTML5 / CSS3 / Vanilla JavaScript**
- **Google MediaPipe Pose** (via CDN)
- **Web Audio API** (for sound alerts)
- Fonts: [Syne](https://fonts.google.com/specimen/Syne) + [DM Sans](https://fonts.google.com/specimen/DM+Sans) via Google Fonts

---

## 💡 Tips for Best Results

- Use in a **well-lit** environment
- Ensure your **head and both shoulders** are visible
- Sit roughly **arm's length** from the camera
- Run **Calibration** while sitting in your ideal posture for the most accurate readings

---

Made with ❤️ for healthier work habits.