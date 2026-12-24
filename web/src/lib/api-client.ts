import type {
  ApiErrorBody,
  AuthCheckResponse,
  CommitGenerateRequest,
  CommitGenerateResponse,
  CommitListResponse,
  CommitReposResponse,
  CommitScanRequest,
  CommitScanResponse,
  CommitStatusPatchRequest,
  CommitStatusPatchResponse,
  ConnectivityTestRequest,
  ConnectivityTestResponse,
  DraftContentResponse,
  DraftListResponse,
  ModelsResponse,
  OwnerScanRequest,
  OwnerScanResponse,
  PolicyGitHubOwnerReposResponse,
  PolicyGitHubOwnersResponse,
  PolishDraftRequest,
  PolishDraftResponse,
  ReplayRequest,
  ReplayResponse,
  RepoCommitStatus,
  RepoPolicyResponse,
  RetryJobResponse,
  RuntimeAgentSettings,
  RuntimeRepoPolicyDto,
  SaveDraftRequest,
  SaveDraftResponse,
  SettingsResponse,
  StatusResponse
} from '@web/lib/types'

export type * from '@web/lib/types'

/** Non-2xx response (or `status === 0` when the network call itself failed). */
export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly body: ApiErrorBody

  constructor(status: number, code: string, body: ApiErrorBody) {
    super(typeof body.message === 'string' ? body.message : code)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.body = body
  }
}

export interface ApiClientOptions {
  /** Called once per `401` so the shell can drop the stored token and show the login screen. */
  readonly onUnauthorized?: () => void
}

type Method = 'GET' | 'PUT' | 'POST' | 'PATCH' | 'DELETE'

const parseBody = async (response: Response): Promise<ApiErrorBody> => {
  const parsed: unknown = await response.json().catch(() => null)
  return typeof parsed === 'object' && parsed !== null ? parsed : {}
}

const send = async <T>(
  token: string,
  options: ApiClientOptions,
  method: Method,
  path: string,
  body?: unknown
): Promise<T> => {
  const headers = new Headers({ Accept: 'application/json', Authorization: `Bearer ${token}` })
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  const response = await fetch(path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
    credentials: 'same-origin'
  }).catch(() => {
    throw new ApiError(0, 'network_error', { message: 'サーバーに接続できません。' })
  })
  if (!response.ok) {
    const errorBody = await parseBody(response)
    if (response.status === 401) options.onUnauthorized?.()
    throw new ApiError(
      response.status,
      typeof errorBody.error === 'string' ? errorBody.error : `http_${response.status}`,
      errorBody
    )
  }
  const payload: T = await response.json()
  return payload
}

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  network_error: 'サーバーに接続できません。ネットワークを確認してください。',
  unauthorized: '認証に失敗しました。トークンを確認してください。',
  admin_api_disabled: '管理 API は無効です（サーバーに ADMIN_API_TOKEN が設定されていません）。',
  github_client_unavailable: 'GitHub クライアントが未設定のため、この操作は利用できません。',
  github_rate_limited: 'GitHub のレート制限に達しました。しばらく待ってから再試行してください。',
  github_not_found: 'GitHub 上でリソースが見つかりません。',
  owner_not_found: '指定されたオーナーまたは組織が GitHub 上に見つかりません。',
  github_auth_failed: 'GitHub 認証に失敗しました（App / トークンの設定を確認してください）。',
  github_unavailable: 'GitHub が一時的に利用できません。再試行してください。',
  draft_not_found: 'ドラフトが見つかりません。',
  job_not_found: 'ジョブが見つかりません。',
  job_not_failed: 'このジョブは failed 状態ではないため再実行できません。',
  lifecycle_not_editable: 'このドラフトは現在編集できません（active / frozen のみ編集可）。',
  pr_not_open: 'Draft PR がすでにクローズ / マージされているため保存できません。',
  pr_closed_after_commit: 'コミットは作成されましたが、Draft PR がすでに閉じられており公開されません。',
  secret_detected: 'API キーなどの秘密情報らしき文字列が含まれています。削除してから再試行してください。',
  payload_too_large: 'リクエストが大きすぎます。',
  invalid_json: 'リクエスト形式が不正です。',
  polish_failed: 'Editor による推敲に失敗しました。時間をおいて再試行してください。',
  repo_not_synced: 'このリポジトリはまだ同期されていません。「同期」を押してコミットを取得してください。',
  commits_already_queued: '選択したコミットの一部はすでに処理キューに入っています。',
  commits_already_written: '選択したコミットの一部はすでに執筆済みです。',
  commits_not_found: '選択したコミットがキャッシュに見つかりません。再同期してください。',
  invalid_commit_shas: 'コミットの指定が不正です（1〜100 件で選択してください）。',
  invalid_note: 'メモが長すぎます（1,000 文字以内にしてください）。',
  commit_api_unavailable: 'このサーバー設定ではコミット取得 API が利用できません。',
  editor_not_configured:
    'Editor エージェントが利用できません。設定タブでプロバイダ・モデル・API Key の状態を確認してください。',
  repo_not_allowed:
    'このリポジトリは対象に含まれていません（設定 → 対象リポジトリ、または ALLOWED_REPOS を確認してください）。',
  repo_denied: 'このリポジトリは拒否リスト (DENIED_REPOS) に含まれています。',
  private_repo_disabled:
    'プライベートリポジトリは無効化されています（設定 → 対象リポジトリの全体スイッチ、または ALLOW_PRIVATE_REPOS を確認してください）。',
  private_repo_not_allowed:
    'このプライベートリポジトリは対象外です（設定 → 対象リポジトリで「プライベートを含める」を確認してください）。',
  policy_invalid:
    '保存済みの対象リポジトリ設定が不正なため拒否しています。設定 → 対象リポジトリで保存し直してください。',
  source_repo_not_found: '元のリポジトリが見つからないため、推敲できません。削除またはアクセス権を確認してください。',
  source_repo_mismatch: '元のリポジトリ名が別のリポジトリを指しているため、推敲できません。',
  policy_unavailable: '対象リポジトリ設定を一時的に読み込めません。しばらく待ってから再試行してください。',
  invalid_policy: '対象リポジトリ設定の内容が不正です。',
  invalid_policy_config: '出力先または拒否リストのリポジトリは選択できません。',
  invalid_owner: 'オーナー名の形式が正しくありません。',
  internal_error: 'サーバー内部エラーが発生しました。'
}

/** Human-readable (Japanese) description of any thrown value; validation issues are appended. */
export function describeApiError(error: unknown): string {
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : '不明なエラーが発生しました。'
  const known = ERROR_MESSAGES[error.code]
  const base = known === undefined ? (typeof error.body.message === 'string' ? error.body.message : error.code) : known
  const details = [
    ...(error.body.issues === undefined ? [] : error.body.issues),
    ...(error.body.problems === undefined ? [] : error.body.problems)
  ]
  return details.length === 0 ? base : `${base}\n${details.join('\n')}`
}

export interface CommitListParams {
  readonly repo?: string
  readonly repoId?: number
  readonly days?: number
  readonly status?: RepoCommitStatus
  readonly branch?: string
  readonly limit?: number
}

const commitListQuery = (params: CommitListParams): string => {
  const query = new URLSearchParams()
  if (params.repo !== undefined) query.set('repo', params.repo)
  if (params.repoId !== undefined) query.set('repoId', String(params.repoId))
  if (params.days !== undefined) query.set('days', String(params.days))
  if (params.status !== undefined) query.set('status', params.status)
  if (params.branch !== undefined) query.set('branch', params.branch)
  if (params.limit !== undefined) query.set('limit', String(params.limit))
  const text = query.toString()
  return text === '' ? '/api/commits' : `/api/commits?${text}`
}

/** Typed client for the admin REST API; every call carries the Bearer token and never caches. */
export function createApiClient(token: string, options: ApiClientOptions = {}) {
  const call = <T>(method: Method, path: string, body?: unknown): Promise<T> =>
    send<T>(token, options, method, path, body)
  return {
    checkAuth: (): Promise<AuthCheckResponse> => call('GET', '/api/auth/check'),
    getStatus: (limit?: number): Promise<StatusResponse> =>
      call('GET', limit === undefined ? '/api/status' : `/api/status?limit=${limit}`),
    listDrafts: (state?: string): Promise<DraftListResponse> =>
      call(
        'GET',
        state === undefined || state === '' ? '/api/drafts' : `/api/drafts?state=${encodeURIComponent(state)}`
      ),
    getDraftContent: (id: number): Promise<DraftContentResponse> => call('GET', `/api/drafts/${id}/content`),
    saveDraftContent: (id: number, body: SaveDraftRequest): Promise<SaveDraftResponse> =>
      call('PUT', `/api/drafts/${id}/content`, body),
    polishDraft: (id: number, body: PolishDraftRequest): Promise<PolishDraftResponse> =>
      call('POST', `/api/drafts/${id}/polish`, body),
    listCommitRepos: (): Promise<CommitReposResponse> => call('GET', '/api/commits/repos'),
    listCommits: (params: CommitListParams): Promise<CommitListResponse> => call('GET', commitListQuery(params)),
    scanCommits: (body: CommitScanRequest): Promise<CommitScanResponse> => call('POST', '/api/commits/scan', body),
    scanOwnerCommits: (body: OwnerScanRequest): Promise<OwnerScanResponse> =>
      call('POST', '/api/commits/scan-owner', body),
    updateCommitStatus: (body: CommitStatusPatchRequest): Promise<CommitStatusPatchResponse> =>
      call('PATCH', '/api/commits/status', body),
    generateFromCommits: (body: CommitGenerateRequest): Promise<CommitGenerateResponse> =>
      call('POST', '/api/commits/generate', body),
    retryJob: (id: number): Promise<RetryJobResponse> => call('POST', `/api/jobs/${id}/retry`),
    replayPr: (body: ReplayRequest): Promise<ReplayResponse> => call('POST', '/api/replay', body),
    getSettings: (): Promise<SettingsResponse> => call('GET', '/api/settings'),
    listModels: (refresh = false): Promise<ModelsResponse> =>
      call('GET', refresh ? '/api/models?refresh=true' : '/api/models'),
    saveSettings: (body: RuntimeAgentSettings): Promise<SettingsResponse> => call('PUT', '/api/settings', body),
    resetSettings: (): Promise<SettingsResponse> => call('DELETE', '/api/settings'),
    testConnectivity: (body: ConnectivityTestRequest): Promise<ConnectivityTestResponse> =>
      call('POST', '/api/settings/test', body),
    getRepoPolicy: (): Promise<RepoPolicyResponse> => call('GET', '/api/policy'),
    saveRepoPolicy: (body: RuntimeRepoPolicyDto): Promise<RepoPolicyResponse> => call('PUT', '/api/policy', body),
    resetRepoPolicy: (): Promise<RepoPolicyResponse> => call('DELETE', '/api/policy'),
    discoverGitHubOwners: (): Promise<PolicyGitHubOwnersResponse> => call('GET', '/api/policy/github/owners'),
    discoverGitHubOwnerRepos: (owner: string): Promise<PolicyGitHubOwnerReposResponse> =>
      call('GET', `/api/policy/github/owners/${encodeURIComponent(owner)}/repos`)
  }
}

export type ApiClient = ReturnType<typeof createApiClient>
