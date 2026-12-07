export type SubmissionsBackendConfig = {
  backend: 'supabase' | 'firebase';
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
  if (
    (config.backend !== 'supabase' && config.backend !== 'firebase') ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(config.courseId) ||
    typeof config.readOnly !== 'boolean'
  ) {
    throw new Error('投稿機能の設定が正しくありません。');
  }
  if (
    config.backend === 'firebase' &&
    (!config.firebase?.apiKey ||
      !config.firebase.authDomain ||
      !config.firebase.projectId ||
      !config.firebase.appId)
  ) {
    throw new Error('Firebase の公開設定がありません。');
  }
  return config;
};
