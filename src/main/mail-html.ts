import { parse, type Container } from 'postcss';
import sanitizeHtml from 'sanitize-html';
import { isMailAnchor, isWebMailLink } from '../shared/mail-link';
import type { FormatMailHtml } from './adapter';

const imageLimit = 2 * 1024 * 1024;
const imageBudget = 8 * 1024 * 1024;
const imageCount = 24;
const stylesheetLimit = 96 * 1024;

const tags = [
  'a', 'p', 'div', 'span', 'br', 'hr', 'b', 'em', 'i', 'u', 's', 'strong', 'blockquote', 'pre',
  'code', 'ol', 'ul', 'li', 'dl', 'dt', 'dd', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'table',
  'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'sup', 'sub',
  'small', 'big', 'center', 'font', 'del', 'ins', 'mark', 'img',
];
const attributes: sanitizeHtml.IOptions['allowedAttributes'] = {
  '*': ['style', 'id', 'class', 'align', 'dir', 'lang', 'title'],
  a: ['href', 'name'],
  table: ['width', 'height', 'bgcolor', 'border', 'cellpadding', 'cellspacing'],
  thead: ['valign'], tbody: ['valign'], tfoot: ['valign'], colgroup: ['span', 'width'],
  col: ['span', 'width'], tr: ['bgcolor', 'valign'],
  td: ['width', 'height', 'bgcolor', 'valign', 'rowspan', 'colspan'],
  th: ['width', 'height', 'bgcolor', 'valign', 'rowspan', 'colspan', 'scope'],
  font: ['color', 'face', 'size'],
  img: ['src', 'alt', 'width', 'height'],
  hr: ['width', 'size', 'color'],
};
const discardedTags = [
  'script', 'textarea', 'option', 'noscript', 'iframe', 'object', 'embed', 'svg', 'math', 'template',
  'audio', 'video', 'xmp', 'noembed', 'noframes', 'plaintext',
];

const properties = new Set([
  'color', 'background', 'background-color', 'background-image', 'background-position',
  'background-repeat', 'background-size', 'font', 'font-family', 'font-size', 'font-style',
  'font-weight', 'font-variant', 'line-height', 'letter-spacing', 'word-spacing', 'text-align',
  'text-decoration', 'text-decoration-color', 'text-decoration-line', 'text-decoration-style',
  'text-indent', 'text-transform', 'text-overflow', 'text-shadow', 'vertical-align', 'white-space',
  'overflow-wrap', 'word-break', 'direction', 'unicode-bidi', 'list-style-type', 'list-style-position',
  'display', 'width', 'min-width', 'max-width', 'height', 'min-height', 'max-height', 'aspect-ratio',
  'box-sizing', 'box-shadow', 'object-fit', 'object-position', 'table-layout', 'border-collapse',
  'border-spacing', 'caption-side', 'empty-cells', 'flex', 'flex-direction', 'flex-wrap',
  'justify-content', 'align-items', 'gap', 'column-gap', 'row-gap',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'border', 'border-top', 'border-right', 'border-bottom', 'border-left',
  'border-width', 'border-color', 'border-style', 'border-radius',
  'border-top-left-radius', 'border-top-right-radius', 'border-bottom-left-radius', 'border-bottom-right-radius',
  'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
  'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
]);
const cssFunctions = new Set([
  'rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color',
  'calc', 'min', 'max', 'clamp', 'linear-gradient', 'radial-gradient',
]);
const cssValue = /^[\p{L}\p{N}\p{M}\s!#%.,+*/()'"_-]+$/u;
const cssSelector = /^[a-z0-9\s.#*,:>+~[\]=_'"()|^$-]+$/iu;
const cssMediaQuery = /^[a-z0-9\s\-:.,()/]+$/iu;
// The frame's height follows its contents. A height-dependent rule would feed back into that measurement.
const heightRelativeUnit = /\d(?:[dls]?v|cq)(?:h|b|i|min|max)\b/iu;
const heightMediaFeature = /\b(?:height|aspect-ratio|orientation)\b/iu;

function parseCss(source: string) {
  try {
    return parse(source);
  } catch (error) {
    if (error instanceof Error && error.name === 'CssSyntaxError') return undefined;
    throw error;
  }
}

function declarations(container: Container): string {
  return (container.nodes ?? []).flatMap(node => {
    if (node.type !== 'decl') return [];
    const property = node.prop.toLowerCase();
    const value = node.value;
    if (!properties.has(property) || !cssValue.test(value) || value.includes('/*') || heightRelativeUnit.test(value)) {
      return [];
    }
    for (const [, name] of value.matchAll(/([\w-]+)\s*\(/gu)) {
      if (!cssFunctions.has(name.toLowerCase())) return [];
    }
    return [property + ':' + value + (node.important ? ' !important' : '')];
  }).join(';');
}

function stylesheet(container: Container, allowMedia = true): string {
  return (container.nodes ?? []).flatMap(node => {
    if (node.type === 'rule' && node.selector.length <= 512 && cssSelector.test(node.selector)) {
      const style = declarations(node);
      if (style) return [node.selector + '{' + style + '}'];
    }
    if (allowMedia && node.type === 'atrule' && node.name.toLowerCase() === 'media'
      && node.params.length <= 256 && cssMediaQuery.test(node.params)
      && !heightMediaFeature.test(node.params) && !heightRelativeUnit.test(node.params)) {
      const rules = stylesheet(node, false);
      if (rules) return ['@media ' + node.params + '{' + rules + '}'];
    }
    return [];
  }).join('\n');
}

function contentId(value: string): string | undefined {
  const id = value.trim().replace(/^<([^<>]+)>$/u, '$1');
  if (id.length <= 512 && /^[^\s<>]+$/u.test(id)) return id.toLowerCase();
}

function referencedId(source: string): string | undefined {
  if (!/^cid:/iu.test(source) || source.length > 1542) return;
  try {
    return contentId(decodeURIComponent(source.slice(4)));
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
}

const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');
const rasterTypes = new Map<string, (bytes: Buffer) => boolean>([
  ['image/png', bytes => bytes.subarray(0, 8).equals(pngHeader)],
  ['image/jpeg', bytes => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff],
  ['image/gif', bytes => /^GIF8[79]a$/u.test(bytes.toString('latin1', 0, 6))],
  ['image/webp', bytes => bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP'],
]);

function rasterData(type: string, bytes: Buffer, limit: number) {
  if (bytes.length <= limit && rasterTypes.get(type)?.(bytes)) {
    return { url: 'data:' + type + ';base64,' + bytes.toString('base64'), size: bytes.length };
  }
}

function embeddedRaster(source: string, limit: number) {
  const maxEncodedSize = Math.ceil(limit / 3) * 4;
  if (source.length > Math.ceil(maxEncodedSize * 1.04) + 32) return;
  const match = /^data:(image\/[a-z]+);base64,([\sA-Za-z0-9+/=]+)$/iu.exec(source);
  if (!match || !rasterTypes.has(match[1].toLowerCase())) return;
  const encoded = match[2].replace(/\s+/gu, '');
  if (encoded.length > maxEncodedSize || !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)) return;
  return rasterData(match[1].toLowerCase(), Buffer.from(encoded, 'base64'), limit);
}

export const formatMailHtml: FormatMailHtml = async (html, images) => {
  let stylesheetBytes = 0;
  const styles: string[] = [];
  const referenced = new Set<string>();
  const baseOptions: sanitizeHtml.IOptions = {
    allowedAttributes: attributes,
    allowedSchemes: [],
    allowProtocolRelative: false,
    nonTextTags: discardedTags,
    nestingLimit: 80,
    parseStyleAttributes: false,
  };
  const fragment = sanitizeHtml(html, {
    ...baseOptions,
    allowedTags: [...tags, 'style'],
    allowedSchemesByTag: { a: ['http', 'https'], img: ['cid', 'data'] },
    allowVulnerableTags: true,
    transformTags: {
      a: (tagName, attribs) => {
        const { href } = attribs;
        if (href === undefined || (!isMailAnchor(href) && !isWebMailLink(href))) delete attribs.href;
        return { tagName, attribs };
      },
      body: (tagName, attribs) => {
        const { bgcolor, style, ...rest } = attribs;
        const background = bgcolor && /^[a-z0-9#]+$/iu.test(bgcolor) ? 'background-color:' + bgcolor + ';' : '';
        return { tagName: 'div', attribs: { ...rest, style: background + (style ?? '') } };
      },
      '*': (tagName, attribs) => {
        if (attribs.style) {
          const css = attribs.style.length <= 2048 ? parseCss('x{' + attribs.style + '}') : undefined;
          const rule = css?.first;
          if (rule?.type === 'rule' && rule.selector === 'x' && css?.nodes.length === 1) {
            attribs.style = declarations(rule);
          } else {
            delete attribs.style;
          }
        }
        return { tagName, attribs };
      },
    },
    exclusiveFilter: ({ tag, text, attribs }) => {
      if (tag === 'style') {
        stylesheetBytes += text.length;
        if (stylesheetBytes <= stylesheetLimit) {
          const css = parseCss(text);
          if (css) styles.push(stylesheet(css));
        }
        return true;
      }
      if (tag === 'img') {
        if (!attribs.src) return true;
        const id = referencedId(attribs.src);
        if (id) referenced.add(id);
      }
      return false;
    },
  });

  const candidates = new Map(images.map(image => [contentId(image.contentId), image]));
  const loaded = new Map<string, NonNullable<ReturnType<typeof rasterData>>>();
  let downloadedBytes = 0;
  let attempts = 0;
  for (const id of referenced) {
    if (attempts >= imageCount || downloadedBytes >= imageBudget) break;
    const image = candidates.get(id);
    const type = image?.contentType.toLowerCase();
    const maxBytes = Math.min(imageLimit, imageBudget - downloadedBytes);
    if (!image || !type || !rasterTypes.has(type) || (image.size !== undefined && image.size > maxBytes)) continue;
    ++attempts;
    const bytes = await image.load(maxBytes);
    if (!bytes) continue;
    downloadedBytes += bytes.length;
    const raster = rasterData(type, bytes, maxBytes);
    if (raster) loaded.set(id, raster);
  }

  let renderedBytes = 0;
  let renderedImages = 0;
  const formatted = sanitizeHtml(fragment, {
    ...baseOptions,
    allowedTags: tags,
    allowedSchemesByTag: { a: ['http', 'https'], img: ['data'] },
    transformTags: {
      img: (tagName, attribs) => {
        const source = attribs.src ?? '';
        delete attribs.src;
        if (renderedImages < imageCount && renderedBytes < imageBudget) {
          const id = referencedId(source);
          const remaining = imageBudget - renderedBytes;
          const raster = id ? loaded.get(id) : embeddedRaster(source, Math.min(imageLimit, remaining));
          if (raster && raster.size <= remaining) {
            attribs.src = raster.url;
            renderedBytes += raster.size;
            ++renderedImages;
          }
        }
        return { tagName, attribs };
      },
    },
    exclusiveFilter: ({ tag, attribs }) => tag === 'img' && !attribs.src,
  }).trim();
  const css = styles.filter(Boolean).join('\n');
  return formatted ? (css ? '<style>' + css + '</style>' : '') + formatted : undefined;
};
