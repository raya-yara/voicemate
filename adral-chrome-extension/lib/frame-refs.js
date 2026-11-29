/** Frame-scoped element refs: top frame keeps `ref_N`; iframes use `f{frameId}:ref_N`. */

export function parseRef(ref) {
  if (typeof ref !== "string") return { frameId: 0, localRef: ref };
  const m = /^f(\d+):(ref_\d+)$/.exec(ref);
  if (m) return { frameId: Number(m[1]), localRef: m[2] };
  return { frameId: 0, localRef: ref };
}

export function formatRef(frameId, localRef) {
  if (!localRef) return localRef;
  return frameId === 0 ? localRef : `f${frameId}:${localRef}`;
}

export function rewriteRefsInTree(tree, frameId) {
  if (frameId === 0 || typeof tree !== "string") return tree;
  return tree.replace(/\[(ref_\d+)\]/g, (_, local) => `[${formatRef(frameId, local)}]`);
}

/**
 * Which <iframe> element in the parent a cross-origin child frame sits in.
 * `offsets` come from the parent's DOM (getIframeOffsets), `childUrl` from webNavigation.
 *
 * Matching is by URL ignoring the hash; a frame that has navigated away from its src falls back to
 * its position among its siblings, which is what the two lists agree on. Prefix matching is
 * deliberately not used: a frame that navigates to a path extending ANOTHER iframe's src (src
 * "/app", now showing "/app/report") would match that other frame and put clicks in it.
 */
export function matchIframeOffset(offsets, childUrl, siblingIndex = 0) {
  if (!offsets?.length) return { x: 0, y: 0 };
  const norm = (url) => {
    try {
      const parsed = new URL(url);
      parsed.hash = "";
      return parsed.href;
    } catch {
      return url || "";
    }
  };
  const target = norm(childUrl);
  const sameUrl = target ? offsets.filter((offset) => offset.src && norm(offset.src) === target) : [];
  const from = sameUrl.length ? sameUrl : offsets;
  return from[Math.min(siblingIndex, from.length - 1)] ?? from[0];
}

export function isSkippableFrameUrl(url) {
  if (!url) return true;
  return (
    url.startsWith("chrome") ||
    url.startsWith("devtools:") ||
    url.startsWith("about:blank") ||
    url === "about:srcdoc"
  );
}
