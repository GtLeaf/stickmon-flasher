// 构建时收集已有的正背面全身图编号，不在播放时探测文件。
const fullBody = new Set(import.meta.battleSprites ?? []);

export function spritePaths(species, side, pairs = fullBody) {
  const face = side ? 'front' : 'back';
  const fallback = '/assets/team-icons/' + (side ? '' : 'back/') + species + '.png';
  return {
    face,
    fallback,
    source: pairs.has(species) ? '/assets/battle-sprites/' + face + '/' + species + '.png' : fallback,
  };
}

export function showFighter(slot, species, side) {
  const { face, source, fallback } = spritePaths(species, side);
  const image = new Image();
  image.alt = '';
  image.className = face;
  if (source !== fallback) {
    image.classList.add('full-body');
    image.onerror = () => {
      image.onerror = null;
      image.classList.remove('full-body');
      image.src = fallback;
    };
  }
  image.src = source;
  slot.replaceChildren(image);
}
