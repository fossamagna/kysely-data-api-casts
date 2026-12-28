# e2e の結果（実際の Aurora PostgreSQL、Data API）

2026-12-28 に流した。`e2e/data-api.e2e.test.ts` の結果をまとめる。

## 環境

- Aurora PostgreSQL 17.9（既定の版）、Serverless v2（最小 0 ACU、最大 1 ACU）、Data API あり。リージョンは ap-northeast-1。`bash e2e/cluster.sh up` で一時的に作り、確認のあとに `down` で消した。
- kysely 0.29.10
- Dialect は次の 2 つ。
  - **cdk-blocks**：`aws-cdk-blocks` 1.0.1 の `Database` と `DatabaseCluster.fromExisting({ dataApi })`、`@aws-cdk-blocks/bb-database` 1.0.0 の `DatabaseDialect`。ローカルモード（`aws-runtime` の条件なし）で、手元の認証情報で Data API を呼ぶ。アプリの雛形は要らなかった。`Database` の id はアプリで 1 つに限られるので、Plugin あり・なしの Kysely で 1 つの `Database` を共有した。
  - **kysely-data-api**：2.0.0 の `DataApiDialect`（`mode: "postgres"`）。kysely の peer は `^0.27.4` だが、`pnpm-workspace.yaml` の overrides で 0.29 を使う。0.29 は `DEFAULT_MIGRATION_TABLE` などを `kysely/migration` に移したので、`e2e/patches/kysely-data-api@2.0.0.patch` で import 先を直した（e2e だけが使う）。
- 列の型の表（`COLUMN_TYPES`）は、テストの最初に `main(['generate', ...])` でこのクラスタから生成した。

## 流したもの

型ごと、Dialect ごとに、`where =`、`in`、`insert`、`update`、`on conflict do update` を、Plugin ありとなしの両方で流した。`on conflict do update` は、VALUES には id だけを入れ、型のある値は `DO UPDATE SET` にだけ置いた。2 つのテーブルを使う JOIN と相関サブクエリ（uuid の列）も流した。

値は次のように渡した。文字列のほか、日時の型には `Date` も試した（cdk-blocks は ISO の文字列で、kysely-data-api は `typeHint: "TIMESTAMP"` 付きで送る）。

| 行 | 値 |
|---|---|
| uuid | `'7f1c2a3b-…'` |
| timestamptz / timestamp / date / time | 文字列（`'2026-01-02T03:04:05.000Z'`、`'2026-01-02 03:04:05'`、`'2026-01-02'`、`'03:04:05'`） |
| `(Date)` の付いた行 | `new Date(...)` |
| json / jsonb | JSON の文字列 `'{"a":1}'` |
| enum | `'happy'` |
| text / int4 / bool | `'hello'` / `42` / `true` |
| numeric | `12.5`（数値） |
| numeric (string) | `'12.5'`（文字列） |

json には `=` の演算子がないので、`where =` と `in` は流していない（表では `-`）。

## Plugin なし

各セルは「cdk-blocks / kysely-data-api」。

| 型 | where = | in | insert | update | on conflict do update |
|---|---|---|---|---|---|
| uuid | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| timestamptz | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| timestamptz (Date) | NG / ok | NG / ok | NG / ok | NG / ok | NG / ok |
| timestamp | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| timestamp (Date) | NG / ok | NG / ok | NG / ok | NG / ok | NG / ok |
| date | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| date (Date) | NG / ok | NG / ok | NG / ok | NG / ok | NG / ok |
| time | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| json | - | - | NG / NG | NG / NG | NG / NG |
| jsonb | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| enum | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| text | ok / ok | ok / ok | ok / ok | ok / ok | ok / ok |
| int4 | ok / ok | ok / ok | ok / ok | ok / ok | ok / ok |
| numeric | ok / ok | ok / ok | ok / ok | ok / ok | ok / ok |
| numeric (string) | NG / NG | NG / NG | NG / NG | NG / NG | NG / NG |
| bool | ok / ok | ok / ok | ok / ok | ok / ok | ok / ok |

| 2 つのテーブル（uuid） | join | correlated subquery |
|---|---|---|
| | NG / NG | NG / NG |

エラーは 2 種類だけで、どちらの Dialect でも同じだった（cdk-blocks は `QueryFailed` の `cause` に PostgreSQL のエラーを持つ）。

- 比較（`where =`、`in`、JOIN、相関サブクエリ）：`ERROR: operator does not exist: uuid = text`（SQLState 42883）。型の名前は列ごとに `timestamp with time zone`、`date`、`time without time zone`、`jsonb`、`mood`、`numeric` などに変わる。
- 書き込み（`insert`、`update`、`on conflict do update`）：`ERROR: column "c_uuid" is of type uuid but expression is of type text`（SQLState 42804）。

kysely-data-api で `Date` が通るのは、`typeHint: "TIMESTAMP"` で timestamp として送られ、PostgreSQL が timestamp から timestamptz や date へ自分で変換するから。cdk-blocks は `Date` を typeHint のない文字列で送るので落ちる。

## Plugin あり

2 つの Dialect とも、上のすべて（JOIN と相関サブクエリを含む）が通った。`where =` と `in` では、入れた行が返ることも確かめた。`numeric`（数値）に `::numeric` を付けても通る。

```
Test Files  1 passed (1)
     Tests  322 passed | 8 skipped (330)
```

skipped の 8 件は、json の `where =` と `in`（2 Dialect × Plugin あり・なし）。

## 確定した CAST_UDT

Plugin なしで、どちらかの Dialect で落ちた型はすべて残した。両方の Dialect ですべて通った型（外せる型）は、初めの一覧にはなかった。

| udt | キャスト先 | 根拠 |
|---|---|---|
| uuid | uuid | 両方の Dialect で全操作が NG |
| timestamptz | timestamptz | 文字列は両方で NG。`Date` も cdk-blocks で NG |
| timestamp | timestamp | 同上 |
| date | date | 同上 |
| time | time | 両方で NG |
| json | json | 書き込みが両方で NG |
| jsonb | jsonb | 両方で NG |
| numeric | numeric | **追加した。** 数値で渡せば通るが、文字列で渡すと両方の Dialect で NG。pg ドライバ経由の Kysely は numeric を文字列で返すので、その値をそのまま渡すことがある。数値に `::numeric` を付けても通ることを確かめた |

enum は `CAST_UDT` ではなく `castTargetFor` が `スキーマ.型名` で扱う（両方で NG だったので、キャストが要ることを確かめた）。text、int4、bool、数値で渡す numeric はキャストなしで通る。

## 試していないこと

- int8、float、interval、bytea、配列などの型。
- 文字列で渡す int4（`'42'`）。int8 を文字列で扱うアプリでは numeric と同じ穴があるはずだが、確かめていない。
