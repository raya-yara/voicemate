// URL rules shared by the background and the panel.

/** Pages no extension may script: browser UI, other extensions, and the Web Store. */
export function isControllable(url) {
  return /^(https?|file):/i.test(url ?? "") &&
    !/^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/i.test(url);
}
