// 只在用户打开声音后加载本场命中音。只播放跨过的命中点，跳转和后台恢复不补播。
import pack from './battle-v22.json' with { type: 'json' };
import { synthesize } from './battle-tones.mjs';

export function hitCues(frames) {
  const cues = [];
  for (const step of frames) {
    if (!step.freeze && !(step.visual?.status && step.success)) continue;
    const sound = step.visual?.sound ?? 'hit';
    if (step.firstKickAt != null) cues.push({ at: step.start + step.firstKickAt, sound });
    for (const at of step.strikes ?? [step.contact]) cues.push({ at: step.start + at, sound });
  }
  return cues;
}

// PBS 音效以出招帧为起点，按命中点前后分别换算为录像毫秒。
// 二连踢及随机连击使用切好的单击原音，按录像逐击触发。
export function soundCues(frames) {
  const cues = [];
  for (const step of frames) {
    const hits = hitCues([step]);
    if (!hits.length) continue;
    const spec = pack.cues[step.move];
    const add = (at, sound, volume = 90, pitch = 100) =>
      cues.push({
        at,
        sound,
        fallback: hits[0].sound,
        volume: volume / 100,
        pitch: pitch / 100,
        limit: Math.max(80, step.start + step.ms - at - 30),
      });
    if (!spec || step.strikes || step.move === 24 || step.visual.multi) {
      for (const { at, sound } of hits) add(at, spec?.[2][0][1] ?? pack.sounds[sound]);
      continue;
    }
    const [hit, end, plays] = spec;
    for (const [at, sound, volume, pitch] of plays) {
      const offset =
        at <= hit ? step.visual.launch * (at / hit - 1) : step.freeze + ((at - hit) / (end - hit)) * step.drain;
      add(step.start + step.contact + offset, sound, volume, pitch);
    }
  }
  return cues.sort((a, b) => a.at - b.at);
}

export function battleAudio(frames) {
  const cues = soundCues(frames);
  const clips = new Map();
  const active = new Set();
  let context;
  let enabled = false;
  function stop() {
    for (const source of active) source.stop();
    active.clear();
  }
  async function enable() {
    context ??= new AudioContext();
    await context.resume();
    const names = new Map(cues.map((c) => [c.sound, c.fallback]));
    await Promise.all(
      [...names].map(async ([name, fallback]) => {
        if (clips.has(name)) return;
        try {
          const res = await fetch('/assets/battle-fx/v22/' + pack.clips[name]);
          if (!res.ok) throw new Error('音效资源缺失');
          clips.set(name, await context.decodeAudioData(await res.arrayBuffer()));
          return;
        } catch {
          // 单个资源不可用时退回该音色，不影响同场其他招式。
        }
        const tone = synthesize(context, fallback);
        if (tone) {
          clips.set(name, tone);
          return;
        }
        const res = await fetch('/assets/battle-fx/' + fallback + '.mp3');
        if (!res.ok) throw new Error('音效加载失败');
        clips.set(name, await context.decodeAudioData(await res.arrayBuffer()));
      }),
    );
    enabled = true;
  }
  function play(from, to, speed) {
    if (!enabled || to <= from || to - from > 250 * speed) return;
    for (const { at, sound, volume, pitch, limit } of cues) {
      if (at <= from) continue;
      if (at > to) break;
      const source = context.createBufferSource();
      source.buffer = clips.get(sound);
      source.playbackRate.value = speed * pitch;
      const gain = context.createGain();
      const stopAt = context.currentTime + limit / (speed * 1000);
      gain.gain.setValueAtTime(volume * 0.62, context.currentTime);
      gain.gain.setValueAtTime(volume * 0.62, stopAt - 0.02);
      gain.gain.linearRampToValueAtTime(0, stopAt);
      source.connect(gain);
      gain.connect(context.destination);
      source.onended = () => active.delete(source);
      active.add(source);
      source.start(0, Math.min(0.04, source.buffer.duration / 4));
      source.stop(stopAt);
    }
  }
  function mute() {
    enabled = false;
    stop();
  }
  function close() {
    mute();
    context?.close();
  }
  return { enable, mute, stop, play, close };
}
