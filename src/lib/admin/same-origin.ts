export const isSameOriginMutation = (request: Request): boolean => {
  const origin = request.headers.get("origin");
  const secFetchSite = request.headers.get("sec-fetch-site");

  if (origin) {
    try {
      const requestUrl = new URL(request.url);
      const originUrl = new URL(origin);
      const requestHost = request.headers.get("host") ?? requestUrl.host;
      const targetOrigin = new URL(`${requestUrl.protocol}//${requestHost}`).origin;
      if (targetOrigin !== originUrl.origin) return false;
    } catch {
      return false;
    }
  }

  if (secFetchSite) {
    const allowed = new Set(["same-origin", "same-site", "none"]);
    if (!allowed.has(secFetchSite.toLowerCase())) return false;
  }

  if (!origin && !secFetchSite) return true;

  return true;
};
