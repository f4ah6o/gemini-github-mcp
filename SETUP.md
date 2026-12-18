# gemini-github-mcp セットアップガイド（人間・AI エージェント向け）

このドキュメントは、`gemini-github-mcp` を Cloudflare Workers にデプロイし、Google Gemini のカスタムアプリ（MCP）から安全に利用するためのセットアップ手順書です。`wrangler` から Cloudflare CLI（`cf`）へ移行済みの構成（`cloudflare.config.ts`）に完全準拠しています。

## 1. 全体像：どこに何を設定するか

セットアップで最も迷いやすいのは、**デプロイ時に渡す設定（GitHub Actions / `cloudflare.config.ts`）** と **Worker 実行時のシークレット（Cloudflare Worker Secrets）** の区別です。

| 区分 | 設定先 | 変数名 | 用途 |
|---|---|---|---|
| デプロイ時（必須） | GitHub Actions Secrets またはローカル環境変数 | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `OAUTH_KV_ID` | `cf deploy` 実行と KV バインディング解決 |
| デプロイ時（任意） | GitHub Actions Variables / Secrets | `CUSTOM_DOMAIN`, `PUBLIC_ORIGIN`, `ALLOWED_REPOS`, `ALLOWED_BRANCH_PREFIX`, `PROTECTED_BRANCHES` | 独自ドメインやガード設定の上書き |
| 実行時シークレット（必須） | Cloudflare Worker Secrets | `OWNER_CODE` | Gemini OAuth 承認画面のパスコード |
| 実行時シークレット（必須・A/B 選択） | Cloudflare Worker Secrets | 方式 A: `GITHUB_TOKEN` / 方式 B: `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID`, `GITHUB_APP_PRIVATE_KEY` | GitHub API 認証（未設定だと OAuth 接続後に全ツールがエラー） |

> **よくあるつまずき**: `OWNER_CODE` と `OAUTH_KV_ID` を設定すると Gemini との OAuth 連携自体は完了しますが、`GITHUB_TOKEN`（または `GITHUB_APP_*` 3点）を Cloudflare Worker Secrets に登録し忘れると、ツール呼び出し時に `GitHub credentials are not configured` エラーになります。

## 2. 前提条件

- **Node.js**: v22 以上（LTS / Active）。`cf` CLI は Bun 非対応のため Node.js を使用してください。
- **pnpm**: v9 以上
- **CLI**: `wrangler` および `wrangler.jsonc` は本リポジトリでは使用しません。プロジェクト内の `pnpm exec cf ...` を使用します。

## 3. ステップ別セットアップ手順

### Step 1: 依存関係インストールとローカル検証

```bash
pnpm install
pnpm check
pnpm typecheck
pnpm test
```

### Step 2: Cloudflare 認証と KV Namespace の作成

ローカルから `cf` CLI にログインします。

```bash
pnpm exec cf auth login
```

次に、OAuth トークンと GitHub App Installation Token のキャッシュを保存する KV Namespace（`OAUTH_KV`）を作成し、払い出された **Namespace ID** を控えます。

- **ダッシュボードで作成する場合**: Cloudflare Dashboard → **Storage & Databases → Workers KV** → **Create** で作成し、ID をコピーします。
- **CLI でコマンドを確認して作成する場合**: `pnpm exec cf cli search "create a kv namespace"` で該当コマンドを確認して実行します。

### Step 3: GitHub 認証情報の準備（方式 A または B）

#### 方式 A: Fine-grained Personal Access Token（最速スタート）

GitHub の **Settings → Developer settings → Personal access tokens → Fine-grained tokens** から新規作成します。

- **Repository access**: 対象リポジトリのみ選択（新規リポジトリ作成 `github_create_repository` を使う場合は **All repositories** を選択）
- **Repository permissions**:
  - `Contents`: Read and write
  - `Pull requests`: Read and write
  - `Issues`: Read and write
  - `Actions`: Read-only（Actions ログ・アーティファクト取得を使う場合）
  - `Administration`: Read and write（`github_create_repository` を使う場合のみ必要）
  - `Metadata`: Read-only（自動付与）

#### 方式 B: GitHub App（推奨・短命トークン自動発行）

1. GitHub の **Settings → Developer settings → GitHub Apps → New GitHub App** で作成します。
   - **Webhook**: 無効（チェックを外す）
   - **Repository permissions**: `Contents`（Read and write）、`Pull requests`（Read and write）、`Issues`（Read and write）、`Actions`（Read-only）、`Metadata`（Read-only）
   - **Organization permissions**（Org 配下での新規リポジトリ作成を使う場合のみ）: `Administration`（Read and write）※GitHub API の仕様上、個人アカウント配下への新規リポジトリ作成（`POST /user/repos`）は GitHub App Installation Token 非対応のため、個人リポジトリ作成には PAT を使用してください。
2. App 作成後、**App ID**（`GITHUB_APP_ID`）を控え、**Private keys → Generate a private key** で `.pem` ファイルをダウンロードします。
3. 対象アカウント／リポジトリに App をインストールし、インストール後の設定画面 URL（`https://github.com/settings/installations/<数字>`）の末尾の数字を **Installation ID**（`GITHUB_APP_INSTALLATION_ID`）として控えます。
4. ダウンロードした秘密鍵は PKCS#1 形式（`BEGIN RSA PRIVATE KEY`）のため、Web Crypto API が読み込める **PKCS#8 形式（`BEGIN PRIVATE KEY`）** に変換します。

```bash
openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt \
  -in your-app.private-key.pem -out your-app-pkcs8.pem
```

### Step 4: Worker のデプロイ

#### パターン 1: GitHub Actions で自動デプロイ（推奨）

GitHub リポジトリの **Settings → Secrets and variables → Actions** に以下を登録し、`main` へ push または Actions タブから **Deploy Cloudflare Worker** を手動実行します。

- **Secrets（必須）**:
  - `CLOUDFLARE_API_TOKEN`（Workers Scripts: Edit 権限を持つトークン）
  - `CLOUDFLARE_ACCOUNT_ID`
  - `OAUTH_KV_ID`（Step 2 で取得した KV Namespace ID）
- **Variables または Secrets（任意）**:
  - `CUSTOM_DOMAIN`（独自ドメインを割り当てる場合）
  - `PUBLIC_ORIGIN`（独自ドメインの `https://...` を明示する場合）

> **注意**: `cloudflare.config.ts` の `ALLOWED_REPOS` の既定値は現在 `f4ah6o/*` です。別アカウント／別リポジトリで運用する場合は、`cloudflare.config.ts` を編集するか、デプロイ時の環境変数 `ALLOWED_REPOS`（カンマ区切り、例: `your-org/repo-a,your-org/repo-b`）を設定してください。

#### パターン 2: ローカルから手動デプロイ

```bash
OAUTH_KV_ID="<your-kv-namespace-id>" pnpm deploy
```

### Step 5: Cloudflare Worker Runtime Secrets の登録

Worker 名（既定 `gemini-github-mcp`）に対してシークレットを登録します。`cf` CLI では `cf workers secrets update` を使用します。

```bash
# 必須: OAuth 承認画面で入力する高エントロピーなランダム文字列
pnpm exec cf workers secrets update OWNER_CODE --worker gemini-github-mcp
```

続いて、Step 3 で用意した GitHub 認証情報を登録します。

**方式 A（Fine-grained PAT）の場合:**

```bash
pnpm exec cf workers secrets update GITHUB_TOKEN --worker gemini-github-mcp
```

**方式 B（GitHub App）の場合（3 つすべて設定すると PAT より優先されます）:**

```bash
pnpm exec cf workers secrets update GITHUB_APP_ID --worker gemini-github-mcp
pnpm exec cf workers secrets update GITHUB_APP_INSTALLATION_ID --worker gemini-github-mcp
cat your-app-pkcs8.pem | pnpm exec cf workers secrets update GITHUB_APP_PRIVATE_KEY --worker gemini-github-mcp --type secret_text
```

登録済みシークレットの一覧は次で確認できます（値は表示されません）。

```bash
pnpm exec cf workers secrets list --worker gemini-github-mcp
```

### Step 6: 疎通確認と Gemini カスタムアプリ登録

```bash
curl https://<your-worker-host>/healthz
# => {"status":"ok","version":"0.2.0","owner_code_configured":true,"github_auth_mode":"pat"}

curl https://<your-worker-host>/.well-known/oauth-protected-resource
# => {"resource":"https://<your-worker-host>/mcp", ...}
```

`/healthz` の `owner_code_configured` が `true`、`github_auth_mode` が `"pat"` または `"github_app"` になっていることを確認してから Gemini に登録します。

1. Gemini の **設定 → アプリ連携 → カスタムアプリ → 作成** を開きます。
2. MCP サーバー URL に `https://<your-worker-host>/mcp` を入力して接続します。
3. 承認画面が開いたら、Step 5 で登録した `OWNER_CODE` を入力して承認します。
4. チャットから `@Gemini Github` などで「`<owner>/<repo>` のファイル一覧を見せて」と実行し、エラーなく一覧が返れば完了です。

## 4. AI エージェント向け運用ルール（ガード仕様）

本サーバーには破壊的変更を防ぐためのサーバー側ガード（`src/guard.ts`）が組み込まれています。AI エージェントは以下の仕様に従って操作してください。

1. **`main` / `master` への直接 push は不可**: `PROTECTED_BRANCHES`（既定 `main,master`）への直接書き込みはサーバー側で拒否されます。必ず次の順序で操作してください。
   - `github_list_pull_requests` で既存の類似 PR を確認
   - `github_create_branch` で `gemini/<topic>` ブランチを作成
   - `github_commit_files` で変更を 1 コミットにまとめて push（`force: false` 固定）
   - `github_create_pull_request` で `main` 向け PR を作成
   - 必要に応じて `github_merge_pull_request` でマージ（`merge` / `squash` / `rebase`、任意の `delete_branch: true`）、または `github_close_pull_request` でクローズ（任意の `comment` / `delete_branch: true`）
   - 不要になった作業ブランチを単独で削除する場合は `github_delete_branch` を使用（`PROTECTED_BRANCHES` および `ALLOWED_BRANCH_PREFIX` 外のブランチ削除は拒否）
2. **新規リポジトリ作成時のガード**: `github_create_repository` は既定で `private: true`・`auto_init: true`（初期 README コミット付き）で作成され、作成先 `<owner>/<name>` が `ALLOWED_REPOS` に一致しない場合は拒否されます。
3. **PR マージ・クローズ時のガード**: ドラフト PR、クローズ済み PR、および外部フォークからの PR はマージできません。`github_close_pull_request` はオープン中の PR のみ対象です。いずれも `delete_branch: true` を指定した場合、`ALLOWED_BRANCH_PREFIX`（既定 `gemini/`）に一致しないブランチや外部フォークのブランチ削除は拒否されます。
4. **許可リポジトリのみアクセス可能**: `ALLOWED_REPOS` に含まれないリポジトリは読み取りを含めすべて拒否されます（未設定時はフェイルクローズ）。
5. **1 コミットあたりの制限**: 既定で最大 20 ファイル、1 ファイルあたり最大 512 KB（524,288 bytes）、UTF-8 テキストのみ対応です。パストラバーサル（`..`）や `.git` 配下は拒否されます。
6. **Actions ログ・アーティファクト取得時の制限**: 署名付きダウンロード URL へリダイレクトする際は GitHub の `Authorization` ヘッダーを転送しません。ジョブログは既定で末尾 200 行（最大 128 KB）に丸められ、アーティファクト ZIP は 10 MB 以下・展開ファイルは `MAX_FILE_BYTES`（既定 512 KB）以下かつ期限内のもののみ取得できます。

## 5. トラブルシューティング

| エラーメッセージ / 症状 | 原因 | 対処法 |
|---|---|---|
| `GitHub credentials are not configured. Set either GITHUB_TOKEN or (...)` | Worker に GitHub 認証シークレットが未設定 | Step 5 を実行して `GITHUB_TOKEN` または `GITHUB_APP_*` 3 点を登録し、`/healthz` で確認する |
| `Incomplete GitHub App configuration. Missing: ...` | GitHub App 用 3 変数のうち一部が欠けている | エラーメッセージに示された不足変数を `cf workers secrets update` で登録する |
| `GITHUB_APP_PRIVATE_KEY must be in PKCS#8 PEM format` | GitHub からダウンロードした PKCS#1 鍵をそのまま登録した | Step 3 の `openssl pkcs8` コマンドで変換してから再登録する |
| `OWNER_CODE secret is not configured on this Worker.` | `OWNER_CODE` シークレットが未登録 | `pnpm exec cf workers secrets update OWNER_CODE --worker gemini-github-mcp` を実行する |
| `Repository "..." is not permitted by ALLOWED_REPOS` | 対象リポジトリが許可リスト外 | `cloudflare.config.ts` またはデプロイ環境変数の `ALLOWED_REPOS` に対象リポジトリを追加して再デプロイする |
| `Direct writes to protected branch "main" are forbidden.` | `main` 等の保護ブランチへ直接コミットしようとした | `gemini/*` ブランチを作成してコミットし、PR を経由する |
| `wrangler: command not found` | 旧 README の `wrangler` コマンドを実行している | `pnpm exec cf ...` に置き換える |

## 6. 緊急時のトークン失効

1. **Gemini 側アクセスを即時遮断**: Cloudflare Dashboard の Workers KV（`OAUTH_KV`）から `oauth:access:` および `oauth:refresh:` プレフィックスのキーを削除します。
2. **GitHub 側権限を即時遮断**: GitHub 設定画面で Fine-grained PAT を削除、または GitHub App のインストールを Suspend / Uninstall します。
