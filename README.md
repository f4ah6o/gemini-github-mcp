# gemini-github-mcp

Google Gemini（カスタムアプリ / Gemini Task）から、安全に GitHub リポジトリの作成・管理・ブランチ/タグ/リリース操作・コミット・PR/レビュー/チェック・Issue/ラベル/マイルストーン・GitHub Actions 制御/変数/シークレット/環境・コード/Issue 検索・セキュリティアラート・Webhook・Pages を操作するための **Cloudflare Workers + Hono + MCP (Streamable HTTP)** サーバーです。

詳細なセットアップ手順・トラブルシューティング・AI エージェント向け運用ルールは [SETUP.md](./SETUP.md) を参照してください。

## 特徴

- **単一 Worker 構成 (`cloudflare.config.ts`)**: OAuth 2.0（Discovery / DCR / PKCE / 30日トークン / 非ローテーションリフレッシュ）とステートレス MCP (`/mcp`)、GitHub Webhook 受信 (`/webhooks/github`) + MCP Events (`SEP-3415` Webhook / Poll モード) を 1 つの Cloudflare Worker + KV で完結。
- **GitHub App / PAT デュアル認証 (`src/github-auth.ts`)**: `GITHUB_APP_ID`・`GITHUB_APP_PRIVATE_KEY`（PKCS#8 PEM）・`GITHUB_APP_INSTALLATION_ID` を設定すると Web Crypto RS256 JWT で Installation Token を自動発行・KV キャッシュ（50分）。未設定時は Fine-grained PAT (`GITHUB_TOKEN`) にフォールバック。
- **サーバー側での破壊防止ガード (`src/guard.ts`)**:
  - `ALLOWED_REPOS` ホワイトリスト（書き込み・管理/機密系読み取り・新規リポジトリ作成に必須。未設定時はフェイルクローズ）
  - **公開リポジトリの読み取り専用アクセス（既定有効 / `ALLOW_PUBLIC_READ=false` で無効化可）**: `ALLOWED_REPOS` 外でもコード・ツリー・Issue・PR・Commit・Release 等の公開読み取りツールは利用可能。認証は `GITHUB_PUBLIC_READ_TOKEN`（任意の権限ゼロ PAT）→ 未設定時は未認証リクエストにフォールバックし、自分の非公開リポジトリ誤読を構造的に防止
  - `PROTECTED_BRANCHES`（既定 `main,master`）への直プッシュ・削除禁止
  - `ALLOWED_BRANCH_PREFIX`（既定 `gemini/`）以外のブランチ作成・更新・削除（単独削除およびマージ/クローズ後削除）を禁止
  - ドラフト PR・外部フォークからの PR マージを禁止
  - `force: false` 固定（履歴書き換え不可）
  - 1コミットあたりのファイル数・1ファイルサイズ上限・パストラバーサル拒否・Webhook HTTPS 強制
- **GitHub Actions CI & 自動デプロイ (`cf deploy`)**: パブリックリポジトリに本番 KV ID をコミットせず、GitHub Secrets 経由で安全にデプロイ。

## 公開ツール一覧（78 ツール）

### リポジトリ・Git・タグ・リリース（19 ツール）

| ツール名 | 用途 |
|---|---|
| `github_list_repositories` | アクセス可能なリポジトリ一覧取得（`ALLOWED_REPOS` でフィルタ） |
| `github_get_repository` | リポジトリの詳細メタデータ取得 |
| `github_create_repository` | 新規リポジトリを作成（既定 `private: true` / `auto_init: true`、`ALLOWED_REPOS` 準拠） |
| `github_update_repository` | リポジトリ設定（説明・トピック・マージ方式等）の更新 |
| `github_list_tree` | リポジトリ内のファイル一覧取得 |
| `github_get_file` | UTF-8 ファイルの内容と SHA 取得 |
| `github_list_branches` | ブランチ一覧と保護状態を取得 |
| `github_create_branch` | ベースブランチから `gemini/*` ブランチを作成 |
| `github_delete_branch` | `gemini/*` 作業ブランチを単独削除（保護ブランチ・プレフィックス外は拒否） |
| `github_commit_files` | 複数ファイルの追加・全文更新（`upsert`）・差分パッチ適用（`patch`: `edits` / `unified_diff` + 任意 `expected_sha`）・削除（`delete`）を 1 コミットでプッシュ（`mode: "100755"` 対応） |
| `github_list_commits` | コミット履歴の一覧取得 |
| `github_get_commit` | 単一コミットの詳細と変更ファイル取得 |
| `github_compare_commits` | 2 つのブランチ/タグ/SHA 間の差分・コミット比較 |
| `github_list_tags` | Git タグ一覧取得 |
| `github_create_tag` | Git タグ作成（軽量タグ / 注釈付きタグ） |
| `github_list_releases` | リリース一覧取得 |
| `github_create_release` | リリース作成（リリースノート自動生成対応） |
| `github_update_release` | リリース更新 |
| `github_delete_release` | リリース削除 |

### Pull Requests・レビュー・チェック（16 ツール）

| ツール名 | 用途 |
|---|---|
| `github_list_pull_requests` | オープン中 PR の一覧取得（重複防止） |
| `github_get_pull_request` | 単一 PR の詳細・マージ可否・変更統計取得 |
| `github_create_pull_request` | 作業ブランチから PR を作成 |
| `github_update_pull_request` | PR のタイトル・本文・ベースブランチ・状態更新 |
| `github_merge_pull_request` | オープン中の非ドラフト PR をマージ（`merge`/`squash`/`rebase`、任意の `delete_branch` 対応） |
| `github_close_pull_request` | オープン中の PR をクローズ（任意のクローズコメント投稿・`delete_branch` 対応） |
| `github_get_pull_request_diff` | PR の変更ファイル一覧と diff パッチ取得 |
| `github_list_pull_request_commits` | PR に含まれるコミット一覧取得 |
| `github_list_pull_request_reviews` | PR のレビュー一覧取得 |
| `github_create_pull_request_review` | PR レビュー投稿（`APPROVE` / `REQUEST_CHANGES` / `COMMENT`） |
| `github_list_pull_request_review_comments` | PR の行コメント一覧取得 |
| `github_create_pull_request_review_comment` | PR の特定ファイル・行へのインラインレビューコメント投稿 |
| `github_request_reviewers` | PR へのレビュアー・チームレビュアー指定 |
| `github_update_pull_request_branch` | PR の head ブランチをベースブランチ最新に追従更新 |
| `github_list_check_runs` | コミットに対する GitHub Checks 実行結果一覧取得 |
| `github_get_commit_status` | コミットの combined status（CI ステータス）取得 |

### Issues・コメント・ラベル・マイルストーン（15 ツール）

| ツール名 | 用途 |
|---|---|
| `github_list_issues` | Issue 一覧取得（PR は除外） |
| `github_get_issue` | 単一 Issue の詳細取得 |
| `github_create_issue` | Issue 作成 |
| `github_update_issue` | Issue のタイトル・本文・状態・担当者・ラベル・マイルストーン更新 |
| `github_list_comments` | Issue / PR のコメント一覧取得 |
| `github_add_comment` | Issue / PR へのコメント投稿 |
| `github_update_comment` | Issue / PR コメントの編集 |
| `github_delete_comment` | Issue / PR コメントの削除 |
| `github_list_labels` | ラベル一覧取得 |
| `github_create_label` | ラベル作成 |
| `github_update_label` | ラベル更新 |
| `github_delete_label` | ラベル削除 |
| `github_list_milestones` | マイルストーン一覧取得 |
| `github_create_milestone` | マイルストーン作成 |
| `github_update_milestone` | マイルストーン更新 |

### GitHub Actions・変数・シークレット・デプロイ（16 ツール）

| ツール名 | 用途 |
|---|---|
| `github_list_workflows` | ワークフロー定義一覧取得 |
| `github_dispatch_workflow` | `workflow_dispatch` による手動ワークフロー起動 |
| `github_list_workflow_runs` | GitHub Actions のワークフロー実行一覧を取得 |
| `github_rerun_workflow` | ワークフロー実行の再実行（全体 / 失敗ジョブのみ） |
| `github_cancel_workflow_run` | 実行中・待機中ワークフローのキャンセル |
| `github_get_workflow_run_jobs` | ワークフロー実行内のジョブ・ステップ結果を取得 |
| `github_get_job_logs` | ジョブのプレーンテキストログを取得（既定で末尾 200 行を返却） |
| `github_list_artifacts` | リポジトリまたは特定 Run のアーティファクト一覧を取得 |
| `github_get_artifact` | アーティファクト ZIP 内のファイル一覧取得、または指定 UTF-8 ファイルの展開・読み取り |
| `github_delete_artifact` | アーティファクト削除 |
| `github_list_actions_variables` | Actions Variables 一覧取得 |
| `github_upsert_actions_variable` | Actions Variable の作成・更新 |
| `github_delete_actions_variable` | Actions Variable の削除 |
| `github_list_actions_secrets` | Actions Secrets 名・メタデータ一覧取得（値は非公開） |
| `github_list_environments` | デプロイ環境（Environments）一覧取得 |
| `github_list_deployments` | デプロイ履歴一覧取得 |

### 検索・セキュリティ・管理（12 ツール）

| ツール名 | 用途 |
|---|---|
| `github_search_code` | 許可リポジトリ内のコード検索（`repo:owner/name` 自動付与） |
| `github_search_issues` | 許可リポジトリ内の Issue / PR 検索 |
| `github_get_branch_protection` | ブランチ保護ルール取得 |
| `github_list_rulesets` | リポジトリ Rulesets 一覧取得 |
| `github_list_webhooks` | Webhook 一覧取得 |
| `github_create_webhook` | HTTPS Webhook 作成 |
| `github_delete_webhook` | Webhook 削除 |
| `github_list_dependabot_alerts` | Dependabot セキュリティアラート一覧取得 |
| `github_list_code_scanning_alerts` | Code Scanning（CodeQL 等）アラート一覧取得 |
| `github_list_secret_scanning_alerts` | Secret Scanning アラート一覧取得（シークレット値は除外） |
| `github_get_pages` | GitHub Pages 設定・ステータス取得 |
| `github_list_collaborators` | コラボレーター一覧と権限レベル取得 |

## クイックスタート（Cloudflare CLI `cf`）

> 本リポジトリは `wrangler` ではなく **Cloudflare CLI (`cf`)** を使用します（Node.js 22+ 必須、Bun 非対応）。

### 1. ローカル検証

```bash
pnpm install
pnpm check
pnpm typecheck
pnpm test
```

### 2. Cloudflare 認証と KV Namespace の作成

```bash
pnpm exec cf auth login
```

Cloudflare Dashboard（**Storage & Databases → Workers KV**）または `cf` CLI で `OAUTH_KV` 用 Namespace を作成し、Namespace ID を控えます。

### 3. デプロイ（GitHub Actions または手動）

GitHub リポジトリの **Settings → Secrets and variables → Actions** に以下を登録すると、`main` への push（または手動実行）で CI 検証後に自動デプロイされます。

- **必須 Secrets**: `CLOUDFLARE_API_TOKEN`（Workers Scripts: Edit 権限）、`CLOUDFLARE_ACCOUNT_ID`、`OAUTH_KV_ID`
- **任意 Variables / Secrets**: `ALLOWED_REPOS`（例: `f4ah6o/*,my-org/*`）、`ALLOW_PUBLIC_READ`（既定 `true`）、`CUSTOM_DOMAIN`、`PUBLIC_ORIGIN`

ローカルから手動デプロイする場合は次を実行します。

```bash
OAUTH_KV_ID="<your-kv-namespace-id>" pnpm deploy
```

> `cloudflare.config.ts` の `ALLOWED_REPOS` 既定値は `f4ah6o/*` です。自分がオーナーの Organization や別アカウントでも使う場合は、GitHub Actions の Variables（または環境変数）に `ALLOWED_REPOS=f4ah6o/*,your-org/*` のようにカンマ区切りで設定してください。

### 4. Cloudflare Worker シークレットの設定

```bash
# 必須: OAuth 承認画面用のランダム文字列
pnpm exec cf workers secrets update OWNER_CODE --worker gemini-github-mcp

# 方式 A: Fine-grained PAT（最速スタート）
# 権限: Contents / Pull requests / Issues / Actions の Read and write（利用するツールに応じて Administration / Checks / Variables / Secrets / Security alerts / Webhooks / Pages 等を付与）
pnpm exec cf workers secrets update GITHUB_TOKEN --worker gemini-github-mcp
```

**方式 B: GitHub App に切り替える場合（推奨・個人 + 複数 Org 対応）**

GitHub App でダウンロードした秘密鍵は PKCS#1 形式（`BEGIN RSA PRIVATE KEY`）のため、PKCS#8 へ変換してから登録します。個人アカウントと複数の Organization に同じ GitHub App をインストールすると、対象リポジトリ/Org の `owner` に応じて Installation ID を自動解決してトークンを発行します（`GITHUB_APP_INSTALLATION_ID` は省略可能）。

```bash
openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt \
  -in your-app.private-key.pem -out your-app-pkcs8.pem

pnpm exec cf workers secrets update GITHUB_APP_ID --worker gemini-github-mcp
cat your-app-pkcs8.pem | pnpm exec cf workers secrets update GITHUB_APP_PRIVATE_KEY --worker gemini-github-mcp --type secret_text
# 任意: ALLOWED_REPOS 外の公開リポジトリ読み取り時のレート制限緩和・github_search_code 利用（権限ゼロの PAT を推奨）
# pnpm exec cf workers secrets update GITHUB_PUBLIC_READ_TOKEN --worker gemini-github-mcp
```

### 5. 疎通確認と Gemini 登録

```bash
curl https://<your-worker-host>/healthz
# => {"status":"ok","version":"0.2.0","owner_code_configured":true,"github_auth_mode":"pat"}

curl https://<your-worker-host>/.well-known/oauth-protected-resource
```

1. Gemini の **設定 → アプリ連携 → カスタムアプリ → 作成** を開く。
2. MCP サーバー URL に `https://<your-worker-host>/mcp` を入力して接続。
3. 承認画面が開いたら `OWNER_CODE` を入力して承認する。
4. 登録完了後、チャットや Gemini Task から `@アプリ名` で呼び出せます。

## MCP Events (`SEP-3415`) & GitHub Webhook 受信

`POST /webhooks/github` で GitHub Webhook（`X-Hub-Signature-256` HMAC-SHA256 署名検証 + `ALLOWED_REPOS` ガード）を受信し、MCP Events Extension (`io.modelcontextprotocol/events`) の **Webhook / Poll モード** として配信・取得できます。

### 対応 JSON-RPC メソッド（`/mcp`）

| メソッド | 用途 |
|---|---|
| `initialize` | `capabilities.extensions["io.modelcontextprotocol/events"]` に `webhook` / `poll` モードと対応イベント種別を通知 |
| `events/subscribe` | `mode: "webhook"`（HTTPS + SSRF ガード + `X-MCP-Signature-256` 署名付き配信）または `mode: "poll"` で購読登録（`repo` / `branch` / `workflow` / `conclusion` フィルタ対応） |
| `events/poll` | カーソル (`cursor`) 指定で未読イベントを取得（`subscriptionId` 指定またはアドホックフィルタ） |
| `events/list` | 認証済みクライアント自身の有効な購読一覧を取得 |
| `events/unsubscribe` | 購読を解除 |

### セットアップ

```bash
# GitHub Webhook 署名検証用シークレットを Worker に登録
pnpm exec cf workers secrets update GITHUB_WEBHOOK_SECRET --worker gemini-github-mcp
```

GitHub リポジトリ（または `github_create_webhook` ツール）で Webhook URL に `https://<your-worker-host>/webhooks/github`、Content type に `application/json`、Secret に `GITHUB_WEBHOOK_SECRET` と同じ値を設定し、`workflow_run` / `check_run` / `pull_request` / `push` などのイベントを購読します。

## 緊急時のトークン失効

Cloudflare ダッシュボードの Workers KV（`OAUTH_KV`）から `oauth:access:` / `oauth:refresh:` キーを削除するか、GitHub 側で PAT / GitHub App インストールを無効化すれば即座にアクセスを遮断できます。
