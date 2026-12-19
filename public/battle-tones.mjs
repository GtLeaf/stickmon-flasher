// 短音的起止频率、毫秒数、噪声比例、泛音频率倍数和颤音频率。只在开启声音时合成本场用到的音色。
const tones = {
  blast: [145, 32, 285, 0.78, 1.6, 0],
  bubble: [390, 1140, 165, 0.04, 2, 17],
  buzz: [218, 113, 174, 0.2, 3, 43],
  chime: [1175, 1568, 243, 0, 1.5, 0],
  dragon: [222, 60, 262, 0.34, 1.49, 29],
  drain: [780, 340, 205, 0.04, 1.25, 13],
  grow: [293, 587, 176, 0.02, 2, 9],
  heal: [659, 988, 267, 0, 1.5, 8],
  ice: [1880, 840, 177, 0.22, 1.87, 31],
  jaw: [206, 83, 129, 0.49, 2.5, 18],
  metal: [865, 480, 182, 0.19, 2.73, 0],
  mind: [492, 731, 227, 0.04, 1.34, 19],
  pulse: [387, 156, 158, 0.07, 2, 22],
  quake: [97, 40, 314, 0.35, 1.5, 16],
  ray: [1220, 266, 197, 0.12, 2, 31],
  rock: [164, 47, 186, 0.52, 1.72, 25],
  slam: [178, 43, 148, 0.27, 2, 0],
  sleep: [494, 370, 295, 0, 2, 5],
  slice: [2300, 540, 113, 0.6, 1.8, 0],
  surge: [177, 350, 236, 0.67, 2, 8],
  thunder: [165, 44, 295, 0.63, 2, 22],
  venom: [495, 220, 205, 0.21, 1.32, 26],
  vine: [496, 92, 118, 0.34, 2, 0],
  voice: [340, 440, 225, 0.11, 2.5, 37],
  water: [505, 213, 152, 0.48, 1.33, 17],
  wind: [317, 224, 225, 0.91, 1.25, 0],
  zip: [1560, 338, 91, 0.25, 1.5, 0],
};

export function synthesize(context, name) {
  const profile = tones[name];
  if (!profile) return null;
  const [start, end, ms, noise, ratio, vibrato] = profile;
  const rate = 24000;
  const buffer = context.createBuffer(1, Math.round((rate * ms) / 1000), rate);
  const samples = buffer.getChannelData(0);
  let phase = 0,
    seed = 123,
    filtered = 0;
  for (let i = 0; i < samples.length; i++) {
    const t = i / samples.length;
    phase += (2 * Math.PI * (end + (start - end) * (1 - t) ** 3)) / rate;
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    filtered += (seed / 2147483648 - 1 - filtered) * Math.min(0.94, start / 1800 + 0.14);
    const wave = Math.sin(phase) * 0.7 + Math.sin(phase * ratio) * 0.3;
    const tremolo = vibrato ? 0.74 + 0.26 * Math.cos((2 * Math.PI * vibrato * i) / rate) : 1;
    const envelope = Math.min(1, i / 72) * (1 - t) ** 2 * tremolo;
    samples[i] = 0.44 * envelope * (wave * (1 - noise) + filtered * noise);
  }
  return buffer;
}
