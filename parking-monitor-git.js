const fetch = (...args) => import('node-fetch').then(({default: fetch}) => fetch(...args));
const sharp = require('sharp');

// ─── GLOBAL CONFIG ────────────────────────────────────────────────────────────
const ANTHROPIC_KEY = process.env.ANTHROPIC_KEY || 'YOUR_API_KEY_HERE';
const POLL_INTERVAL = 5000;   // milliseconds
const ACTIVE_START  = 5;      // 5am
const ACTIVE_END    = 23;     // 11pm
const WEBHOOK_PORT  = 63743;
const COOLDOWN      = 10000;  // 10 seconds between triggers
const CONFIRM_WAIT  = 5000;   // 5 seconds to confirm trigger
const PROMPT        = 'Is there a car parked in this spot? Reply with one word only: "occupied" or "free".';

// ─── CAMERAS ─────────────────────────────────────────────────────────────────
const CAMERAS = {
  rear: {
    name: 'Rear',
    ip: process.env.REAR_CAMERA_IP || 'REAR_CAMERA_IP',
    user: process.env.CAMERA_USER || 'admin',
    pass: process.env.CAMERA_PASS || 'YOUR_CAMERA_PASSWORD',
    lastAlarmState: -1,
    lastTriggerTime: 0,
    offline: false,
    spots: {
      1: { id: 'REAR_SPOT_1_ID', x: 0, y: 0, w: 0, h: 0 },
      2: { id: 'REAR_SPOT_2_ID', x: 0, y: 0, w: 0, h: 0 },
      3: { id: 'REAR_SPOT_3_ID', x: 0, y: 0, w: 0, h: 0 },
      4: { id: 'REAR_SPOT_4_ID', x: 0, y: 0, w: 0, h: 0 },
      5: { id: 'REAR_SPOT_5_ID', x: 0, y: 0, w: 0, h: 0 },
    }
  },
  front: {
    name: 'Front',
    ip: process.env.FRONT_CAMERA_IP || 'FRONT_CAMERA_IP',
    user: process.env.CAMERA_USER || 'admin',
    pass: process.env.CAMERA_PASS || 'YOUR_CAMERA_PASSWORD',
    lastAlarmState: -1,
    lastTriggerTime: 0,
    offline: false,
    spots: {
      1: { id: 'FRONT_SPOT_1_ID', x: 0, y: 0, w: 0, h: 0 },
      2: { id: 'FRONT_SPOT_2_ID', x: 0, y: 0, w: 0, h: 0 },
      3: { id: 'FRONT_SPOT_3_ID', x: 0, y: 0, w: 0, h: 0 },
      4: { id: 'FRONT_SPOT_4_ID', x: 0, y: 0, w: 0, h: 0 },
      5: { id: 'FRONT_SPOT_5_ID', x: 0, y: 0, w: 0, h: 0 },
    }
  }
};
// ─────────────────────────────────────────────────────────────────────────────

function isActiveHours() {
  const hour = new Date().getHours();
  return hour >= ACTIVE_START && hour < ACTIVE_END;
}

async function getAiState(cam) {
  const url = `http://${cam.ip}/api.cgi?cmd=GetAiState&channel=0&user=${cam.user}&password=${cam.pass}`;
  const res = await fetch(url);
  const json = await res.json();
  return json[0].value.vehicle.alarm_state;
}

async function getSnapshot(cam) {
  const url = `http://${cam.ip}/cgi-bin/api.cgi?cmd=Snap&channel=0&rs=abc&user=${cam.user}&password=${cam.pass}`;
  const res = await fetch(url);
  const buffer = await res.arrayBuffer();
  return Buffer.from(buffer);
}

async function cropSpot(imageBuffer, spot) {
  return await sharp(imageBuffer)
    .extract({ left: spot.x, top: spot.y, width: spot.w, height: spot.h })
    .jpeg()
    .toBuffer();
}

async function analyseSpot(croppedBuffer) {
  const base64 = croppedBuffer.toString('base64');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 16,
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: base64 } },
          { type: 'text', text: PROMPT }
        ]
      }]
    })
  });
  const data = await res.json();
  const text = data.content[0].text.trim().toLowerCase();
  return text.includes('occupied') ? 'occupied' : 'free';
}

async function updateSensor(spotId, isOccupied) {
  const value = isOccupied ? 'false' : 'true';
  const url = `http://localhost:${WEBHOOK_PORT}/?id=${spotId}&set=On&value=${value}`;
  await fetch(url);
}

async function scanCamera(cam) {
  const imageBuffer = await getSnapshot(cam);
  for (const [spotNum, spot] of Object.entries(cam.spots)) {
    const cropped = await cropSpot(imageBuffer, spot);
    const status = await analyseSpot(cropped);
    const isOccupied = status === 'occupied';
    await updateSensor(spot.id, isOccupied);
    console.log(`  ${cam.name} Spot ${spotNum}: ${isOccupied ? '🔴 Occupied' : '🟢 Free'}`);
  }
  console.log(`✅ [${cam.name}] All spots updated`);
}

async function poll(cam) {
  if (!isActiveHours()) return;

  try {
    const alarmState = await getAiState(cam);

    if (cam.offline) {
      console.log(`🔄 [${cam.name}] Camera back online!`);
      cam.offline = false;
    }

    if (alarmState !== cam.lastAlarmState) {
      const now = Date.now();
      if (now - cam.lastTriggerTime < COOLDOWN) {
        cam.lastAlarmState = alarmState;
        return;
      }

      console.log(`\n🚗 [${cam.name}] Vehicle detected, waiting to confirm...`);
      await new Promise(r => setTimeout(r, CONFIRM_WAIT));
      const confirmState = await getAiState(cam);
      if (confirmState !== alarmState) {
        console.log(`🚦 [${cam.name}] False trigger, ignoring...`);
        cam.lastAlarmState = confirmState;
        return;
      }

      cam.lastTriggerTime = now;
      cam.lastAlarmState = alarmState;

      console.log(`✅ [${cam.name}] Confirmed! Analysing spots...`);
      await scanCamera(cam);
    }
  } catch (e) {
    if (!cam.offline) {
      console.error(`⚠️  [${cam.name}] Camera offline:`, e.message);
      cam.offline = true;
    }
  }
}

async function startupScan() {
  console.log('\n🌅 Running startup scan for all cameras...');
  await Promise.all([
    scanCamera(CAMERAS.rear),
    scanCamera(CAMERAS.front)
  ]);
}

console.log('🅿️  Parking monitor started...');
console.log(`⏰ Active hours: ${ACTIVE_START}:00 - ${ACTIVE_END}:00`);
console.log(`📡 Polling every ${POLL_INTERVAL / 1000} seconds\n`);

startupScan();

setInterval(() => poll(CAMERAS.rear),  POLL_INTERVAL);
setInterval(() => poll(CAMERAS.front), POLL_INTERVAL);
poll(CAMERAS.rear);
poll(CAMERAS.front);
