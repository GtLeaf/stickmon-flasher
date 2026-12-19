// 240 × 216 战斗画布共用的绘制工具。
export const tau = Math.PI * 2;
export const clamp = (x) => Math.max(0, Math.min(1, x));

export function line(c, x, y, X, Y, color, width = 1) {
  c.strokeStyle = color;
  c.lineWidth = width;
  c.beginPath();
  c.moveTo(x, y);
  c.lineTo(X, Y);
  c.stroke();
}
export function ring(c, x, y, radius, color, width = 1, aspect = 1, start = 0, span = tau) {
  c.beginPath();
  c.ellipse(x, y, radius, radius * aspect, 0, start, start + span);
  if (width) {
    c.strokeStyle = color;
    c.lineWidth = width;
    c.stroke();
  } else {
    c.fillStyle = color;
    c.fill();
  }
}
export function star(c, x, y, r, color) {
  c.fillStyle = color;
  x = Math.round(x);
  y = Math.round(y);
  r = Math.max(1, Math.round(r));
  c.fillRect(x - r, y, 2 * r + 1, 1);
  c.fillRect(x, y - r, 1, 2 * r + 1);
  if (r >= 3) c.fillRect(x - 1, y - 1, 3, 3);
}
