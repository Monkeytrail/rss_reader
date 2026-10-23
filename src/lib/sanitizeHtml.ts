import type { DOMPurify } from 'dompurify';

// Feed and reader-mode HTML comes from third-party sites, so it goes through
// DOMPurify before it is ever assigned to innerHTML. Works with the browser's
// DOMPurify instance and with a jsdom-backed one on the server.
export function createArticleSanitizer(purify: DOMPurify): (html: string) => string {
  purify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
    }
  });

  return (html) =>
    purify.sanitize(html, {
      FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'],
    });
}
