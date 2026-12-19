// 构建时只登记成对的正背面图。动态和静态分别配对，播放时只下载当前出场的一面。
const fullBody = new Set(import.meta.battleSprites ?? []);
const animated = new Set(import.meta.battleGifs ?? []);

export function spritePaths(species, side, pairs = fullBody, gifs = animated) {
  const face = side ? 'front' : 'back';
  const fallback = '/assets/team-icons/' + (side ? '' : 'back/') + species + '.png';
  const base = '/assets/battle-sprites/' + face + '/' + species;
  return {
    face,
    fallback,
    source: pairs.has(species) ? base + '.png' : fallback,
    gif: gifs.has(species) ? base + '.gif' : null,
  };
}

export function showFighter(slot, species, side, allowMotion) {
  const { face, source, gif, fallback } = spritePaths(species, side);
  const image = new Image();
  image.alt = '';
  const choices = [...new Set([allowMotion && gif, source, fallback].filter(Boolean))];
  function load() {
    const url = choices.shift();
    image.className = face;
    if (url !== fallback) image.classList.add('full-body');
    if (url === gif) image.classList.add('animated');
    image.onerror = choices.length ? load : null;
    image.src = url;
  }
  load();
  slot.replaceChildren(image);
}
