import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createFirestoreSmokeMonitor } from "../scripts/production-smoke-diagnostics.mjs";

const createRequest = (url, failureText = null) => ({
  url: () => url,
  method: () => "GET",
  failure: () => (failureText ? { errorText: failureText } : null),
});
const createResponse = (request, status) => ({ request: () => request, status: () => status });
const commentUrl =
  "https://firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel?key=public-key";

test("a successful Firestore listener response passes and strips query credentials", async () => {
  const page = new EventEmitter();
  const monitor = createFirestoreSmokeMonitor(page, 1000);
  try {
    const result = monitor.waitForCommentRead();
    const request = createRequest(commentUrl);
    page.emit("request", request);
    page.emit("response", createResponse(request, 200));
    assert.equal((await result).status, 200);
    assert.equal(
      monitor.requests[0].url,
      "https://firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel",
    );
    assert.equal(monitor.failureMessage(), null);
  } finally {
    monitor.dispose();
  }
});

test("Firestore HTTP errors and network failures are reported without credentials", async () => {
  const page = new EventEmitter();
  const monitor = createFirestoreSmokeMonitor(page, 1000);
  try {
    const result = monitor.waitForCommentRead();
    const request = createRequest(commentUrl, "net::ERR_CONNECTION_RESET key=private");
    page.emit("request", request);
    page.emit("requestfailed", request);
    await assert.rejects(result, /ERR_CONNECTION_RESET/u);
    assert.doesNotMatch(monitor.failureMessage(), /public-key|private/u);
  } finally {
    monitor.dispose();
  }
});

test("Firestore HTTP status errors fail the submissions smoke monitor", async () => {
  const page = new EventEmitter();
  const monitor = createFirestoreSmokeMonitor(page, 1000);
  try {
    const result = monitor.waitForCommentRead();
    const request = createRequest(commentUrl);
    page.emit("request", request);
    page.emit("response", createResponse(request, 403));
    await assert.rejects(result, /HTTP 403/u);
    assert.doesNotMatch(monitor.failureMessage(), /public-key/u);
  } finally {
    monitor.dispose();
  }
});

test("a Firestore read that never starts has a specific diagnostic", async () => {
  const monitor = createFirestoreSmokeMonitor(new EventEmitter(), 0);
  try {
    await assert.rejects(monitor.waitForCommentRead(), /request did not start/u);
  } finally {
    monitor.dispose();
  }
});
