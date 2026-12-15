export type SubmissionsBackendConfig = {
  backend: 'firebase';
  courseId: string;
  readOnly: boolean;
  firebase?: {
    apiKey: string;
    authDomain: string;
    projectId: string;
    appId: string;
  };
};

export const readSubmissionsBackendConfig = async (): Promise<SubmissionsBackendConfig> => {
  const response = await fetch('/api/submissions/config/', { cache: 'no-store' });
  if (!response.ok) throw new Error('投稿機能の設定を読み込めませんでした。');
  const config = (await response.json()) as SubmissionsBackendConfig;
  const publicFirebaseConfig = config.firebase;
  if (
    config.backend !== 'firebase' ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(config.courseId) ||
    typeof config.readOnly !== 'boolean' ||
    !publicFirebaseConfig ||
    typeof publicFirebaseConfig.apiKey !== 'string' ||
    !publicFirebaseConfig.apiKey.trim() ||
    typeof publicFirebaseConfig.authDomain !== 'string' ||
    !publicFirebaseConfig.authDomain.trim() ||
    typeof publicFirebaseConfig.projectId !== 'string' ||
    !/^[a-z0-9][a-z0-9-]{4,28}[a-z0-9]$/u.test(publicFirebaseConfig.projectId) ||
    typeof publicFirebaseConfig.appId !== 'string' ||
    !publicFirebaseConfig.appId.trim()
  ) {
    throw new Error('投稿機能の設定が正しくありません。');
  }
  return config;
};
