import { applicationDefault, cert, type Credential } from "firebase-admin/app";

export type FirebaseServiceAccount = {
  projectId: string;
  clientEmail: string;
  privateKey: string;
};

const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{4,28}[a-z0-9]$/u;
const SERVICE_ACCOUNT_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.gserviceaccount\.com$/u;
const PRIVATE_KEY_PATTERN =
  /^-----BEGIN PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PRIVATE KEY-----$/u;

export const validateFirebaseProjectIds = (
  firebaseProjectId: string | undefined,
  publicFirebaseProjectId: string | undefined,
  expectedProjectId?: string,
) => {
  const serverProjectId = firebaseProjectId?.trim() ?? "";
  const publicProjectId = publicFirebaseProjectId?.trim() ?? "";
  if (
    !PROJECT_ID_PATTERN.test(serverProjectId) ||
    !PROJECT_ID_PATTERN.test(publicProjectId) ||
    serverProjectId !== publicProjectId ||
    (expectedProjectId !== undefined && expectedProjectId !== serverProjectId)
  ) {
    throw new Error("Firebase project configuration is missing or mismatched.");
  }
  return serverProjectId;
};

export const parseFirebaseServiceAccount = (value: string): FirebaseServiceAccount => {
  let decoded: unknown;
  try {
    decoded = JSON.parse(value);
  } catch {
    throw new Error("FIREBASE_SERVICE_ACCOUNT must contain valid JSON.");
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT must contain a service-account object.");
  }

  const account = decoded as Record<string, unknown>;
  const projectId = account.project_id;
  const clientEmail = account.client_email;
  const privateKey = account.private_key;
  if (
    account.type !== "service_account" ||
    typeof projectId !== "string" ||
    !PROJECT_ID_PATTERN.test(projectId) ||
    typeof clientEmail !== "string" ||
    !SERVICE_ACCOUNT_EMAIL_PATTERN.test(clientEmail) ||
    typeof privateKey !== "string"
  ) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT is missing required service-account fields.");
  }

  const normalizedPrivateKey = privateKey.replace(/\r\n/gu, "\n").trim();
  if (!PRIVATE_KEY_PATTERN.test(normalizedPrivateKey)) {
    throw new Error("FIREBASE_SERVICE_ACCOUNT contains an invalid private key.");
  }

  return { projectId, clientEmail, privateKey: normalizedPrivateKey };
};

export const createFirebaseAdminCredential = ({
  serviceAccountJson,
  firebaseProjectId,
  publicFirebaseProjectId,
  expectedProjectId,
  applicationDefaultAllowed = true,
}: {
  serviceAccountJson?: string;
  firebaseProjectId?: string;
  publicFirebaseProjectId?: string;
  expectedProjectId?: string;
  applicationDefaultAllowed?: boolean;
}): { projectId: string; credential: Credential } => {
  const projectId = validateFirebaseProjectIds(
    firebaseProjectId,
    publicFirebaseProjectId,
    expectedProjectId,
  );
  if (!serviceAccountJson?.trim()) {
    if (!applicationDefaultAllowed) {
      throw new Error("FIREBASE_SERVICE_ACCOUNT is required in this runtime.");
    }
    return { projectId, credential: applicationDefault() };
  }

  const serviceAccount = parseFirebaseServiceAccount(serviceAccountJson);
  if (serviceAccount.projectId !== projectId) {
    throw new Error("Firebase service-account project does not match configured project.");
  }
  return {
    projectId,
    credential: cert({
      projectId: serviceAccount.projectId,
      clientEmail: serviceAccount.clientEmail,
      privateKey: serviceAccount.privateKey,
    }),
  };
};
