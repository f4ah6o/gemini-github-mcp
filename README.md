# gemini-github-mcp

Google Gemini（カスタムアプリ / Gemini Task）から、安全に GitHub リポジトリへコミット・プッシュ・PR作成を行うための **Cloudflare Workers + Hono + MCP (Streamable HTTP)** サーバーです。

## 特徴

- **単一 Worker 構成**: OAuth 2.0（Discovery / DCR / PKCE / 30日トークン / 非ローテーションリフレッシュ）とステートレス MCP (`/mcp`) を 1 つの Cloudflare Worker + KV で完結。
- **サーバー側での破壊防止ガード (`src/guard.ts`)**:
  - `ALLOWED_REPOS` ホワイトリスト（未設定時はフェイルクローズ）
  - `PROTECTED_BRANCHES`（既定 `main,master`）への直プッシュ禁止
  - `ALLOWED_BRANCH_PREFIX`（既定 `gemini/`）以外のブランチ作成・更新を禁止
  - `force: false` 固定（履歴書き換え不可）
  - 1コミットあたりのファイル数・1ファイルサイズ上限・パストラバーサル拒否
- **アトミックコミット**: GitHub Git Data API（blob → tree → commit → ref 更新）で複数ファイルの追加・更新・削除を 1 コミットにまとめてプッシュ。

## 公開ツール一覧

| ツール名 | 用途 |
|---|---|
| `github_list_tree` | リポジトリ内のファイル一覧取得 |
| `github_get_file` | UTF-8 ファイルの内容と SHA 取得 |
| `github_create_branch` | ベースブランチから `gemini/*` ブランチを作成 |
| `github_commit_files` | 複数ファイルの追加・更新・削除を 1 コミットでプッシュ |
| `github_create_pull_request` | 作業ブランチから PR を作成 |
| `github_list_pull_requests` | オープン中 PR の一覧取得（重複防止） |

## セットアップ & デプロイ

### 1. 依存関係のインストールとテスト

```bash
pnpm install
pnpm typecheck
pnpm test
```

### 2. Cloudflare KV Namespace の作成

```bash
pnpm wrangler kv namespace create OAUTH_KV
```

出力された `id` を `wrangler.jsonc` の `kv_namespaces[0].id` に貼り付け、`vars.ALLOWED_REPOS` を対象リポジトリ（例: `f4ah6o/*` や `f4ah6o/my-repo`）に合わせて調整します。

### 3. シークレットの設定

GitHub の Fine-grained Personal Access Token（対象リポジトリ限定、`Contents: Read and write`、`Pull requests: Read and write`）と、承認画面用のランダムな `OWNER_CODE` を設定します。

```bash
pnpm wrangler secret put GITHUB_TOKEN
pnpm wrangler secret put OWNER_CODE
```

独自ドメインで公開する場合は `PUBLIC_ORIGIN` も設定します（`workers.dev` のまま使う場合は不要）。

### 4. デプロイと疎通確認

```bash
pnpm deploy
curl https://<your-worker-host>/healthz
curl https://<your-worker-host>/.well-known/oauth-protected-resource
```

### 5. Gemini へのカスタムアプリ登録

1. Gemini の **設定 → アプリ連携 → カスタムアプリ → 作成** を開く。
2. MCP サーバー URL に `https://<your-worker-host>/mcp` を入力して接続。
3. 承認画面が開いたら `OWNER_CODE` を入力して承認する。
4. 登録完了後、チャットや Gemini Task から `@アプリ名` で呼び出せます。
   - Task から自動実行する場合は、対象ツールを「常に許可」にしてもサーバー側ガードにより `main` 直プッシュや許可外リポジトリへのアクセスはブロックされます。

## 緊急時のトークン失効

Cloudflare ダッシュボードまたは `wrangler kv key list --binding OAUTH_KV` から `oauth:access:` / `oauth:refresh:` キーを削除するか、GitHub 側で PAT を無効化すれば即座にアクセスを遮断できます。
