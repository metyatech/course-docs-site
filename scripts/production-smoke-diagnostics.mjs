const parseRequestUrl = (rawUrl) => {
  try {
    const url = new URL(rawUrl);
    return { safeUrl: `${url.origin}${url.pathname}`, pathname: url.pathname };
  } catch {
    return { safeUrl: "<invalid URL>", pathname: "" };
  }
};

const networkFailureCode = (failureText) =>
  failureText?.match(
    /\b(?:net::)?ERR_[A-Z0-9_]+\b|\b(?:EAI_AGAIN|ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ECONNABORTED)\b/u,
  )?.[0] ?? "request failed";

const requestDetails = (request) => {
  const parsed = parseRequestUrl(request.url());
  return { url: parsed.safeUrl, pathname: parsed.pathname, method: request.method() };
};

export const createFirestoreSmokeMonitor = (page, timeoutMs) => {
  const requests = [];
  const responses = [];
  const failedRequests = [];
  let outcome = null;
  let waiter = null;
  let timeout = null;
  const isFirestoreRequest = (request) => {
    try {
      const url = new URL(request.url());
      return (
        url.hostname === "firestore.googleapis.com" &&
        (url.pathname.includes("/Listen/channel") || url.pathname.includes("documents:runQuery"))
      );
    } catch {
      return false;
    }
  };
  const settle = (nextOutcome) => {
    if (outcome) return;
    outcome = nextOutcome;
    clearTimeout(timeout);
    waiter?.(outcome);
  };
  const onRequest = (request) => {
    if (isFirestoreRequest(request)) requests.push(requestDetails(request));
  };
  const onResponse = (response) => {
    const request = response.request();
    if (!isFirestoreRequest(request)) return;
    const record = { ...requestDetails(request), status: response.status() };
    responses.push(record);
    settle(
      record.status >= 400
        ? {
            error: new Error(
              `Programming Firestore request returned HTTP ${record.status}: ${record.url}`,
            ),
          }
        : { response: record },
    );
  };
  const onRequestFailed = (request) => {
    if (!isFirestoreRequest(request)) return;
    const record = {
      ...requestDetails(request),
      failureText: networkFailureCode(request.failure()?.errorText),
    };
    failedRequests.push(record);
    settle({
      error: new Error(
        `Programming Firestore request failed before receiving a response: ${record.failureText} (${record.url})`,
      ),
    });
  };
  page.on("request", onRequest);
  page.on("response", onResponse);
  page.on("requestfailed", onRequestFailed);
  return {
    requests,
    responses,
    failedRequests,
    waitForCommentRead() {
      if (outcome)
        return outcome.error ? Promise.reject(outcome.error) : Promise.resolve(outcome.response);
      return new Promise((resolve, reject) => {
        waiter = (result) => (result.error ? reject(result.error) : resolve(result.response));
        timeout = setTimeout(() => {
          const started = requests[0];
          settle({
            error: new Error(
              started
                ? `Programming Firestore request started but received no response within ${timeoutMs}ms: ${started.url}`
                : `Programming Firestore request did not start within ${timeoutMs}ms.`,
            ),
          });
        }, timeoutMs);
      });
    },
    failureMessage() {
      const failed = failedRequests[0];
      if (failed)
        return `Programming Firestore request failed before receiving a response: ${failed.failureText} (${failed.url})`;
      const response = responses.find((entry) => entry.status >= 400);
      return response
        ? `Programming Firestore request returned HTTP ${response.status}: ${response.url}`
        : null;
    },
    dispose() {
      clearTimeout(timeout);
      page.off("request", onRequest);
      page.off("response", onResponse);
      page.off("requestfailed", onRequestFailed);
    },
  };
};
