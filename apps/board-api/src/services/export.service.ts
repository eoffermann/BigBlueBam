/**
 * Board export service -- generates SVG and PNG from board elements.
 *
 * Excalidraw scenes cannot be rendered server-side without a browser, so
 * we build a lightweight SVG representation that faithfully positions each
 * element and renders text content.  This is suitable for thumbnails and
 * quick previews; pixel-perfect fidelity requires client-side rendering
 * via @excalidraw/utils exportToSvg.
 *
 * PNG export uses `sharp` to rasterize the generated SVG into pixel data.
 * Basic shapes, text, and lines are rendered accurately; hand-drawn
 * Excalidraw strokes and custom fonts are approximated.
 */

import sharp from 'sharp';
import { escapeXml, finiteNumber, safeSvgColor } from '@bigbluebam/shared';
import type { SceneData } from '../ws/persistence.js';

// ---------------------------------------------------------------------------
// SVG builder helpers
//
// Scene elements are user-authored (any board editor writes them through
// the WS scene_update message). Every value interpolated into the markup
// goes through one of the shared helpers: colors through safeSvgColor (a
// strict color grammar with a default fallback) and then escapeXml,
// numbers through finiteNumber, text through escapeXml.
// ---------------------------------------------------------------------------

function color(value: unknown, fallback: string): string {
  return escapeXml(safeSvgColor(value, fallback));
}

interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function computeBBox(elements: Record<string, unknown>[]): BBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const el of elements) {
    const x = finiteNumber(el.x, 0);
    const y = finiteNumber(el.y, 0);
    const w = finiteNumber(el.width, 100);
    const h = finiteNumber(el.height, 100);

    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + w > maxX) maxX = x + w;
    if (y + h > maxY) maxY = y + h;
  }

  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, maxX: 800, maxY: 600 };
  }

  // Add padding
  const pad = 20;
  return {
    minX: minX - pad,
    minY: minY - pad,
    maxX: maxX + pad,
    maxY: maxY + pad,
  };
}

function renderElement(el: Record<string, unknown>): string {
  const type = el.type as string | undefined;
  const x = finiteNumber(el.x, 0);
  const y = finiteNumber(el.y, 0);
  const w = finiteNumber(el.width, 100);
  const h = finiteNumber(el.height, 40);
  const stroke = color(el.strokeColor, '#1e1e1e');
  const bg = color(el.backgroundColor, 'transparent');
  const opacity = finiteNumber(el.opacity, 100) / 100;
  const angle = finiteNumber(el.angle, 0);
  /** Element points as [dx, dy] numbers; anything else becomes 0. */
  const pointsOf = (v: unknown): Array<[number, number]> =>
    Array.isArray(v)
      ? v.map((p) => (Array.isArray(p) ? [finiteNumber(p[0], 0), finiteNumber(p[1], 0)] : [0, 0]))
      : [];

  const transform = angle !== 0
    ? ` transform="rotate(${(angle * 180) / Math.PI} ${x + w / 2} ${y + h / 2})"`
    : '';

  switch (type) {
    case 'rectangle':
      return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${bg}" stroke="${stroke}" stroke-width="1" opacity="${opacity}" rx="3"${transform}/>`;

    case 'diamond':
      return `<polygon points="${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}" fill="${bg}" stroke="${stroke}" stroke-width="1" opacity="${opacity}"${transform}/>`;

    case 'ellipse':
      return `<ellipse cx="${x + w / 2}" cy="${y + h / 2}" rx="${w / 2}" ry="${h / 2}" fill="${bg}" stroke="${stroke}" stroke-width="1" opacity="${opacity}"${transform}/>`;

    case 'text': {
      const text = typeof el.text === 'string' ? el.text : '';
      const fontSize = finiteNumber(el.fontSize, 16);
      return `<text x="${x}" y="${y + fontSize}" font-size="${fontSize}" fill="${stroke}" opacity="${opacity}" font-family="sans-serif"${transform}>${escapeXml(text)}</text>`;
    }

    case 'arrow':
    case 'line': {
      const points = pointsOf(el.points);
      if (points.length < 2) {
        return `<line x1="${x}" y1="${y}" x2="${x + w}" y2="${y + h}" stroke="${stroke}" stroke-width="1" opacity="${opacity}"${transform}/>`;
      }
      const d = points
        .map((p, i) => `${i === 0 ? 'M' : 'L'} ${x + p[0]} ${y + p[1]}`)
        .join(' ');
      const marker = type === 'arrow' ? ' marker-end="url(#arrowhead)"' : '';
      return `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="1" opacity="${opacity}"${marker}${transform}/>`;
    }

    case 'freedraw': {
      const pts = pointsOf(el.points);
      if (pts.length < 2) return '';
      const d = pts
        .map((p, i) => `${i === 0 ? 'M' : 'L'} ${x + p[0]} ${y + p[1]}`)
        .join(' ');
      return `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="1" opacity="${opacity}"${transform}/>`;
    }

    case 'image':
      // Images cannot be embedded without the binary data; render a placeholder
      return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#f0f0f0" stroke="#ccc" stroke-width="1" stroke-dasharray="4" opacity="${opacity}"${transform}/>`;

    case 'frame':
      return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#6b7280" stroke-width="2" stroke-dasharray="8 4" opacity="${opacity}"${transform}/>`;

    default:
      // Unknown element -- render a generic rect outline
      return `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#d1d5db" stroke-width="1" opacity="${opacity}"${transform}/>`;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Convert a board scene to an SVG string.
 */
export function sceneToSvg(scene: SceneData, boardName?: string): string {
  const rawElements = (scene.elements ?? []) as Record<string, unknown>[];
  const liveElements = rawElements.filter((el) => el.isDeleted !== true);

  if (liveElements.length === 0) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600"><text x="400" y="300" text-anchor="middle" font-family="sans-serif" fill="#9ca3af">Empty board${boardName ? `: ${escapeXml(boardName)}` : ''}</text></svg>`;
  }

  const bbox = computeBBox(liveElements);
  const width = bbox.maxX - bbox.minX;
  const height = bbox.maxY - bbox.minY;

  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${bbox.minX} ${bbox.minY} ${width} ${height}">`);
  parts.push('<defs><marker id="arrowhead" markerWidth="10" markerHeight="7" refX="10" refY="3.5" orient="auto"><polygon points="0 0, 10 3.5, 0 7" fill="#1e1e1e"/></marker></defs>');
  parts.push(`<rect x="${bbox.minX}" y="${bbox.minY}" width="${width}" height="${height}" fill="white"/>`);

  for (const el of liveElements) {
    parts.push(renderElement(el));
  }

  parts.push('</svg>');
  return parts.join('\n');
}

/**
 * Generate a small thumbnail SVG (max 300x200) from a full scene.
 */
export function sceneToThumbnailSvg(scene: SceneData): string {
  const full = sceneToSvg(scene);
  // Rewrite the root svg to have a fixed small size but preserve the viewBox
  return full.replace(
    /width="[^"]*" height="[^"]*"/,
    'width="300" height="200"',
  );
}

/**
 * Convert a board scene to a PNG Buffer via sharp.
 *
 * Sharp natively supports SVG input (via librsvg/resvg internally).
 * The resulting PNG faithfully renders rectangles, ellipses, text, lines,
 * and other basic SVG elements produced by `sceneToSvg`. Complex
 * Excalidraw-specific features (hand-drawn strokes, custom fonts) are
 * approximated; pixel-perfect fidelity still requires client-side
 * rendering via @excalidraw/utils.
 */
export async function sceneToPng(
  scene: SceneData,
  boardName?: string,
): Promise<Buffer> {
  const svg = sceneToSvg(scene, boardName);
  const svgBuffer = Buffer.from(svg, 'utf-8');

  const png = await sharp(svgBuffer)
    .png()
    .toBuffer();

  return png;
}
