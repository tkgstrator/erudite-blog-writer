<img src="assets/icon.svg" width="64" height="64" alt="">

# BlogWriter

監視対象リポジトリで **Pull Request がマージされるたびに**、その変更内容から LLM でブログ記事の下書きを生成し、[`tkgstrator/erudite-blog-contents`](https://github.com/tkgstrator/erudite-blog-contents) に **Draft Pull Request** として提出する サービスです。**Docker Compose 版**（Bun / SQLite）と **Cloudflare Workers 版**（Durable Object SQLite）の 2 通りで動かせ、Hono / Vercel AI SDK を共通で使います。ブラウザから記事の編集・ジョブ管理・エージェント設定ができる **Web UI** も同梱しています。

- 1 リポジトリにつき 1 本の下書き記事を育てます。2 回目以降のマージでは、**新しい `##` セクションだけ**を既存記事の末尾に追記します。
- 記事は **人間がレビューして Draft PR をマージするまで公開されません**。
- Created in [T3 Code](https://t3.codes).

## アーキテクチャ

<a href="docs/architecture.html">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/architecture-dark.png">
    <img src="docs/architecture.png" alt="BlogWriter architecture: GitHub webhook → Cloudflare Tunnel → Hono / SQLite / Worker on Bun (Docker Compose) → LLM provider → Draft PR on erudite-blog-contents → GitHub Actions → Astro on Cloudflare Workers + Bluesky">
  </picture>
</a>

> 図のソースは自己完結 HTML の [`docs/architecture.html`](docs/architecture.html) です ([stack-diagram](https://github.com/caru-ini/stack-diagram) で生成)。

```mermaid
flowchart LR
    GH["GitHub Webhook<br/>POST /webhooks/github"] -->|"HMAC 検証 + ポリシー判定"| ACK["202 Accepted"]
    ACK --> Q[("SQLite Queue<br/>WAL / FIFO per repo")]
    Q --> W["Background Worker"]
    W --> L["LLM Section Generator<br/>(openai / anthropic / google / openai-compatible)"]
    L --> D["erudite-blog-contents<br/>blogwriter/* ブランチ + Draft PR"]
    D --> H["人間がレビューして<br/>Draft PR をマージ"]
    H --> P["Astro + Cloudflare Workers デプロイ<br/>+ Bluesky 投稿"]
```

- **Webhook 受信 (`POST /webhooks/github`)** は GitHub / LLM への外向き通信を一切行いません。生バイト列に対する HMAC-SHA256 検証 → fail-closed なポリシー判定 → SQLite へ 1 トランザクションで投入 → `202 Accepted` で即応答します。
- **Worker** がジョブを非同期に処理します。同一リポジトリ内は厳密な FIFO、異なるリポジトリ間は `WORKER_CONCURRENCY` まで並列です。
- すべてのジョブ状態遷移は `claim_token` によるフェンシングで保護され、クラッシュ後はリース失効 → 再取得 → GitHub 側の状態照合で**二重コミットなしに**復旧します。

## 実行方式の選び方

| 観点         | Docker Compose 版                                    | Cloudflare Workers 版                                     |
| ------------ | ---------------------------------------------------- | --------------------------------------------------------- |
| 実行基盤     | 自前のホスト / VPS (Bun + `bun:sqlite`)              | Workers + SQLite Durable Object (`BlogwriterCoordinator`) |
| 外部公開     | Cloudflare Tunnel / リバースプロキシが必要           | `*.workers.dev` / カスタムドメインでそのまま HTTPS 公開   |
| 運用負荷     | コンテナ・`./data` のバックアップを自前で管理        | サーバーレス。インフラ管理不要                            |
| 向いている人 | 既に常時稼働のホストがある / ローカル LLM を使いたい | ホストを持ちたくない / API Gateway 経由の LLM を使う      |

> **単一ライター原則**: 同じブログリポジトリ (`BLOG_REPO_OWNER` / `BLOG_REPO_NAME`) に対して、**Docker 版と Workers 版を同時に稼働させないでください**。それぞれが別々の SQLite でキューと下書きの状態を持つため、同時稼働すると同じ PR から二重に下書きブランチ・Draft PR が作られます。切り替える際は、旧側の Webhook を無効化（または停止）してから新側を有効化してください。

## なぜ Draft PR + セクション追記のみなのか

`erudite-blog-contents` の `outgoing_webhook.yaml` は `master` の `blog/**` への push で **即座に Cloudflare を再ビルドし Bluesky に投稿**します（frontmatter の内容に関わらず）。そのため BlogWriter は以下を守ります。

1. **`master` へ直接 push しない**。コミットは `blogwriter/<repo>-<YYYYMMDD>-<hex6>` 形式の管理ブランチにのみ GraphQL `createCommitOnBranch` で書き込み、`BLOG_BASE_BRANCH` / 規定外のブランチ名 / 規定外のファイルパスへの書き込みは実行時ガードで拒否します。
2. **生成する frontmatter に `draft` を含めない**。下書き状態は GitHub の Draft PR そのもので表現するため、PR をマージするだけで公開され、追加コミットは不要です。
3. **人間の編集をバイト単位で保持**。初回のみ記事全体を生成し、以降の更新は LLM に「新セクション (`sectionHeading` / `sectionMarkdown`) だけ」を生成させ、既存の frontmatter・本文には一切触れずに決定的に追記します。進捗チェックリストは PR 説明文ではなく Bot 所有のコメントに書きます。
4. **コミットは HEAD 条件付き**。`expectedHeadOid` に、読み取り時点で固定した commit OID を指定するため、人間の push と競合した場合は上書きではなく再試行になります。

## クイックスタート (Docker Compose)

```bash
cp .env.example .env      # 必須項目を埋める (下記「環境変数」参照)
mkdir -p data             # SQLite の保存先 (コンテナ内 /data)
sudo chown 1000:1000 data # コンテナ実行ユーザー (bun, uid 1000) が書き込めること
docker compose up -d --build
curl -fsS http://127.0.0.1:3000/healthz
```

- ポートは `127.0.0.1:${PORT:-3000}` にのみ公開されます。外部公開は Cloudflare Tunnel / リバースプロキシ経由で行ってください（後述）。
- コンテナは `read_only` / `cap_drop: ALL` / `no-new-privileges` で動作します。永続化されるのは `./data` のみです。
- 起動時に設定が不正、または許可リストが未設定 (`ALLOWED_REPOS` が空かつ `ALLOW_ALL_PUBLIC_REPOS=false`) の場合は **終了コード 1 で起動を拒否**します（fail-closed）。
- ログは `docker compose logs -f blogwriter`。トークン・署名・秘密鍵などは自動でマスクされます。
- `ADMIN_API_TOKEN` を設定すると `http://127.0.0.1:3000/` で Web UI が使えます（詳細は「Web UI」）。

## Cloudflare Workers デプロイ

Workers 版は SQLite Durable Object にキューを持ち、Web UI を Workers Static Assets として同じ Worker から配信します（設定は [`wrangler.jsonc`](wrangler.jsonc)）。トップレベルは開発用 (`blogwriter-dev`) で、**本番は必ず `--env production`** を付けるため、うっかり `wrangler deploy` しても本番は上書きされません。

1. **非秘密の設定を調整**: `wrangler.jsonc` の `env.production.vars` を編集します（名前付き環境はトップレベルの `vars` を継承しないため、`env.production` 側を直接直します）。

   | 変数                                          | 調整内容                                                  |
   | --------------------------------------------- | --------------------------------------------------------- |
   | `ALLOWED_REPOS`                               | 監視対象 (`owner/repo` / `owner/*`)。**空だと起動拒否**   |
   | `BLOG_REPO_OWNER` / `BLOG_REPO_NAME`          | 下書きの提出先ブログリポジトリ                            |
   | `LLM_PROVIDER` / `LLM_MODEL` / `LLM_BASE_URL` | 既定は `openai-compatible` + `gpt-4o`。Gateway に合わせる |

2. **秘密情報を Secrets に登録**（`vars` には絶対に書かない）:

   ```bash
   bunx wrangler secret put GITHUB_WEBHOOK_SECRET --env production
   bunx wrangler secret put GITHUB_TOKEN --env production        # PAT モード (App モードなら GITHUB_APP_ID + GITHUB_APP_PRIVATE_KEY)
   bunx wrangler secret put BLOG_GITHUB_TOKEN --env production   # 任意: ブログリポジトリ用に別トークン
   bunx wrangler secret put LLM_API_KEY --env production
   bunx wrangler secret put ADMIN_API_TOKEN --env production     # 32 文字以上: openssl rand -hex 32
   ```

   ローカル開発 (`bun run dev:worker`) では同じキーを `.dev.vars` に書きます。

3. **ビルドとデプロイ**:

   ```bash
   bun install
   bun run build:web && bun run deploy:worker   # Web UI を dist/web に生成 → wrangler deploy --env production --keep-vars
   curl -fsS https://<your-worker>.workers.dev/healthz
   ```

   `deploy:worker` は `--keep-vars` 付きなので、ダッシュボードで編集した変数は上書きされません。事前に `bun run build:worker` (dry-run) でバンドルを確認できます。

4. GitHub Webhook の Payload URL を `https://<your-worker>/webhooks/github` に設定します（「GitHub Webhook の登録」参照）。

> **Workers Paid プランを推奨します。** LLM 呼び出しを含むジョブは 1 件あたり数十秒かかることがあり、Free プランの CPU 時間・サブリクエスト上限や Durable Object (SQLite) の制約に収まらず失敗しやすくなります。また Durable Object の SQLite ストレージは Paid プランでの利用が前提です。

## 環境変数

すべての項目と既定値は [`.env.example`](.env.example) に、検証ロジックは [`src/config.ts`](src/config.ts) にあります。空値 (`KEY=`) は未設定として扱われます。

### 必須

| 変数                                                     | 説明                                                                   |
| -------------------------------------------------------- | ---------------------------------------------------------------------- |
| `GITHUB_WEBHOOK_SECRET`                                  | GitHub Webhook に設定する共有シークレット                              |
| `LLM_PROVIDER`                                           | `openai` / `anthropic` / `google` / `openai-compatible`                |
| `LLM_MODEL`                                              | プロバイダ側のモデル ID                                                |
| `ALLOWED_REPOS` **または** `ALLOW_ALL_PUBLIC_REPOS=true` | 対象リポジトリの許可 (後述)                                            |
| 認証情報                                                 | PAT モードなら `GITHUB_TOKEN`、App モードなら `GITHUB_APP_ID` + 秘密鍵 |

### GitHub 認証

| 変数                                                             | 既定値         | 説明                                                                                                                     |
| ---------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `GITHUB_AUTH_MODE`                                               | `pat`          | `pat` または `app`                                                                                                       |
| `GITHUB_TOKEN`                                                   | —              | **PAT モード必須**。監視対象リポジトリの PR を読める権限                                                                 |
| `BLOG_GITHUB_TOKEN`                                              | `GITHUB_TOKEN` | ブログリポジトリ用。`contents:write` / `pull_requests:write` / `issues:write` が必要                                     |
| `GITHUB_APP_ID`                                                  | —              | **App モード必須**                                                                                                       |
| `GITHUB_APP_PRIVATE_KEY` / `GITHUB_APP_PRIVATE_KEY_PATH`         | —              | どちらか一方のみ。生 PEM (`\n` エスケープ可) / base64 PEM / ファイルパス。Docker ではパス指定 + 読み取り専用マウント推奨 |
| `GITHUB_APP_INSTALLATION_ID` / `BLOG_GITHUB_APP_INSTALLATION_ID` | 自動解決       | 未指定ならリポジトリごとに `GET /repos/{owner}/{repo}/installation` で解決                                               |
| `GITHUB_TIMEOUT_MS`                                              | `20000`        | GitHub API 1 リクエストあたりのタイムアウト                                                                              |

**PAT と GitHub App の使い分け**: 手軽に始めるなら PAT。本番運用では GitHub App を推奨します（リポジトリ単位・最小権限の短命な installation token を都度発行: 監視元は `contents:read` / `pull_requests:read` / `metadata:read`、ブログ側は `contents:write` / `pull_requests:write` / `issues:write` / `metadata:read`）。App モードの例:

```dotenv
GITHUB_AUTH_MODE=app
GITHUB_APP_ID=123456
GITHUB_APP_PRIVATE_KEY_PATH=/run/secrets/github-app.pem
```

```yaml
# compose.yaml の volumes に追加
- ./secrets/github-app.pem:/run/secrets/github-app.pem:ro
```

### 対象リポジトリのポリシー (fail-closed)

| 変数                                | 既定値                                                       | 説明                                                                                                                 |
| ----------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `ALLOWED_REPOS`                     | 空                                                           | `owner/repo` または `owner/*` のカンマ区切り (大文字小文字無視)                                                      |
| `ALLOW_ALL_PUBLIC_REPOS`            | `false`                                                      | `true` で全 **public** リポジトリを許可。private は決して許可しません                                                |
| `ALLOW_PRIVATE_REPOS`               | `false`                                                      | private を扱うには `true` **かつ** `ALLOWED_REPOS` での明示一致が必要。コードと diff が LLM プロバイダへ送信されます |
| `DENIED_REPOS`                      | 空                                                           | 拒否リスト。**すべての許可ルールに優先**                                                                             |
| `TARGET_BRANCH_MODE`                | `default`                                                    | `default` (リポジトリの既定ブランチ宛て) / `allowlist` / `any`                                                       |
| `TARGET_BRANCH_ALLOWLIST`           | 空                                                           | `allowlist` モード時のブランチ名 (必須)                                                                              |
| `SKIP_LABELS`                       | `no-blog,skip-blog`                                          | このラベルが付いた PR は対象外                                                                                       |
| `IGNORE_BOT_PRS` / `IGNORED_ACTORS` | `true` / `dependabot[bot],renovate[bot],github-actions[bot]` | Bot 作成の PR を除外                                                                                                 |

ブログリポジトリ自身の PR は常に無視されます（自己ループ防止）。

`ALLOWED_REPOS` / `ALLOW_ALL_PUBLIC_REPOS` / `ALLOW_PRIVATE_REPOS` は**既定値**です。Web UI で対象リポジトリを保存すると、再デプロイなしで次の Webhook・同期・ジョブからこの 3 つの代わりに保存済みポリシーが使われます（「Web UI」参照）。`DENIED_REPOS` は環境変数のみで、保存済みポリシーより常に優先されます。

### ブログ出力先・ワーカー

| 変数                                 | 既定値                                 | 説明                                                                                 |
| ------------------------------------ | -------------------------------------- | ------------------------------------------------------------------------------------ |
| `BLOG_REPO_OWNER` / `BLOG_REPO_NAME` | `tkgstrator` / `erudite-blog-contents` | 下書きの提出先                                                                       |
| `BLOG_BASE_BRANCH`                   | `master`                               | Draft PR のベース。**直接 push は絶対にしません**                                    |
| `BLOG_TIMEZONE`                      | `Asia/Tokyo`                           | `blog/YYYY/MM/` をマージ日時から決める際の IANA タイムゾーン                         |
| `BLOG_DEFAULT_AUTHORS`               | `tkgstrator`                           | frontmatter の既定 authors (カンマ区切り)                                            |
| `BLOG_STYLE_PROMPT_FILE`             | —                                      | 文体指示ファイル (システムプロンプトに追記。コンテナへマウントすること)              |
| `FREEZE_WHEN_READY_FOR_REVIEW`       | `true`                                 | Draft PR が Ready for review になったら凍結し、次回から新しい下書きを開始            |
| `WORKER_CONCURRENCY`                 | `2`                                    | 異なるリポジトリの並列処理数 (1〜8)                                                  |
| `JOB_LEASE_MS` / `SHUTDOWN_GRACE_MS` | `120000` / `25000`                     | ジョブのリース期間 / 終了待機時間 (compose の `stop_grace_period` はこれより長く)    |
| `MAX_DRAFT_FILE_BYTES`               | `524288`                               | 追記対象として読み込む既存記事の最大サイズ                                           |
| `WEBHOOK_MAX_BODY_BYTES`             | `1048576`                              | Webhook 本文の上限 (超過は `413`)                                                    |
| `DATA_DIR` / `PORT` / `LOG_LEVEL`    | `./data` / `3000` / `info`             | Docker では `DATA_DIR=/data` 固定、`PORT` はホスト側公開ポートのみに作用             |
| `BLOG_STYLE_PROMPT`                  | —                                      | 文体指示のインライン指定 (Workers でも利用可。`BLOG_STYLE_PROMPT_FILE` とは併用不可) |
| `ADMIN_API_TOKEN`                    | —                                      | Web UI / `/api/*` の Bearer トークン (32 文字以上)。未設定なら `/api/*` は `503`     |

### LLM プロバイダ

| 変数                                                    | 既定値                               | 説明                                                              |
| ------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------- |
| `LLM_API_KEY`                                           | —                                    | クラウドプロバイダでは必須。ローカルの openai-compatible では任意 |
| `LLM_BASE_URL`                                          | —                                    | `openai-compatible` では必須                                      |
| `LLM_SUPPORTS_STRUCTURED_OUTPUTS`                       | クラウド `true` / compatible `false` | プロバイダが `response_format` を拒否する場合は `false`           |
| `LLM_TEMPERATURE` / `LLM_MAX_TOKENS` / `LLM_TIMEOUT_MS` | `0.4` / `4096` / `90000`             | 範囲は 0〜2 / 512〜32768 / 5000〜300000                           |

```dotenv
# OpenAI
LLM_PROVIDER=openai
LLM_MODEL=gpt-5.5
LLM_API_KEY=sk-...

# Anthropic (Claude)
LLM_PROVIDER=anthropic
LLM_MODEL=claude-sonnet-5-5
LLM_API_KEY=sk-ant-...

# Google (Gemini)
LLM_PROVIDER=google
LLM_MODEL=gemini-2.5-pro
LLM_API_KEY=AIza...

# Ollama (ホスト上で動作。コンテナからは host.docker.internal 経由)
LLM_PROVIDER=openai-compatible
LLM_BASE_URL=http://host.docker.internal:11434/v1
LLM_MODEL=qwen3:32b

# vLLM
LLM_PROVIDER=openai-compatible
LLM_BASE_URL=http://vllm.internal:8000/v1
LLM_MODEL=Qwen/Qwen3-32B
LLM_API_KEY=token-if-required

# OpenRouter
LLM_PROVIDER=openai-compatible
LLM_BASE_URL=https://openrouter.ai/api/v1
LLM_MODEL=anthropic/claude-sonnet-5-5
LLM_API_KEY=sk-or-...
LLM_SUPPORTS_STRUCTURED_OUTPUTS=true   # 利用モデルが対応している場合のみ
```

### API Gateway (`openai-compatible`) 設定例

Cloudflare AI Gateway / LiteLLM / OpenRouter など、OpenAI 互換 (`/chat/completions`) の Gateway を経由する場合は `openai-compatible` を使い、`LLM_MODEL` に **Gateway が解釈するモデル名またはエージェント ID** を指定します。

```dotenv
LLM_PROVIDER=openai-compatible
LLM_BASE_URL=https://gateway.example.com/v1
LLM_MODEL=my-blog-agent              # Gateway 側のエージェント ID / モデル名
LLM_API_KEY=gateway-key              # Workers では wrangler secret put LLM_API_KEY
LLM_SUPPORTS_STRUCTURED_OUTPUTS=false # Gateway が response_format を拒否する場合
```

Workers 版では `LLM_PROVIDER` / `LLM_MODEL` / `LLM_BASE_URL` を `wrangler.jsonc` の `env.production.vars` に、`LLM_API_KEY` を Secrets に置きます。デプロイ後は Web UI の **Settings** タブから再デプロイなしでエージェント ID や Base URL を切り替えられます（API キーだけは環境変数 / Secrets 固定）。

> モデル名は一例です。利用するプロバイダの最新のモデル ID を指定してください。構造化出力に未対応のモデルでは `LLM_SUPPORTS_STRUCTURED_OUTPUTS=false` にしてください。

## GitHub Webhook の登録

監視したい各リポジトリ (または Organization) の **Settings → Webhooks → Add webhook** で次のとおり設定します。

| 項目         | 値                                                         |
| ------------ | ---------------------------------------------------------- |
| Payload URL  | `https://<your-host>/webhooks/github`                      |
| Content type | `application/json`                                         |
| Secret       | `.env` の `GITHUB_WEBHOOK_SECRET` と同じ値                 |
| Events       | _Let me select individual events_ → **Pull requests** のみ |
| Active       | ✔                                                          |

- 登録直後の `ping` には `200` が返ります。**マージされた PR** (`closed` かつ `merged`) のみがキューに入り、受理時は `202 Accepted` です。
- コンテナは `127.0.0.1` にのみバインドされるため、Cloudflare Tunnel (`cloudflared tunnel --url http://127.0.0.1:3000` など) またはリバースプロキシ (Caddy / nginx) で HTTPS 終端して公開してください。パスは `/webhooks/github` のみ転送すれば十分です。
- GitHub の **Recent Deliveries** から失敗した配信を再送できます（配信 ID / `(リポジトリ, PR, merge commit)` で冪等なので二重処理されません）。

## Web UI

記事の閲覧・編集、ジョブ管理、エージェント設定を行うブラウザ UI です。Docker 版は `http://127.0.0.1:3000/`、Workers 版は Worker の URL で開きます。

- **有効化**: `ADMIN_API_TOKEN` を **32 文字以上** で設定します（例: `openssl rand -hex 32`）。**未設定の場合 `/api` と `/api/*` は fail-closed で `503` を返し**、Web UI は使えません（Webhook は影響なし）。初回アクセスで同じトークンを入力すると、以降の `/api/*` 呼び出しに `Authorization: Bearer` として付与されます。
- **Drafts (記事ビューワ & エディタ)**: 進行中の Draft PR の記事をライブプレビューしながら編集できます。保存は `expectedHeadOid` 付きで行われ、人間や別の更新と**競合した場合は上書きせず**検知して再読込を促します。
- **Jobs / Replay**: キュー件数 (`pending` / `running` / `completed` / `failed`)、直近ジョブ、`failed` ジョブの **Retry**、マージ済み PR の **手動 Replay**（`force` はポリシーのみ回避し、未マージ PR・fork PR・ブログリポジトリ自身・`DENIED_REPOS`・不正な保存済みポリシーは常に拒否）。CLI の `status` / `replay` / `retry` と同等です。
- **Settings (エージェント設定)**: 再デプロイ・再起動なしで、次のジョブから以下を変更できます。
  - **グローバル**: プロバイダ、モデル / エージェント ID、API Gateway Base URL、構造化出力 (`auto` / `enabled` / `disabled`)、temperature、max tokens、文体指示 (`stylePrompt`)
  - **リポジトリ別**: `owner/repo` ごとの上書き（優先順位は リポジトリ別 → グローバル → 環境変数）
  - 保存は検証付き (`PUT /api/settings`)、**Reset to env defaults** で全上書きを破棄します。
  - **API キーは Web UI から設定も表示もできません**（`hasApiKey` の有無のみ表示）。`LLM_API_KEY` は常に環境変数 / Workers Secrets です。
- **対象リポジトリ (`/api/policy`)**: 記事化の対象にする GitHub オーナー / リポジトリと private の扱いを、再デプロイなしで変更できます。
  - オーナーごとに「すべて」または「選択したリポジトリ」を指定します。private は**全体スイッチ**と**オーナーごとのオプトイン**の両方がオンのときだけ対象になります（対象になったコードと diff は LLM プロバイダへ送信されます）。
  - 対象から外すと、待機中・実行中のジョブも次に LLM へ送信する前に `failed` になります。LLM への送信（Writer・構造化出力のフォールバック・Editor の自動推敲）ごとに、GitHub 上の公開状態・リポジトリ ID と保存済みポリシーを読み直して判定します。オーナーを 0 件で保存すると取り込みを一時停止します。
  - 保存済みポリシーが壊れている場合は環境変数へ戻さず**全リポジトリを拒否**します。保存し直すか、`DELETE /api/policy` で環境変数の既定値に戻してください。
  - ストレージ障害でポリシーを**一時的に読めない**場合は「壊れている」とは扱いません。ジョブは再試行され、Webhook と API は `503 policy_unavailable` を返します（Webhook は「対象外」として記録されないため、GitHub から再配信できます）。
  - Drafts の手動推敲も送信直前に同じ判定を行い、対象外なら `403`（理由コード付き）を返します。
  - **同期済みコミットの扱い**: private を対象外にしても、すでにキャッシュしたコミットの見出しなどは一覧で閲覧でき、`unwritten` / `ignored` のステータス変更もできます（どちらもローカルのみの操作）。ダイジェスト記事の生成 (Web UI / `commits generate`) は投入前に GitHub の最新の公開状態を確認し、対象外または確認できない場合は投入しません。
  - オーナー候補は対象リポジトリ側の認証情報 (`GITHUB_TOKEN` / GitHub App) で取得します。classic PAT は `read:org` がないと一部の組織が、fine-grained PAT は仕様上すべての組織を列挙できないため、手動入力も使えます。
  - **Webhook は自動作成されません**。新しいオーナーは GitHub 側の設定も必要です（「GitHub Webhook の登録」参照）。

## 運用 CLI

ダウンタイム中に取りこぼした Webhook の復旧や、失敗ジョブの再投入のための CLI です。稼働中のコンテナと同じ SQLite を使います。

```bash
docker compose exec blogwriter bun run cli status
docker compose exec blogwriter bun run cli status --json
docker compose exec blogwriter bun run cli replay owner/repo 123
docker compose exec blogwriter bun run cli backfill owner/repo --limit 10
docker compose exec blogwriter bun run cli retry 42
docker compose exec blogwriter bun run cli --help
```

| コマンド                                      | 説明                                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `status [--json]`                             | キュー件数 (`pending` / `running` / `completed` / `failed`)、進行中の下書き、直近の失敗ジョブ     |
| `replay <owner/repo> <prNumber> [--force]`    | マージ済み PR を GitHub から取得して投入。未マージ PR は拒否。既に投入済みなら `duplicate` と表示 |
| `backfill <owner/repo> [--limit n] [--force]` | 直近にマージされた PR (既定 20、最大 100) を古い順に投入。投入済み・未マージはスキップ            |
| `retry <jobId>`                               | `failed` のジョブを `pending` に戻し、試行回数をリセット                                          |

- `replay` / `backfill` は Webhook と**同じポリシー判定** (許可・拒否リスト、private、ブランチ、ラベル、Bot) を適用します。`--force` はこのポリシーのみを回避します（未マージ PR・fork PR・ブログリポジトリ自身・`DENIED_REPOS`・不正な保存済みポリシーは `--force` でも拒否）。`--force` で投入したジョブも、LLM に送る前の対象リポジトリ判定は省略されません。
- 投入は Webhook と同じ冪等キー `(source_repo_id, pr_number, merge_commit_sha)` で行うため、何度実行しても二重生成されません。
- 終了コードは成功 `0`、使い方の誤り・実行時エラー・`replay` の拒否は `1` です。
- ローカル開発時は `bun run cli status` のようにそのまま実行できます。

## セキュリティと一貫性の保証

- **Webhook**: 本文を 1 MiB (設定可) で打ち切りつつストリーム読込 → 生バイト列に対し `timingSafeEqual` で HMAC-SHA256 検証。検証前は一切処理しません。
- **fail-closed ポリシー**: 許可リスト未設定では起動せず、private は二重のオプトインが必要、拒否リストが常に優先、不正な保存済みポリシーは全拒否、fork PR・Bot PR・スキップラベルは除外。
- **秘密情報の保護**: `.env` / 鍵 / 認証情報系ファイルは diff から除外し、PR 入力 (LLM へ送る前) と LLM 出力 (コミット前) の両方でトークン・秘密鍵・Bearer 等を `[REDACTED_SECRET]` に置換。ログも再帰的にマスクします。
- **プロンプトインジェクション対策**: 信頼できない入力は呼び出しごとの乱数ナンスで囲んだ XML ブロックに隔離。LLM はコミットメッセージ・ブランチ名・パス・ベースブランチを一切制御できません。
- **Markdown 安全性**: 生 HTML の危険タグ、`javascript:` 等の URI、イベントハンドラ属性を含む出力はコミット前に拒否します。
- **耐久性と排他**: SQLite は `WAL` + `synchronous=FULL`。ジョブごとの `claim_token` と有効なリースを毎回の状態遷移で検証し、期限切れリースは自動回収されます。GitHub への書き込みは `expectedHeadOid` 条件付きで、コミット見出しに埋め込む操作トークン `[<hash12>]` により再実行しても重複コミットが発生しません。
- **管理 API**: `ADMIN_API_TOKEN` (32 文字以上) による Bearer 認証。未設定時は fail-closed (`503`)。設定の読み書きは API キーを含まず、`apiKey` 等の未知キーは `400` で拒否します。
- **コンテナ**: 非 root、`read_only` ルートファイルシステム、全 capability 削除、`no-new-privileges`。

## 開発

```bash
bun install
bun test                  # テスト一式
bun run typecheck         # tsc --noEmit
bun run check             # biome (lint + format + import 整理 + 400 行制限などのカスタムルール)
bun run format            # biome format --write .
bun run dev               # --watch で起動 (.env を読み込み)
bun run dev:web           # Web UI の Vite 開発サーバー
bun run dev:worker        # wrangler dev (Workers 版を .dev.vars で起動)
bun run build:web         # Web UI を dist/web にビルド
bun run typecheck:all     # サーバー / Worker / Web の型チェック
```

- TypeScript のファイルは 400 行以内、`@/` エイリアスのみ使用 (相対 import・`.js` 拡張子なし)、`let` と `new Date()` は禁止 (時刻は注入された `Clock` を使用) です。
- コミットメッセージは Conventional Commits (`.commitlintrc.yaml`) に従ってください。CI は `.github/workflows/integration.yaml` (lint / format / 行数 / テスト / commitlint) と `deployment.yaml` (イメージのビルドとデプロイ) です。
