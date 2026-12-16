// The email preview shows Instantly's real template HTML. Three locks keep it inert:
// 1. sanitizeEmailHtml keeps only layout tags and attributes. DOMParser builds an inert document:
//    nothing in it runs or loads while it is cleaned.
// 2. The frame's sandbox allows no scripts, forms, popups or navigation of the page (EmailFrame).
// 3. The frame's own Content-Security-Policy allows no script and images only from PLW's site.

// Removed with everything inside them.
const DROP = new Set(
  'script style iframe frame frameset object embed applet form input button textarea select option link meta base title head svg math template noscript audio video source track canvas dialog portal xml'.split(
    ' '
  )
);
// Kept. Any other element is replaced by its (cleaned) content.
const KEEP = new Set(
  'table thead tbody tfoot tr td th caption colgroup col p div span a img br hr strong b em i u s small sup sub mark font center blockquote ul ol li h1 h2 h3 h4 h5 h6 pre code'.split(
    ' '
  )
);
const ATTRIBUTES = new Set(
  'style align valign width height bgcolor border cellpadding cellspacing role alt title color face size dir colspan rowspan href src'.split(
    ' '
  )
);
const SAFE_HREF = /^(https?:|mailto:)/i;
const SAFE_SRC = /^https:/i;
const UNSAFE_CSS = /url\s*\(|expression\s*\(|@import|behavior\s*:|-moz-binding|image-set\s*\(/i;

function clean(parent: Node) {
  for (const node of [...parent.childNodes]) {
    if (node.nodeType === Node.TEXT_NODE) continue;
    if (node.nodeType !== Node.ELEMENT_NODE) {
      node.parentNode?.removeChild(node); // comments (Outlook conditionals included), CDATA, processing instructions
      continue;
    }
    const element = node as Element;
    const tag = element.localName;
    if (DROP.has(tag)) {
      element.remove();
      continue;
    }
    clean(element);
    if (!KEEP.has(tag)) {
      element.replaceWith(...element.childNodes);
      continue;
    }
    for (const { name, value } of [...element.attributes]) {
      const allowed =
        ATTRIBUTES.has(name) &&
        !(name === 'href' && !SAFE_HREF.test(value.trim())) &&
        !(name === 'src' && !SAFE_SRC.test(value.trim())) &&
        !(name === 'style' && UNSAFE_CSS.test(value));
      if (!allowed) element.removeAttribute(name);
    }
    // A click would open a popup, which the sandbox blocks: the page never leaves the preview.
    if (tag === 'a') element.setAttribute('target', '_blank');
  }
}

export function sanitizeEmailHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  clean(doc.body);
  return doc.body.innerHTML;
}

export const EMAIL_FRAME_CSP =
  "default-src 'none'; img-src https://professionallatinoworkers.com; style-src 'unsafe-inline'";

/** A whole document for the preview frame: white page, as most mail clients show a message. */
export function emailFrameDocument(html: string): string {
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<meta http-equiv="Content-Security-Policy" content="${EMAIL_FRAME_CSP}">` +
    '<style>html,body{margin:0;background:#fff;color:#1f2937}body{padding:16px;font-family:Arial,Helvetica,sans-serif}' +
    'mark{background:#ffe58f;color:#1f2937}</style>' +
    `</head><body>${sanitizeEmailHtml(html)}</body></html>`
  );
}
