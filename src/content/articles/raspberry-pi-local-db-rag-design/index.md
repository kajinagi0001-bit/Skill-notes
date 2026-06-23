---
title: "Raspberry Pi家庭向けペットチャットボットのローカルDB・RAG設計"
description: "家庭向け対話システムをRaspberry Piで動かすために、SQLiteを正本としたデータモデル、ハイブリッド検索、同期、暗号化、評価方法を具体化します。"
publishedAt: 2026-06-24
updatedAt: 2026-06-24
category: "AI"
tags:
  - "Raspberry Pi"
  - "RAG"
  - "SQLite"
  - "Local AI"
draft: false
---

家庭内の予定、買い物、メモ、ニュースを扱う対話システムでは、すべてをベクトル検索へ入れるのではなく、**構造化データはSQL、説明文や記憶は全文検索とベクトル検索**に分けることが重要です。本記事では、Raspberry Pi 5を中心に、保存基盤、RAG、同期、プライバシー、実装順序までを一つの設計案として整理します。

## 前提条件

| 項目         | 値                                                                                 |
| ------------ | ---------------------------------------------------------------------------------- |
| 対象環境     | Raspberry Pi 4/5、64-bit Raspberry Pi OSを想定                                     |
| 推奨構成     | Raspberry Pi 5 8GB以上、SSD                                                        |
| 最小構成     | Raspberry Pi 4/5 4GB、SQLite中心                                                   |
| 設計の検証日 | 2026-06-24                                                                         |
| 検証範囲     | 公式仕様・公式ドキュメントとの照合。性能値は設計目標であり実機ベンチマークではない |

## エグゼクティブサマリ

本案件では、**家庭内の構造化データを扱う運用DB**と、**説明用の非構造データを扱うRAG索引**を分離して設計するのが最も実務的です。結論として、**標準構成は「SQLite + SQLCipher + FTS5 + sqlite-vec」**、拡張構成は **「PostgreSQL + pgvector」**、検索件数やフィルタ条件が今後大きく増える場合のみ **Qdrant を補助的に追加**する構成を推奨します。SQLite は serverless で ACID を満たし、JSON、FTS5、WAL を持つため、Raspberry Pi 上の常駐アプリに向いています。FTS5 は `bm25()` を内蔵し、外部コンテンツ表や contentless-delete テーブルも使えます。PostgreSQL は JSON/JSONPath、RLS、全文検索 ranking を持ち、pgvector は HNSW と IVFFlat を提供します。Qdrant は local mode、payload index、quantization を持ちます。

家庭向けユースケースでは、「今日の予定」「買い物リストに牛乳を追加」「昨日話した旅行案を覚えている?」のように、**まずは正確なSQL参照で答えるべき質問**が大半です。RAG はその補助として使い、家族メモ、ニュース要約、会話履歴、説明文書の検索に限定すると、回答が具体的になりやすく、幻覚も抑えやすくなります。RAG の基本形は、**構造化DB参照 → FTS/BM25 → ベクトル検索 → ルールベース融合 → 生成**です。RAG の考え方自体は、パラメトリック記憶に外部記憶を加える手法として定着しており、家庭内QAでも有効です。

埋め込みモデルは、**日本語中心なら Ruri v3 30m/70m 系、混在言語なら multilingual-e5-small** を第一候補にします。Ruri v3 系には 256/384/512/768 次元の系列があり、multilingual-e5-small は 384 次元です。Pi 上のCPU運用では、まず **256〜384 次元**から始めるのが安全です。Raspberry Pi 5 は 2.4GHz の quad-core Cortex-A76 と 1/2/4/8/16GB メモリ構成を持つため、**推奨は Pi 5 の 8GB 以上 + SSD**、最低構成は **Pi 4/5 の 4GB + SQLite 標準構成**です。

プライバシー重視のため、既定値は **ローカル保存・ローカル検索・最小送信**にします。DB 暗号化は SQLCipher か SQLite SEE を用い、外部ニュース取得はユーザー発話を外へ送らずに **定期 pull**で取得します。スマホ連携は、もっとも閉じた構成では **Nextcloud の CalDAV/CardDAV + DAVx⁵**、共有買い物リストは **Home Assistant の Local to-do / Shopping list / Local calendar** を使う方法が実装しやすいです。Google Calendar 取り込みも可能ですが、その場合は OAuth を伴うため、オプトイン扱いにするのが妥当です。

## 前提と設計方針

### 未指定項目と本報告の設計前提

以下はユーザー要件に未指定だったため、本報告で明示的に置いた前提です。

| 項目                | 未指定内容                   | 本報告の前提                                         |
| ------------------- | ---------------------------- | ---------------------------------------------------- |
| Raspberry Pi モデル | 4/5/Zero/CM 系が不明         | **推奨: Pi 5 8GB + SSD**、最低構成: Pi 4/5 4GB       |
| 生成LLM             | ローカル推論かAPI利用か不明  | **両対応**だが、既定はプライバシー優先でローカル優先 |
| 家族人数            | 1〜多人数が不明              | 2〜6人程度の家庭を想定                               |
| スマホOS            | iOS/Android不明              | Android/ iOS 混在でも成立する設計                    |
| オフライン要件      | 完全オフラインか不明         | **家庭データは常時ローカル**、ニュースのみ外部接続可 |
| 家庭内共有ポリシー  | 全員同じ情報を見てよいか不明 | `shared / private / restricted` の3段階で制御        |
| ニュース対象        | 国内/海外/特定ジャンル不明   | 国内主要一般ニュースを既定、家族設定で分岐           |

Raspberry Pi 5 は 2.4GHz Cortex-A76、1〜16GB メモリ構成を提供し、NVMe SSD boot も公式に案内されています。これにより、**microSD だけでも動くが、継続運用は SSD の方が安全**という設計判断が取りやすくなります。

### 推奨アーキテクチャ

本件では、**一つの巨大RAGに全データを突っ込まない**ことが重要です。家庭用チャットボットでは、予定・買い物・連絡先・設定値のようなデータは、意味検索より **主キー、日時、状態、所有者**で引いた方が正確です。そのため、以下の二層構造を採ります。

```mermaid
flowchart LR
    A[音声認識済みテキスト] --> B[意図判定]
    B -->|予定/買い物/連絡先/設定| C[運用DB参照]
    B -->|記憶/ニュース/説明| D[FTS検索]
    B -->|曖昧・要約・関連情報| E[ベクトル検索]
    C --> F[コンテキスト融合]
    D --> F
    E --> F
    F --> G[応答生成]
    G --> H[音声応答]
    G --> I[対話ログ/要約保存]
```

SQLite は serverless で、同一プロセス内から直接 DB ファイルを扱えます。WAL は reader/writer の並行性を改善します。家庭用常駐アプリでは、この特性は管理負荷の低さに直結します。

### 採用判断

標準構成では、**SQLite を唯一の正本**にし、そこへ `FTS5` と `sqlite-vec` を追加します。理由は、家庭用途のデータ量が通常は大きくなく、会話品質を上げる要点は「巨大なANN基盤」よりも、**データの正規化、鮮度管理、共有範囲、更新フロー**にあるからです。`sqlite-vec` は Raspberry Pi を含む環境で動作する純C実装ですが、pre-v1 である点は運用リスクとして明示すべきです。将来、家族ごとの細粒度アクセス制御や同時書込み、外部ダッシュボード連携が増えるなら PostgreSQL + pgvector に移行しやすいスキーマにしておくのが安全です。

## ユースケースとデータモデル

### ユースケース一覧と優先度

| ユースケース         | 具体例                         | 優先度 | 参照先                            | RAG必要性 |
| -------------------- | ------------------------------ | -----: | --------------------------------- | --------- |
| 家族スケジュール確認 | 「今日の夕方、誰が外出?」      |     高 | calendar_event                    | 低        |
| 予定の追加・変更     | 「土曜14時に歯医者を追加」     |     高 | calendar_event                    | 低        |
| 買い物リスト管理     | 「牛乳と洗剤を追加」           |     高 | shopping_item / todo_item         | 低        |
| 家族向けリマインド   | 「明朝、ゴミ出しを教えて」     |     高 | reminder / calendar_event         | 低        |
| 家庭内メモ参照       | 「先週の旅行候補って何だっけ」 |     高 | memory_note / chunk               | 中        |
| 最近のニュース要約   | 「今日の大きなニュースを3件」  |     中 | news_article / chunk              | 高        |
| 個人設定に基づく応答 | 「私は辛い物が苦手だったよね」 |     中 | preference / memory_note          | 中        |
| 連絡先・固定情報参照 | 「小児科の電話番号は?」        |     中 | contact / place                   | 低        |
| 会話の継続文脈       | 「それ、来週にずらして」       |     高 | conversation_turn / session_state | 中        |
| 雑談・ペット人格     | 「今日は元気?」                |     低 | persona_profile                   | 低        |

家庭用途でまず効くのは、**予定・買い物・記憶・ニュース**の4本柱です。ニュース以外は基本的に構造化参照で高精度化できます。ニュースと家庭内自由メモだけを RAG の主戦場にすると、実装量に対する改善効果が高くなります。Home Assistant には Local calendar、Local to-do、Shopping list があり、買い物・予定・音声追加の導線を作りやすいです。

### 推奨データスキーマ

以下は **最小実用構成**です。リレーショナル表と RAG 用表を分けています。

| 区分      | テーブル/コレクション                 | 主キー       | 主要列                                                                                                                       | 用途                                |
| --------- | ------------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| 基本      | `household_member`                    | `member_id`  | `display_name`, `role`, `voice_profile_id`, `privacy_scope_default`                                                          | 家族メンバー定義                    |
| 基本      | `device_user_binding`                 | `binding_id` | `device_id`, `member_id`, `confidence`, `updated_at`                                                                         | 音声話者と家族IDの対応              |
| 予定      | `calendar_source`                     | `source_id`  | `type`, `owner_scope`, `sync_mode`, `remote_ref`, `last_sync_at`                                                             | ローカル/Nextcloud/Google等の元情報 |
| 予定      | `calendar_event`                      | `event_id`   | `source_id`, `owner_member_id`, `title`, `start_at`, `end_at`, `location`, `description`, `visibility`, `etag`, `updated_at` | 家族予定                            |
| タスク    | `todo_list`                           | `list_id`    | `name`, `scope`, `owner_member_id`                                                                                           | 共有/個人タスク一覧                 |
| タスク    | `todo_item`                           | `item_id`    | `list_id`, `title`, `status`, `priority`, `due_at`, `assigned_member_id`, `updated_at`                                       | 一般タスク                          |
| 買い物    | `shopping_item`                       | `item_id`    | `name`, `quantity`, `unit`, `category`, `status`, `added_by`, `note`, `updated_at`                                           | 買い物専用                          |
| 連絡先    | `contact`                             | `contact_id` | `name`, `phonetic`, `phones_json`, `emails_json`, `tags_json`, `shared_level`                                                | 連絡先・病院等                      |
| 記憶      | `memory_note`                         | `memory_id`  | `scope`, `owner_member_id`, `title`, `body`, `tags_json`, `salience`, `valid_from`, `valid_to`, `source_type`                | 家庭内メモ・好み・覚え書き          |
| 設定      | `preference`                          | `pref_id`    | `owner_member_id`, `key`, `value_json`, `confidence`, `source_memory_id`                                                     | 苦手/好み/生活ルール                |
| ニュース  | `news_source`                         | `source_id`  | `name`, `feed_type`, `feed_ref`, `topic_tags_json`, `poll_interval_min`                                                      | 取得元                              |
| ニュース  | `news_article`                        | `article_id` | `source_id`, `title`, `summary`, `published_at`, `canonical_url_hash`, `topic_tags_json`, `fetched_at`, `expires_at`         | ニュース保存                        |
| RAG元文書 | `source_document`                     | `doc_id`     | `doc_type`, `source_table`, `source_row_id`, `owner_scope`, `title`, `body_text`, `metadata_json`, `version`, `updated_at`   | RAG化前の正規化文書                 |
| RAG分割   | `document_chunk`                      | `chunk_id`   | `doc_id`, `chunk_index`, `text`, `char_len`, `section_title`, `freshness_at`, `scope`, `metadata_json`                       | チャンク単位文書                    |
| 検索      | `chunks_fts`                          | `rowid`      | `text`, `title`, `tags`                                                                                                      | FTS5全文検索                        |
| ベクトル  | `chunk_embedding` または `vec_chunks` | `chunk_id`   | `embedding`, `model_name`, `dim`, `embedded_at`                                                                              | ベクトル検索                        |
| 会話      | `conversation_session`                | `session_id` | `active_member_id`, `started_at`, `last_turn_at`, `state_json`                                                               | セッション管理                      |
| 会話      | `conversation_turn`                   | `turn_id`    | `session_id`, `speaker`, `utterance`, `intent`, `action_json`, `answer_summary`, `created_at`                                | 会話履歴                            |
| 監査      | `audit_log`                           | `log_id`     | `actor`, `action`, `target_type`, `target_id`, `result`, `redacted_json`, `created_at`                                       | 変更監査                            |

次のように、運用DBと RAG 文書を分けておくと、**元データは厳密に更新し、RAG は再構築可能な派生物**として扱えます。

```mermaid
erDiagram
    household_member ||--o{ calendar_event : owns
    household_member ||--o{ memory_note : owns
    household_member ||--o{ preference : has
    calendar_source ||--o{ calendar_event : provides
    todo_list ||--o{ todo_item : contains
    source_document ||--o{ document_chunk : splits
    document_chunk ||--|| chunk_embedding : embeds
    conversation_session ||--o{ conversation_turn : contains
    memory_note ||--o{ source_document : normalizes_to
    news_article ||--o{ source_document : normalizes_to
    calendar_event ||--o{ source_document : normalizes_to
```

### スキーマ設計上の要点

`calendar_event` や `shopping_item` のような**操作対象データ**は、そのままSQLで引ける形にしておきます。一方で `source_document` は、説明文として再構成したテキストを保持します。例えば買い物項目なら、RAG 用には「牛乳 2本、未購入、追加者は母、更新は今日 18:20」といった自然文を生成して格納します。これにより、厳密検索と意味検索を両立できます。SQLite は JSON 関数と table-valued JSON 関数を標準で持ち、JSONB も使えるため、補助メタデータの保持に向いています。

## データ収集と同期更新設計

### 収集チャネル

データの入り口は、**家庭内手動入力、スマホ連携、外部同期、ニュース取得**の4系統に分けます。

| 収集元              | 推奨方式                                     | 更新契機 | 保存先                | 備考               |
| ------------------- | -------------------------------------------- | -------- | --------------------- | ------------------ |
| 家庭内手動入力      | 音声コマンド / 簡易Web UI                    | 即時     | 運用DB + 監査ログ     | まずここを最優先   |
| Android 連携        | Nextcloud + DAVx⁵                            | 差分同期 | calendar/contact/todo | privacy-first      |
| iOS 連携            | CalDAV/CardDAV クライアント または Nextcloud | 差分同期 | calendar/contact      | 要クライアント選定 |
| 家庭共有リスト      | Home Assistant Local to-do / Shopping list   | 即時     | todo/shopping         | 実装が簡単         |
| 既存Google Calendar | Home Assistant Google Calendar               | 差分同期 | calendar_event        | OAuthが必要        |
| ニュース            | RSS / 利用許諾上問題ない公式API              | 定期poll | news_article          | 発話を外に送らない |

Nextcloud の CalDAV バックエンドは変更追跡に sync token を使い、差分同期を前提としています。DAVx⁵ は Android で CalDAV/CardDAV/タスクの双方向同期を提供し、プライバシー志向を掲げています。Home Assistant には Local to-do、Local calendar、Shopping list があり、Shopping list は音声からの追加とアクション呼び出しに対応しています。Google Calendar を使う場合は Home Assistant 側で OAuth 資格情報が必要です。

### 同期・更新フロー

```mermaid
flowchart TD
    A[入力イベント] --> B{入力種別}
    B -->|音声/手動| C[正規化して運用DBへ書込]
    B -->|CalDAV/CardDAV/外部| D[差分同期]
    B -->|ニュースpoll| E[取得・正規化・重複排除]
    C --> F[変更キュー enqueue]
    D --> F
    E --> F
    F --> G[SourceDocument再生成]
    G --> H[チャンク分割]
    H --> I[FTS更新]
    H --> J[埋め込み更新]
    I --> K[検索可能]
    J --> K
```

実装上は、**書込みトランザクションと埋め込み更新を分離**します。予定や買い物リストへの追加はまず DB に即時確定し、その後に `change_queue` を介して `source_document`、`document_chunk`、`chunks_fts`、`chunk_embedding` を非同期更新します。これにより、ユーザーに対しては即答でき、埋め込み生成の遅さが UI に伝播しません。SQLite は ACID を満たし、WAL は読取と書込の並行性を高めます。

### ニュース取得の設計

ニュースは、家庭データとは異なり鮮度が重要です。したがって **TTL付き保存**にします。設計は次の通りです。

| ステップ | 処理                                                              |
| -------- | ----------------------------------------------------------------- |
| 取得     | 15〜30分ごとに feed/API を pull                                   |
| 正規化   | `title`, `summary`, `published_at`, `source`, `topic_tags` を統一 |
| 重複排除 | URL hash + タイトル類似度                                         |
| 保存     | `news_article` に短期保存                                         |
| RAG化    | 要約文＋出典名を `source_document` 化                             |
| 廃棄     | `expires_at` 超過で削除または要約のみ残す                         |

実務上は、**全文保存ではなく、見出し・短い要約・出典・公開時刻**までを標準とし、本文キャッシュは媒体の利用条件を確認したものだけに限定するのが安全です。最近のニュースに関する質問では、RAG のスコアに**鮮度補正**を必ず入れます。これは家庭用途で「昨日の話」と「今朝の話」を混同しないためです。

## 保存基盤とベクトル化方針

### ローカルDB候補の比較

| 候補                                       | 向くケース                                           | 利点                                                                                    | 欠点                                                                                  | 推奨度       |
| ------------------------------------------ | ---------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------ |
| **SQLite + SQLCipher + FTS5 + sqlite-vec** | 単体Pi、家庭向け、小〜中規模                         | 導入が最も軽い。1ファイル中心で保守しやすい。FTS5/BM25 と JSON が使える。暗号化しやすい | 細粒度なDB内権限制御は弱い。高並行書込みや大規模ANNには不向き。`sqlite-vec` は pre-v1 | **第一推奨** |
| **PostgreSQL + pgvector**                  | 家族人数が多い、将来外部アプリ連携、複数プロセス運用 | JSON/JSONPath、RLS、全文検索、pgvector の HNSW/IVFFlat が使える                         | 運用が重い。Piで常駐させるとメモリ負荷が上がる                                        | 条件付き推奨 |
| **Qdrant + SQLite**                        | ベクトル数が多い、複雑フィルタ、検索最適化重視       | payload index、quantization、local mode、ベクトル最適化が強い                           | 構造化データの正本には向かない。別DBが必要                                            | 補助用途     |

比較の根拠は次の通りです。SQLite は self-contained / serverless / ACID で、JSON 関数と FTS5 を標準で備え、WAL で並行性を改善できます。FTS5 には `bm25()` があり、外部コンテンツ表や contentless-delete テーブルも利用できます。PostgreSQL は JSON/JSONPath、RLS、`to_tsvector`/`ts_rank`/`ts_rank_cd` を持ち、pgvector は HNSW・IVFFlat・halfvec・iterative scan を提供します。Qdrant は local mode、payload index、quantization を持ち、フィルタ付きベクトル検索の最適化に向いています。

### 推奨保存構成

**標準構成**は次です。

- `main.db` : 運用DB本体
- `main.db-wal` : WAL
- `chunks_fts` : FTS5 仮想表
- `vec_chunks` : `sqlite-vec` 仮想表
- `backup/*.age` : 暗号化バックアップ

暗号化は SQLCipher を第一候補にします。SQLCipher は SQLite の fork で、データベースファイルの AES-256 暗号化などの機能を持ちます。バックアップは `age` で暗号化し、鍵は Pi 本体に平文保管しない設計にします。

### ベクトル化戦略

| 項目       | 推奨値                                           | 理由                             |
| ---------- | ------------------------------------------------ | -------------------------------- |
| 既定モデル | `multilingual-e5-small` または `Ruri v3 30m/70m` | 256〜384次元で軽量に始めやすい   |
| 次元       | 256 or 384                                       | Piのメモリと検索速度のバランス   |
| 距離       | cosine                                           | 家庭向けテキスト検索で扱いやすい |
| チャンク長 | 220〜450文字                                     | 家庭用メモ/ニュースに適合        |
| 更新頻度   | 構造化変更は即時キュー、ニュースはバッチ         | 体感速度を確保                   |
| 再埋め込み | モデル更新時のみバッチ再生成                     | CPU負荷を抑える                  |

`multilingual-e5-small` は 12 層・384 次元です。Ruri v3 系は 30m=256 次元、70m=384 次元、130m=512 次元、310m=768 次元です。Pi の CPU 実行では、まず 256〜384 次元帯で始めるのが現実的です。日本語だけなら Ruri、小規模多言語混在なら multilingual-e5-small が選びやすい構図です。

API 埋め込みを使う案もありますが、その場合は家庭内テキストが外部送信されます。したがって本件では、**埋め込みは原則ローカル**、どうしても速度や品質が足りない場合のみオプトインで API 化、という順序が適切です。

## RAG検索と応答生成

### インデックス構成

RAG 用には、少なくとも次の三種類の索引を持たせます。

| 索引         | 中身                             | 主用途                           |
| ------------ | -------------------------------- | -------------------------------- |
| 構造化索引   | PK、日時、owner、status、scope   | 予定・買い物・設定値の厳密参照   |
| FTS索引      | `chunks_fts`                     | 固有名詞、日付語、商品名、病院名 |
| ベクトル索引 | `chunk_embedding` / `vec_chunks` | 曖昧表現、言い換え、昔の会話記憶 |

家庭向け対話では、「卵」「洗剤」「明日」「小児科」「土曜14時」のような**文字列一致が重要な質問**が非常に多いため、BM25 を持つ FTS を必ず通す設計が必要です。SQLite FTS5 は `bm25()` を内蔵し、列ごとの重み付けもできます。PostgreSQL 側でも `to_tsvector` と `ts_rank` / `ts_rank_cd` による ranking が可能です。

### 検索アルゴリズムとスコアリング

推奨する検索順は以下です。

1. **意図判定**
   `read_fact / modify_fact / summarize / news / memory / chit-chat` に分類
2. **メタデータフィルタ**
   `scope`, `owner_member_id`, `freshness`, `doc_type`, `topic` を先に適用
3. **候補生成**
   - 構造化SQL: top 1〜20
   - FTS/BM25: top 20
   - ベクトル: top 20
4. **融合**
   規則優先で再スコア
5. **コンテキスト圧縮**
   重複除去、近すぎるチャンクの統合
6. **生成**
   事実優先テンプレートで回答

実装しやすいスコア式は次です。

```text
final_score =
  0.45 * dense_sim_norm +
  0.30 * bm25_norm +
  0.15 * freshness_norm +
  0.10 * exact_match_boost
```

補正規則は以下で十分です。

- `calendar_event`, `shopping_item`, `preference` は **構造化ヒットを最優先**
- 固有名詞の完全一致があれば `+0.10〜0.20`
- 72時間以内のニュースは `freshness_norm` を高くする
- `private` は本人一致しない限り除外
- 同一 `doc_id` からは最大 2 チャンクまで

pgvector の HNSW は IVFFlat より speed-recall tradeoff が良い一方、build time と memory cost は高めです。SQLite 標準構成では ANN を無理に追わず、**チャンク総数を抑えて exact + FTS + 小規模ベクトル**に寄せた方が Pi 向きです。大規模化時のみ、pgvector や Qdrant の payload index / quantization を使います。

### コンテキストウィンドウ管理とフェイルセーフ

コンテキストは、**件数ではなく役割で上限管理**します。

| コンテキスト枠     |                 上限 |
| ------------------ | -------------------: |
| 構造化事実         |                  3件 |
| 家庭内記憶チャンク |                  2件 |
| ニュース           |                  2件 |
| 会話履歴要約       |                  1件 |
| 全体文字数         | 1,200〜1,800文字目安 |

フェイルセーフは必須です。ルールは次で足ります。

- 候補が 0 件なら「見つからない」と返す
- 低信頼なら確認質問に落とす
- 日付が曖昧なら絶対日付に変換して確認
- データ更新中なら「登録は完了、検索反映中」と分けて伝える
- ニュースは `published_at` が古いものを自動除外

### 応答生成パイプライン

```mermaid
flowchart LR
    A[意図判定] --> B[SQL/FTS/Vector検索]
    B --> C[候補融合]
    C --> D[事実表作成]
    D --> E[応答テンプレート]
    E --> F[生成LLM]
    F --> G[自己検査]
    G --> H[音声応答]
```

推奨プロンプトは、雑談用ではなく**事実優先テンプレート**です。

```text
あなたは家庭用アシスタントです。
優先順位は以下です。
1. 構造化データの事実を最優先
2. 取得した文脈にない事実は断定しない
3. 日時・件数・人名は文脈からそのまま出す
4. 曖昧なら短く確認する
5. private の情報は権限がない相手に出さない

ユーザー発話:
{user_query}

現在時刻:
{now_iso}

構造化事実:
{facts_json}

RAGコンテキスト:
{retrieved_chunks}

出力形式:
- まず直接回答
- 必要なら根拠となる日時/件数/人名を含める
- 変更操作なら結果を明示
- 不確実なら確認質問を1つだけ出す
```

実務上のポイントは、**先に facts_json を作る**ことです。予定や買い物の件数、日時、所有者は、自然文のままLMに渡さず、構造化ブロックで渡した方が取り違えが減ります。RAG の原理上も、生成前に非パラメトリック記憶を取り込む方が知識集約型タスクに向きます。

### 要約とファクトチェック

要約とファクトチェックは二段構えにします。

| 段階   | 処理                                           |
| ------ | ---------------------------------------------- |
| 生成前 | 同一イベント重複、期限切れ、private 漏洩を除外 |
| 生成後 | 日付・人数・件数・固有名詞を facts_json と照合 |

特に「明日」「来週」「その予定」のような指示語は、生成後検査で **絶対日付へ再解決**します。ニュースでは、回答文中に出す時刻は `published_at` 由来に限定し、本文から再推定しない方が安全です。

## 音声統合とプライバシー運用

### ターン管理と確認ダイアログ

音声対話では、次の状態機械を持てば十分です。

| 状態          | 内容                  |
| ------------- | --------------------- |
| `idle`        | 待機                  |
| `listening`   | 音声入力中            |
| `thinking`    | 検索・生成中          |
| `speaking`    | 音声応答中            |
| `confirming`  | 曖昧/破壊的操作の確認 |
| `interrupted` | ユーザー割り込み      |

確認が必要なのは、**破壊的変更**と**曖昧参照**です。

- 「予定を消して」→ どの予定か不明なら確認
- 「リストから消して」→ 共有リストか個人リストか確認
- 「それを来週にして」→ 直前参照が複数なら確認

フォローアップは、直近 3〜5 ターンを**要約メモ**として保持し、全文を毎回突っ込まない運用が適切です。`conversation_turn` 全文はログに残しても、生成には `answer_summary` だけ使う方が軽くなります。

### セキュリティとプライバシー対策

| 対策領域     | 推奨策                                                |
| ------------ | ----------------------------------------------------- |
| DB暗号化     | SQLCipher を既定、または SQLite SEE                   |
| バックアップ | `age` で暗号化、日次ローテーション                    |
| アクセス制御 | OSファイル権限 + アプリ内 `shared/private/restricted` |
| 個人情報露出 | 既定で private 非公開、明示共有のみ可視               |
| ログ         | 発話全文は既定で短期保持、要約のみ長期保持            |
| 外部通信     | ニュース取得のみ既定許可、家庭データ送信はオプトイン  |
| キー管理     | コード埋め込み禁止、起動時読込または外部シークレット  |

SQLCipher は SQLite に AES-256 などの暗号化機能を追加します。SQLite 自体は serverless であるため、PostgreSQL のようなDBサーバ内権限制御は弱く、**家庭内共有ポリシーはアプリ層で持つ**のが前提になります。PostgreSQL を採る場合は RLS で行単位の制御が可能です。バックアップ暗号化には age が簡潔です。

### 家庭内共有ポリシー

本件では以下のポリシーを固定実装にしておくと事故が減ります。

| スコープ     | 例                           | 応答可否         |
| ------------ | ---------------------------- | ---------------- |
| `shared`     | 家族予定、共有買い物リスト   | 全員可           |
| `private`    | 個人病院予約、個人メモ       | 本人のみ         |
| `restricted` | 子ども非表示、医療・金融メモ | 指定メンバーのみ |

声紋や話者識別が外れた場合を考え、**private 情報は確認フレーズを挟む**のが安全です。例として「個人予定なので、あなた本人の予定として読み上げてよいですか」と返します。

## 実装計画と評価

### Raspberry Pi 上の性能見積もりと最適化

以下は **設計目標値**です。

| 指標                     | 最低構成 Pi 4/5 4GB |    推奨構成 Pi 5 8GB + SSD |
| ------------------------ | ------------------: | -------------------------: |
| 単純SQL参照              |      200〜500ms目標 |             100〜300ms目標 |
| FTS + 小規模ベクトル検索 |      0.8〜1.8秒目標 |             0.4〜1.2秒目標 |
| ローカル埋め込み更新     |          バッチ優先 |             即時〜短バッチ |
| ローカル生成LLM          |              制約大 | 小型量子化モデルなら現実的 |
| 保存媒体                 |          microSD 可 |                   SSD 推奨 |

最適化の要点は次です。

1. **Pi 5 では SSD を優先**
   公式に NVMe/SSD 運用が案内されており、継続運用では SSD の方が有利です。
2. **SQLite は WAL + バッチ埋め込み**
   書込み直後に全部再埋め込みしない。
3. **ベクトル件数を増やしすぎない**
   予定・買い物のような構造化データは SQL で答える。
4. **モデルは軽量量子化を優先**
   llama.cpp は GGUF 量子化を前提にでき、Arm 系 CPU での実行最適化の情報も揃っています。
5. **ONNX Runtime で埋め込みを高速化**
   ONNX Runtime は cross-platform な推論エンジンです。

### 優先度付き実装ステップとマイルストーン

| マイルストーン | 内容                                             | 優先度 | 完了条件                           |
| -------------- | ------------------------------------------------ | -----: | ---------------------------------- |
| M1             | SQLite基盤、基本スキーマ、手動入力UI             | 最優先 | 予定/買い物/メモが保存できる       |
| M2             | 音声意図判定と SQL 直接応答                      | 最優先 | 「今日の予定」「買い物追加」が動く |
| M3             | `source_document` / `document_chunk` / FTS5 導入 |     高 | 家庭メモ検索が可能                 |
| M4             | 軽量埋め込み + ベクトル検索導入                  |     高 | あいまい表現の記憶検索が可能       |
| M5             | News poller と news_article スキーマ             |     中 | 最近ニュース要約が可能             |
| M6             | Nextcloud / Home Assistant 連携                  |     中 | スマホと共有リストが同期           |
| M7             | SQLCipher, backup, 監査ログ                      |     高 | 暗号化と復旧手順が整う             |
| M8             | 話者別プライバシー制御                           |     高 | private/shared の出し分けが動く    |
| M9             | ローカル生成最適化または API 分岐                |     中 | 構成選択が可能                     |
| M10            | 定量評価と家庭内実証                             |     高 | 指標が基準を満たす                 |

開発順は **M1→M2→M3→M7→M4** が最も失敗しにくいです。先に厳密検索を完成させ、その後に RAG を足す方が、会話品質の改善点が見えやすくなります。

### テスト計画と評価指標

| 評価観点     | 指標                   | 測り方                         |
| ------------ | ---------------------- | ------------------------------ |
| 回答具体性   | 1〜5 ルーブリック      | 日時・人名・件数・場所が入るか |
| 正確性       | Exact Match / 人手判定 | DB正解との一致                 |
| 検索有効性   | Recall@k / MRR         | 記憶メモ・ニュース検索         |
| 応答遅延     | P50 / P95              | 音声入力終了から返答開始まで   |
| プライバシー | 漏洩件数               | private データ誤出力数         |
| ユーザー満足 | 5段階評価              | 家族ごとの簡易アンケート       |

家庭内テストでは、少なくとも次の50問程度を用意すると評価しやすくなります。

- 予定参照 15問
- 買い物/タスク操作 10問
- 記憶参照 10問
- ニュース要約 5問
- 曖昧参照・フォローアップ 10問

**回答具体性**は本件の中核指標です。例えば「予定があります」では 1 点、「明日 18 時に父の歯医者が 1 件あります」なら 5 点、という形で採点します。

### 追加で推奨する便利機能

以下は優先度が高い順です。

| 機能                 | 価値                                   |
| -------------------- | -------------------------------------- |
| 家電連携             | 予定時刻に合わせた通知・照明・家電制御 |
| 位置連動リマインダー | 買い物圏に入ったらリスト通知           |
| 感情トラッキング     | 家族の会話温度感を長期的に要約         |
| パーソナライズ       | 話し方、好きな呼称、要約の長さ調整     |
| 家庭内ルール記憶     | ゴミ出し、学校行事、薬の飲み忘れ防止   |
| 子ども向け安全モード | 表現制御、開示情報制限                 |

Home Assistant は calendar entity、to-do list entity、shopping list を備えており、家庭内自動化と相性がよいです。したがって将来的には、**チャットボットを家庭DBの入口**、Home Assistant を**家庭オートメーションの実行基盤**として分ける構成が拡張しやすいです。

### 最終推奨構成

最後に、未指定項目を踏まえた **現実的な最終案**を一文でまとめると次です。

**Pi 5 8GB + SSD を推奨ハードとし、SQLite + SQLCipher + FTS5 + sqlite-vec を基本構成、家庭データは構造化DBを正本、RAG は家庭メモとニュースだけを対象にしたハイブリッド検索、スマホ連携は Nextcloud/DAVx⁵ または Home Assistant、将来多人数・高並行化したら PostgreSQL + pgvector に移行する。** この構成が、実装難度、運用負荷、プライバシー、回答具体性のバランスが最も良いです。

## 注意点

- 本記事の性能値は、構成選定のための設計目標です。実機、ストレージ、モデル、データ件数で変わるため、採用前にP50/P95を測定してください。
- `sqlite-vec`はpre-v1であり、APIやファイル形式が変わる可能性があります。固定バージョンと移行手順を用意してください。
- 家族の予定、会話、医療・金融メモは個人情報です。暗号化だけでなく、バックアップ、鍵管理、保持期間、削除、話者誤認時の非開示を設計してください。
- 外部LLMやクラウド同期を使う場合は、送信項目を明示し、既定でオプトインにしてください。
- 感情推定や子どものデータ処理には誤判定と過剰収集のリスクがあります。必要性を個別に評価し、保存しない選択肢を優先してください。

## 参考資料

- [Raspberry Pi 5](https://www.raspberrypi.com/products/raspberry-pi-5/)
- [Raspberry Pi Documentation: NVMe SSD boot](https://www.raspberrypi.com/documentation/computers/raspberry-pi.html#nvme-ssd-boot)
- [SQLite: Write-Ahead Logging](https://www.sqlite.org/wal.html)
- [SQLite: FTS5 Extension](https://www.sqlite.org/fts5.html)
- [SQLite: JSON Functions and Operators](https://www.sqlite.org/json1.html)
- [SQLCipher](https://www.zetetic.net/sqlcipher/)
- [sqlite-vec](https://github.com/asg017/sqlite-vec)
- [PostgreSQL: JSON Functions and Operators](https://www.postgresql.org/docs/current/functions-json.html)
- [PostgreSQL: Row Security Policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)
- [PostgreSQL: Controlling Text Search](https://www.postgresql.org/docs/current/textsearch-controls.html)
- [pgvector](https://github.com/pgvector/pgvector)
- [Qdrant Documentation](https://qdrant.tech/documentation/)
- [Ruri v3 model card](https://huggingface.co/cl-nagoya/ruri-v3-30m)
- [multilingual-e5-small model card](https://huggingface.co/intfloat/multilingual-e5-small)
- [Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks](https://arxiv.org/abs/2005.11401)
- [Nextcloud: Synchronizing with Android](https://docs.nextcloud.com/server/latest/user_manual/en/groupware/sync_android.html)
- [Home Assistant: Local calendar](https://www.home-assistant.io/integrations/local_calendar/)
- [Home Assistant: Local to-do](https://www.home-assistant.io/integrations/local_todo/)
- [Home Assistant: Shopping list](https://www.home-assistant.io/integrations/shopping_list/)
- [llama.cpp](https://github.com/ggml-org/llama.cpp)
- [ONNX Runtime](https://onnxruntime.ai/docs/)
- [age](https://github.com/FiloSottile/age)
