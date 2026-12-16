export interface GithubReleaseAsset {
  name: string;
  browser_download_url: string;
}

export interface GithubRelease {
  tag_name?: string;
  draft?: boolean;
  prerelease?: boolean;
  name?: string;
  html_url?: string;
  body?: string;
  published_at?: string;
  assets?: GithubReleaseAsset[];
}

export interface AppReleaseInfo {
  version: string;
  displayVersion: string;
  releaseName: string;
  releaseUrl: string;
  downloadUrl: string | null;
  notes: string;
  publishedAt: string | null;
}

export type AppUpdateStatus =
  | 'idle'
  | 'checking'
  | 'update-available'
  | 'ahead'
  | 'up-to-date'
  | 'error';

export interface AppUpdateCheckResult {
  status: AppUpdateStatus;
  latest: AppReleaseInfo | null;
  error: string | null;
}

export interface BuildInfo {
  version: string;
  buildTime: string;
  gitCommit: string;
  channel: 'stable' | 'dev';
}

export const GITHUB_RELEASES_LATEST_URL =
  'https://api.github.com/repos/19871017/agent-office/releases/latest';

export function normalizeAppVersion(value: string): string {
  return value.trim().replace(/^v/i, '');
}

export async function fetchBuildInfo(
  fetchImpl: typeof fetch = fetch,
): Promise<BuildInfo | null> {
  try {
    const res = await fetchImpl('/build-info.json', { cache: 'no-store' });
    if (!res.ok) return null;
    const raw = (await res.json()) as Partial<BuildInfo>;
    if (!raw.version || !raw.buildTime || !raw.gitCommit) return null;
    return {
      version: normalizeAppVersion(raw.version),
      buildTime: raw.buildTime,
      gitCommit: raw.gitCommit,
      channel: raw.channel === 'stable' ? 'stable' : 'dev',
    };
  } catch {
    return null;
  }
}

/** 比较 SemVer 核心版本号；预发布版本按字典序兜底，足以支撑 Release 提示。 */
export function compareAppVersions(a: string, b: string): number {
  const left = normalizeAppVersion(a).split('+')[0].split('-')[0].split('.').map(Number);
  const right = normalizeAppVersion(b).split('+')[0].split('-')[0].split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  const suffix=(v:string)=>normalizeAppVersion(v).split('+')[0].split('-').slice(1).join('-');
  const preA=suffix(a),preB=suffix(b);
  if (!preA || !preB) return Number(!!preB)-Number(!!preA);
  return preA.localeCompare(preB,'en',{numeric:true});
}

// Only offer a direct download for the matching desktop build. Otherwise use the release page.
function pickDownloadUrl(release: GithubRelease, platform: string, arch?: string): string | null {
  const assets = release.assets ?? [];
  if (platform === 'darwin' || platform === 'macos') {
    const dmgs = assets.filter(a => /[.]dmg$/i.test(a.name));
    const cpu = arch === 'x64' ? /[-_.](x64|x86_64)[-_.]/i
      : arch === 'arm64' ? /[-_.](arm64|aarch64)[-_.]/i : null;
    const preferred = (cpu && dmgs.find(a => cpu.test(a.name)))
      ?? dmgs.find(a => /[-_.]universal[-_.]/i.test(a.name));
    return preferred?.browser_download_url ?? null;
  }
  return null;
}

interface FetchLikeResponse {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}

export async function checkForAppUpdate(config: {
  currentVersion: string;
  platform: string;
  arch?: string;
  fetchImpl?: (url: string) => Promise<FetchLikeResponse>;
}): Promise<AppUpdateCheckResult> {
  const fetchImpl =
    config.fetchImpl ?? ((url: string) => fetch(url, { headers: { Accept: 'application/vnd.github+json' } }));

  try {
    const response = await fetchImpl(GITHUB_RELEASES_LATEST_URL);
    if (!response.ok) {
      throw new Error(`更新服务返回 HTTP ${response.status}`);
    }
    const raw = (await response.json()) as GithubRelease;
    if (!raw.tag_name) {
      throw new Error('更新服务未返回版本号');
    }
    const version = normalizeAppVersion(raw.tag_name);
    if (raw.draft || raw.prerelease || !/^(0|[1-9]\d*)[.](0|[1-9]\d*)[.](0|[1-9]\d*)$/.test(version)) {
      throw new Error('更新服务未返回有效的正式版本');
    }
    const latest: AppReleaseInfo = {
      version,
      displayVersion: version,
      releaseName: raw.name || raw.tag_name,
      releaseUrl: raw.html_url || 'https://github.com/19871017/agent-office/releases/latest',
      downloadUrl: pickDownloadUrl(raw, config.platform, config.arch),
      notes: raw.body || '暂无更新说明',
      publishedAt: raw.published_at ?? null,
    };
    const order = compareAppVersions(version, config.currentVersion);
    return { status: order > 0 ? 'update-available' : order < 0 ? 'ahead' : 'up-to-date', latest, error: null };
  } catch (error) {
    return {
      status: 'error',
      latest: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
