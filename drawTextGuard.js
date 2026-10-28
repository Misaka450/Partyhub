const WINDOW_MS = 8000;
const MAX_STROKES = 16;
const MIN_STROKES = 6;
const MAX_STROKE_LENGTH = 0.2;

function buildStroke(points, at = Date.now()) {
  if (!Array.isArray(points) || points.length < 2) return null;
  let length = 0;
  let minX = 1, maxX = 0, minY = 1, maxY = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    minX = Math.min(minX, p.x);
    maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y);
    maxY = Math.max(maxY, p.y);
    if (i > 0) {
      length += Math.hypot(p.x - points[i - 1].x, p.y - points[i - 1].y);
    }
  }
  if (length < 0.005) return null;
  return { points, length, at, bbox: { minX, maxX, minY, maxY } };
}

// 启发式文字笔迹识别：短笔画密集、集中在较小区域、笔毛多次抬起。
// 分两档：6 笔警告，8 笔且短笔画占比高时清空画板。
function detectTextLikeStrokes(strokes, now = Date.now()) {
  if (!Array.isArray(strokes)) return { level: 'none' };
  const recent = strokes
    .filter(s => s && s.points && s.points.length >= 2 && (!s.at || now - s.at <= WINDOW_MS))
    .slice(-MAX_STROKES);
  if (recent.length < MIN_STROKES) return { level: 'none', count: recent.length };

  let minX = 1, maxX = 0, minY = 1, maxY = 0;
  let totalLength = 0;
  let shortCount = 0;
  recent.forEach(s => {
    minX = Math.min(minX, s.bbox.minX);
    maxX = Math.max(maxX, s.bbox.maxX);
    minY = Math.min(minY, s.bbox.minY);
    maxY = Math.max(maxY, s.bbox.maxY);
    totalLength += s.length;
    if (s.length <= MAX_STROKE_LENGTH) shortCount++;
  });

  const width = maxX - minX;
  const height = maxY - minY;
  const avgLength = totalLength / recent.length;
  const shortRatio = shortCount / recent.length;

  // 太小的点阵或铺满画布的大幅绘图都不按文字处理
  if (width < 0.08 || height < 0.08 || width > 0.65 || height > 0.65) {
    return { level: 'none', count: recent.length };
  }
  if (avgLength > 0.18 || shortRatio < 0.5) {
    return { level: 'none', count: recent.length };
  }

  if (recent.length >= 8 && shortRatio >= 0.6) {
    return { level: 'block', count: recent.length, reason: '短笔画过于密集，疑似书写文字' };
  }
  return { level: 'warning', count: recent.length, reason: '检测到疑似文字笔迹，请改用图形表达' };
}

module.exports = { buildStroke, detectTextLikeStrokes };
