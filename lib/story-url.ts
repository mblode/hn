const HTTP_URL = /^https?:\/\//;

/**
 * A story's link, or null when it is anything but http(s): HN and Algolia
 * both pass through whatever was submitted, and it ends up in an href.
 */
export const safeStoryUrl = (url: string | null | undefined): string | null =>
  url && HTTP_URL.test(url) ? url : null;
