import { attachmentLimit, type MailAttachment } from '../shared/mail';
import type { FormatMailHtml } from './adapter';

export interface MimePart<Source> {
  source: Source;
  file: MailAttachment;
  explicitAttachment: boolean;
  contentId?: string;
  relatedStart?: string;
  children: MimePart<Source>[];
}

type InlineImage<Source> = MimePart<Source> & { contentId: string };

interface MimeBody<Source> {
  text: MimePart<Source>[];
  html: { part: MimePart<Source>; images?: InlineImage<Source>[] }[];
}

function isInlineImage<Source>(part: MimePart<Source>): part is InlineImage<Source> {
  return Boolean(part.contentId) && part.file.contentType.startsWith('image/');
}

function normalizeId(id: string) {
  return id.trim().replace(/^<([^<>]+)>$/u, '$1').toLowerCase();
}

export function mailHtmlToText(html: string): string {
  const { convert } = require('html-to-text') as typeof import('html-to-text');
  return convert(html, {
    wordwrap: false,
    limits: { maxInputLength: attachmentLimit },
    selectors: [
      { selector: 'style', format: 'skip' },
      { selector: 'img', format: 'skip' },
      { selector: 'a', options: { ignoreHref: true } },
    ],
  });
}

export function selectMimeParts<Source>(root: MimePart<Source>) {
  const attachments: MimePart<Source>[] = [];

  function collectRelated(part: MimePart<Source>, images: InlineImage<Source>[]) {
    const type = part.file.contentType;
    if (!part.explicitAttachment && type.startsWith('multipart/')) {
      for (const child of part.children) collectRelated(child, images);
      return;
    }
    if (part.explicitAttachment || (type !== 'text/plain' && type !== 'text/html')) attachments.push(part);
    if (isInlineImage(part)) images.push(part);
  }

  function visit(part: MimePart<Source>, relatedRoot = false): MimeBody<Source> {
    const body: MimeBody<Source> = { text: [], html: [] };
    const type = part.file.contentType;
    if (part.explicitAttachment && !relatedRoot) {
      attachments.push(part);
    } else if (type === 'text/plain') {
      body.text.push(part);
    } else if (type === 'text/html') {
      body.html.push({ part });
    } else if (!type.startsWith('multipart/')) {
      attachments.push(part);
    } else if (type === 'multipart/alternative') {
      for (const child of part.children) {
        const option = visit(child);
        if (option.text.length) body.text = option.text;
        if (option.html.length) body.html = option.html;
      }
    } else if (type === 'multipart/related') {
      const start = part.relatedStart && normalizeId(part.relatedStart);
      const root = (start ? part.children.find(child => child.contentId && normalizeId(child.contentId) === start) : undefined)
        ?? part.children[0];
      const images: InlineImage<Source>[] = [];
      let selected = body;
      for (const child of part.children) {
        if (child === root) selected = visit(child, true);
        else collectRelated(child, images);
      }
      return {
        ...selected,
        html: selected.html.map(entry => ({ ...entry, images: [...images, ...(entry.images ?? [])] })),
      };
    } else {
      for (const child of part.children) {
        const section = visit(child);
        body.text.push(...section.text);
        body.html.push(...section.html);
      }
      if (type === 'multipart/mixed') {
        // Older messages sometimes put CID images beside the body without a related container.
        const images = part.children.filter(isInlineImage);
        if (images.length) body.html = body.html.map(entry => entry.images ? entry : { ...entry, images });
      }
    }
    return body;
  }

  return { body: visit(root), attachments };
}

export async function readMimeBody<Source>(
  body: MimeBody<Source>,
  readText: (source: Source) => Promise<string>,
  readImage: (source: Source, maxBytes: number) => Promise<Buffer | undefined>,
  formatHtml?: FormatMailHtml,
) {
  const text: string[] = [];
  const html: string[] = [];
  const rawHtml: string[] = [];
  for (const part of body.text) text.push(await readText(part.source));
  for (const { part, images = [] } of body.html) {
    const source = await readText(part.source);
    if (!source) continue;
    rawHtml.push(source);
    const formatted = formatHtml ? await formatHtml(source, images.map(image => ({
      contentId: image.contentId,
      contentType: image.file.contentType,
      size: image.file.size ?? undefined,
      load: maxBytes => readImage(image.source, maxBytes),
    }))) : source;
    if (formatted) html.push(formatted);
  }
  return {
    text: text.join('\n\n') || (rawHtml.length ? mailHtmlToText(rawHtml.join('\n')) : ''),
    html: html.length ? html.join('\n') : undefined,
  };
}
