# gemini-github-mcp

Google Gemini（カスタムアプリ / Gemini Task）から、安全に GitHub リポジトリへコミット・プッシュ・PR作成・Issue/コメント操作を行うための **Cloudflare Workers + Hono + MCP (Streamable HTTP)** サーバーです。

## 特徴

- **単一 Worker 構成**: OAuth 2.0（Discovery / DCR / PKCE / 30日トークン / 非ローテーションリフレッシュ）とステートレス MCP (`/mcp`) を 1 つの Cloudflare Worker + KV で完結。
- **GitHub App / PAT デュアル認証 (`src/github-auth.ts`)**: `GITHUB_APP_ID`・`GITHUB_APP_PRIVATE_KEY`（PKCS#8 PEM）・`GITHUB_APP_INSTALLATION_ID` を設定すると Web Crypto RS256 JWT で Installation Token を自動発行・KV キャッシュ（50分）。未設定時は Fine-grained PAT (`GITHUB_TOKEN`) にフォールバック。
- **サーバー側での破壊防止ガード (`src/guard.ts`)**:
  - `ALLOWED_REPOS` ホワイトリスト（未設定時はフェイルクローズ）
  - `PROTECTED_BRANCHES`（既定 `main,master`）への直プッシュ禁止
  - `ALLOWED_BRANCH_PREFIX`（既定 `gemini/`）以外のブランチ作成・更新を禁止
  - `force: false` 固定（履歴書き換え不可）
  - 1コミットあたりのファイル数・1ファイルサイズ上限・パストラバーサル拒否
- **GitHub Actions CI & 自動デプロイ**: パブリックリポジトリに本番 KV ID をコミットせず、GitHub Secrets 経由で安全にデプロイ。

## 公開ツール一覧（10 ツール）

| ツール名 | 用途 |
|---|---|
| `github_list_tree` | リポジトリ内のファイル一覧取得 |
| `github_get_file` | UTF-8 ファイルの内容と SHA 取得 |
| `github_create_branch` | ベースブランチから `gemini/*` ブランチを作成 |
| `github_commit_files` | 複数ファイルの追加・更新・削除を 1 コミットでプッシュ |
| `github_create_pull_request` | 作業ブランチから PR を作成 |
| `github_list_pull_requests` | オープン中 PR の一覧取得（重複防止） |
| `github_get_pull_request_diff` | PR の変更ファイル一覧と diff パッチ取得 |
| `github_list_issues` | Issue 一覧取得（PR は除外） |
| `github_create_issue` | Issue 作成 |
| `github_add_comment` | Issue / PR へのコメント投稿 |

## セットアップ & デプロイ

### 1. ローカル検証

```bash
pnpm install
pnpm check
pnpm typecheck
pnpm test
```

### 2. Cloudflare KV Namespace の作成

```bash
pnpm exec wrangler kv namespace create OAUTH_KV
```

### 3. Cloudflare Workers シークレットの設定

```bash
# 必須: OAuth 承認画面用のランダム文字列
pnpm exec wrangler secret put OWNER_CODE

# 方式 A: Fine-grained PAT（最速スタート）
# 権限: 対象リポジトリ限定で Contents / Pull requests / Issues の Read and write
pnpm exec wrangler secret put GITHUB_TOKEN
```

**方式 B: GitHub App に切り替える場合（推奨）**

GitHub App でダウンロードした秘密鍵は PKCS#1 形式（`BEGIN RSA PRIVATE KEY`）のため、PKCS#8 へ変換してから登録します。

```bash
openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt \
  -in your-app.private-key.pem -out your-app-pkcs8.pem

pnpm exec wrangler secret put GITHUB_APP_ID
pnpm exec wrangler secret put GITHUB_APP_INSTALLATION_ID
pnpm exec wrangler secret put GITHUB_APP_PRIVATE_KEY < your-app-pkcs8.pem
```

### 4. GitHub Actions での自動デプロイ設定（パブリックリポジトリ推奨）

GitHub リポジトリの **Settings → Secrets and variables → Actions** に以下 3 つを登録すると、`main` への push（または手動実行）で CI 検証後に自動デプロイされます。

- `CLOUDFLARE_API_TOKEN`（Workers Scripts: Edit 権限）
- `CLOUDFLARE_ACCOUNT_ID`
- `OAUTH_KV_ID`（手順 2 で作成した KV Namespace ID）

ローカルから手動デプロイしたい場合は `wrangler.jsonc` を `wrangler.local.jsonc`（`.gitignore` 済み）にコピーして KV ID を記入し、`pnpm exec wrangler deploy --config wrangler.local.jsonc` を実行します。

### 5. 疎通確認と Gemini 登録

```bash
curl https://<your-worker-host>/healthz
curl https://<your-worker-host>/.well-known/oauth-protected-resource
```

1. Gemini の **設定 → アプリ連携 → カスタムアプリ → 作成** を開く。
2. MCP サーバー URL に `https://<your-worker-host>/mcp` を入力して接続。
3. 承認画面が開いたら `OWNER_CODE` を入力して承認する。
4. 登録完了後、チャットや Gemini Task から `@アプリ名` で呼び出せます。

## 緊急時のトークン失効

Cloudflare ダッシュボードまたは `wrangler kv key list --binding OAUTH_KV` から `oauth:access:` / `oauth:refresh:` キーを削除するか、GitHub 側で PAT / GitHub App インストールを無効化すれば即座にアクセスを遮断できます。
