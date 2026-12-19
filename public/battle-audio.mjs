// 只在用户打开声音后加载本场命中音。只播放跨过的命中点，跳转和后台恢复不补播。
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

export function battleAudio(frames) {
  const cues = hitCues(frames);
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
    const names = new Set(cues.map((cue) => cue.sound));
    await Promise.all(
      [...names].map(async (name) => {
        if (clips.has(name)) return;
        const tone = synthesize(context, name);
        if (tone) {
          clips.set(name, tone);
          return;
        }
        const res = await fetch('/assets/battle-fx/' + name + '.mp3');
        if (!res.ok) throw new Error('音效加载失败');
        clips.set(name, await context.decodeAudioData(await res.arrayBuffer()));
      }),
    );
    enabled = true;
  }
  function play(from, to, speed) {
    if (!enabled || to <= from || to - from > 250 * speed) return;
    for (const { at, sound } of cues) {
      if (at <= from) continue;
      if (at > to) break;
      const source = context.createBufferSource();
      source.buffer = clips.get(sound);
      source.playbackRate.value = speed;
      source.connect(context.destination);
      source.onended = () => active.delete(source);
      active.add(source);
      source.start();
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
