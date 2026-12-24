import { Alert, AlertDescription } from '@web/components/ui/alert'
import type { DiscoveryWarningCode } from '@web/lib/types'

const WARNING_COPY: Readonly<Record<DiscoveryWarningCode, string>> = {
  fine_grained_pat_orgs_limited:
    'Fine-grained PAT では所属する組織をすべて列挙できません。表示されない組織は名前を直接入力してください。',
  pat_missing_org_scope:
    'トークンに read:org スコープがないため、一部の組織が表示されない可能性があります。必要な組織は手動で追加してください。',
  pat_missing_repo_metadata:
    'トークンにリポジトリの Metadata 読み取り権限がないため、公開リポジトリのみ表示している可能性があります。表示されないリポジトリは名前を入力して追加してください。',
  owners_truncated: '件数が多いため、オーナー一覧の一部のみ表示しています。残りは手動で追加してください。',
  repos_truncated:
    '件数が多いため、リポジトリ一覧の一部のみ表示しています。表示されないリポジトリは名前を入力して追加してください。',
  app_installation_pinned: 'GITHUB_APP_INSTALLATION_ID が固定されているため、そのインストール先のみ表示しています。',
  app_not_installed_on_owner:
    'このオーナーには GitHub App がインストールされていません。公開リポジトリのみ表示しています。',
  user_identity_unavailable: 'GitHub のユーザー情報を取得できませんでした。オーナー名を直接入力してください。'
}

export function DiscoveryWarnings({ codes }: { readonly codes: readonly DiscoveryWarningCode[] }) {
  if (codes.length === 0) return null
  return (
    <Alert>
      <AlertDescription>
        <ul className='space-y-1'>
          {codes.map((code) => (
            <li key={code}>{WARNING_COPY[code]}</li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  )
}
