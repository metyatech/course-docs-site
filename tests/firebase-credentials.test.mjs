import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import {
  createFirebaseAdminCredential,
  parseFirebaseServiceAccount,
} from "../src/lib/submissions/firebase-credentials.ts";

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const account = {
  type: "service_account",
  project_id: "siw-student-works",
  private_key_id: "test-key-id",
  private_key: privateKey,
  client_email: "firebase-adminsdk-test@siw-student-works.iam.gserviceaccount.com",
  client_id: "1234567890",
};
const env = {
  serviceAccountJson: JSON.stringify(account),
  firebaseProjectId: "siw-student-works",
  publicFirebaseProjectId: "siw-student-works",
};

test("valid server service-account JSON creates a Firebase Admin credential", () => {
  const credential = createFirebaseAdminCredential(env);
  assert.equal(credential.projectId, "siw-student-works");
  assert.equal(typeof credential.credential.getAccessToken, "function");
  assert.deepEqual(parseFirebaseServiceAccount(env.serviceAccountJson), {
    projectId: account.project_id,
    clientEmail: account.client_email,
    privateKey: privateKey.trimEnd(),
  });
});

test("malformed and incomplete service-account credentials fail without echoing input", () => {
  assert.throws(
    () => createFirebaseAdminCredential({ ...env, serviceAccountJson: "private-key-secret" }),
    (error) =>
      error.message.includes("valid JSON") && !error.message.includes("private-key-secret"),
  );
  const { private_key: _privateKey, ...missingKey } = account;
  assert.throws(
    () => createFirebaseAdminCredential({ ...env, serviceAccountJson: JSON.stringify(missingKey) }),
    /missing required service-account fields/u,
  );
});

test("credential project mismatch and Vercel ADC fallback fail closed", () => {
  assert.throws(
    () => createFirebaseAdminCredential({ ...env, firebaseProjectId: "another-project" }),
    /project configuration is missing or mismatched/u,
  );
  assert.throws(
    () =>
      createFirebaseAdminCredential({
        ...env,
        serviceAccountJson: JSON.stringify({ ...account, project_id: "different-project" }),
      }),
    /service-account project does not match/u,
  );
  assert.throws(
    () =>
      createFirebaseAdminCredential({
        ...env,
        serviceAccountJson: undefined,
        applicationDefaultAllowed: false,
      }),
    /FIREBASE_SERVICE_ACCOUNT is required/u,
  );
});
