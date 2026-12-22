# 頼んだお便りを聴いても反響の基準時刻を進めない

自分のラジオで頼んだお便りを聴いたあとも、最後に聴いた通常回より新しい反応を次の反響枠の候補に残す。自分のお便りのカードから聴く場合と、通常回で聴いたお便りを指定して聴き直す場合を扱う。

本人が選んだ Codex B 案を、段 1 → 段 2 → 段 3 → 段 4 の順で進める。各段を独立したコミットにし、その段のテストと差分を確認してから次へ進む。既存の `episodes.report` JSON を使う。マイグレーションとデプロイは対象外。

## 段 1　実際に指定のお便りを読んだ回に印を保存する

- [ ] `src/worker/types.ts` の `Episode["report"]` に任意の `selection.asked: true` を加える。検証結果の `VerifyReport` はそのまま使う。
- [ ] `src/worker/program/build.ts` で、公開状態と出典を再確認した最終プランから求める既存の `asked` を使う。自分の局で指定のお便りが先頭に残った場合だけ印を付ける。ユニット付き台本から定型文に切り替えても同じ判定を使う。`insertEpisode` の既存の JSON 保存経路で永続化する。
- [ ] `test/worker/program/build.test.ts` で、指定が成立した回の通常生成と定型文への切り替え、構築時に指定のお便りが消えて別のお便りが残る場合を確認する。`test/worker/routes/stations.test.ts` で本人の公開お便りの指定、無効な指定のフォールバック、他局での指定の無視を確認し、保存済みの回を読み直して印の有無を検証する。
- [ ] 受け入れ条件。指定が成立した自分の局の回にだけ印が保存される。未知・非公開・取り下げ済み・反応・出典なしの指定で通常回にフォールバックした場合は印がない。空の回は従来どおり保存されない。挨拶と台本検証の既存テストも通る。

**この段を先に行う理由。** 再生時にリクエストの指定有無を推測せず、保存された回から通常回を判定できるようにする。

```sh
pnpm test --project worker test/worker/program/build.test.ts test/worker/routes/stations.test.ts
```

## 段 2　履歴の上書きと同じ D1 バッチで旧時刻を退避する

- [ ] `src/worker/types.ts` の `Episode["report"]` に任意の `echoHeardAt` を加える。`src/worker/db/listens.ts` の `recordListen` で、同じ `(listener_id, letter_id)` の旧行が指す回を SQL 内で特定する。回が同じリスナーの `mine` で、`selection.asked` が真でなければ、その回の `report.echoHeardAt` に旧行の `heard_at` と退避済み時刻の大きい方を ISO 文字列で保存する。退避済み時刻がなければ旧行の時刻を使う。JSON の他の値は保持する。
- [ ] 退避の UPDATE、既存の履歴の INSERT OR REPLACE の順に `db.batch` で実行する。上書き先が指定回・他局・同じ通常回のいずれでも旧行に同じ判定を適用する。旧行の取得を別の DB 呼び出しにしない。
- [ ] `test/worker/db/listens.test.ts` で、通常回から指定回・他局・同じ通常回への上書き、欠損した印の扱い、既存の退避時刻を後退させないこと、および新規聴取・旧行が指定回または他局の場合に退避しないことを検証する。外部キー違反で後続の書き込みを失敗させ、旧履歴と report の両方が元のまま残ることを確認する。
- [ ] 受け入れ条件。通常回の時刻が失われず、履歴は上書き後の回 ID・位置・時刻を返す。同じ回の再生や再試行で、既に退避した時刻より前の値に戻らない。既存の履歴表示と聴取受付のテストが通る。
- [ ] 既存の `countingD1` で同じ聴取条件を変更前後で測る。成功する `POST /listens` の増分が 1 文であることを確認する。

**この段を分ける理由。** 反響の候補を変える前に、履歴の互換性と退避の原子性をデータ層で確認できる。

```sh
pnpm test --project worker test/worker/db/listens.test.ts test/worker/routes/listens.test.ts
```

## 段 3　残存時刻と退避時刻の最大を反響枠に使う

- [ ] `src/worker/program/select-sql.ts` の `ECHO_SQL` で、残存する聴取行の `heard_at` と回に退避した `report.echoHeardAt` を集め、その全体の最大値を基準にする。どちらも同じリスナーの `mine` の通常回に限る。片方にしか時刻がない場合もその値を使い、両方が空なら候補なしとする。回の検索には既存のリスナー・局の索引を使える条件を置く。
- [ ] `test/worker/program/select.test.ts` で、残存だけ、退避だけ、残存の方が新しい、退避の方が新しい、両方なしを固定日時で確認する。基準と同時刻の反応は選ばれないこと、印のない旧回の聴取は基準になること、未再生の作り置きや他局だけの聴取は基準にならないことを確認する。同じお便りを他局で聴いて上書きした場合も、退避した通常回の時刻が使われることを確認する。
- [ ] 受け入れ条件。基準より新しい公開反応だけが反響枠の候補になる。最新回と同じ作品の除外、他人からの反応への限定、遠めのダイヤルで反響を選ばない挙動を保つ。反響候補の取得は 1 クエリを保ち、既存の D1 文数の上限を超えない。

**この段を分ける理由。** 段 2 が保存した値を、選曲が正しく使うことを固定した聴取時刻で検証できる。

```sh
pnpm test --project worker test/worker/program/select.test.ts test/worker/query-budget.test.ts
```

## 段 4　カードからの再生と聴き直しを API 経由で確かめる

- [ ] `test/worker/routes/stations.test.ts` に二つの回帰ケースを追加する。通常回の聴取 T1、本人のお便りに他人から届いた公開反応 T2、指定回の聴取 T3 を T1 < T2 < T3 に固定する。T1 と T2 はフィクスチャで指定し、T3 はテストの時計で固定する。片方は自分のカードが送る本人のお便り ID を使い、もう片方は T1 で流れた他人のお便りと同じ ID を使う。反応対象の作品は指定回と別にし、通常選曲に入る他人のお便りを置かない。
- [ ] `POST /stations/mine/next` で指定のお便りが読まれることを確認し、`POST /listens` でその回とお便りを記録する。その後、指定なし・反響が入るダイヤルで `POST /stations/mine/next` を呼び、反応が届いた作品 ID と台本の反応本文を確認する。無効な指定で生成した通常回を再生した場合は、T2 の反応が基準より古くなることも確認する。
- [ ] 受け入れ条件。修正前のコードに同じ二つの回帰ケースを当てると T2 の反応が流れず、修正後はどちらも次の反響枠で流れる。無効な指定のフォールバックでは基準が進む。対象テスト、全テスト、型検査が通る。
- [ ] 検証後、[状況の記録](../status.md) の「既知（提出後）」にある該当行を解決済みに更新する。指定が成立した回は基準から外し、同じお便りの聴き直しでも通常回の時刻を保持する旨を書く。導入前の印のない回は通常回として扱い、既に上書きされた時刻は復元できない旨を添える。

**この段を最後に行う理由。** 保存・聴取・選曲を本来の API 経由でつなぎ、再生後に聴ける反応で修正を判定する。

```sh
pnpm test --project worker test/worker/routes/stations.test.ts test/worker/routes/listens.test.ts test/worker/db/listens.test.ts test/worker/program/build.test.ts test/worker/program/select.test.ts test/worker/query-budget.test.ts
pnpm test
pnpm typecheck
git diff --check
```
