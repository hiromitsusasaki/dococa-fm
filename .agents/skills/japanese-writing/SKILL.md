---
name: japanese-writing
description: 日本語の文章を書く・直す・レビューするときに使う。技術書の章や技術記事、ブログ・note・エッセイ、議事録・レポート・社内ガイド・企画書・スライド構成などのビジネス文書が対象。「AIっぽい」「人間らしく」「自然な日本語に」「推敲して」「公開前チェック」「AI臭さを採点して」といった依頼にも使う。
license: 同梱物ごとに異なる（LICENSES/ と NOTICE 節を参照）
---

# 日本語の文章

日本語の散文を、読み手が迷わず、書き手の声が残る形で書く・直すためのスキル。AI臭の除去は独立した作業ではなく、推敲工程の一部として扱う。

## 核になる規則

どのジャンルでも効く規則だけを置く。理由を添えるのは、規則を字面でなく目的で当てはめてほしいから。

1. **書く前に、主メッセージを一文で書く**。書けないなら書き方でなく素材の問題なので、ユーザーに固有名・数値・実例を求めるか調べる。一般論は誰が書いても同じになる。
2. **主体を立てる**。「データが示している」「課題が浮き彫りになる」のようにモノに人の動詞をさせず、誰が何をしたかを書く。主体が消えると責任と具体性が一緒に消える。
3. **確信度を書き分ける**。確かなことは言い切り、不確かなことは不確かなまま残す。語尾のぼかしを全文にまぶすと、どこが確かなのか読み手に分からなくなる。
4. **均さない**。段落の長さ、節の厚み、文末、文長にムラを残す。同じ鋳型は3回続けない。均質さそのものが機械的に読める。
5. **演出より中身**。「AではなくB」の対句、フック→反転の書き出し、劇的な体言止め、予告と総括の空句は、本当に効く1箇所に絞る。構文のリズムが内容より目立つと読み手は疑い始める。
6. **記号の痕跡を消す**。全角ダッシュ（——、―）は括弧・読点・句点に、中黒の並列は「と」「や」に置き換える。`**` の残骸、コロン後の半角スペース、装飾絵文字を消す。日本語の組版に馴染まず、生成の痕跡として目立つ。
7. **直すときは選んで直す**。全見出しを同じ型に揃える、全箇条書きを段落にする、といった一律の改稿は新しいAI臭になる。元の文書の良い箇所と生の痕跡は残す。
8. **仕上げは音読のつもりで通読する**。見出しと段落先頭だけを拾い読みして論旨が通るかも確かめる。

## ジャンルで変わる規則

ソースごとに逆のことを言っていた規則は、ジャンルで使い分ける。

| 観点 | ブログ・note・エッセイ | 技術文書・書籍原稿 | ビジネス文書 |
|---|---|---|---|
| 見出し | テーマの名前（名詞句）。主張を置かない | 扱う対象・問いを指す句。オチを言い切らない | 結論を含むメッセージ見出し（改稿では2〜3箇所まで、書式は混ぜる） |
| 書き出し | 自分の経験から控えめに入る | 節の問いから入る | 結論と主要数値を冒頭に |
| 不確かさ | 調べた事実に「らしい」「そうです」 | 根拠のある推量だけ残す | 【要確認】「〜と推定する」のラベル |
| 話者 | 「自分は」「私は」 | 役割名（「開発者」「読者」）、「あなた」は導入と結びだけ | 意見に「筆者は」等の標識 |
| 口調の崩し・毒 | 残してよい | 使わない | 使わない |
| 整形 | 自由 | 一文一行、定義語は太字、既出語の言及は「」 | 太字は文中の核1箇所 |

## 参照先

必要なファイルだけ読む。短い依頼なら該当する1ファイルで足りる。

| 状況 | 読むもの |
|---|---|
| 技術書の章・技術記事・解説文 | `references/tech-writing.md` |
| ブログ・note・エッセイ・体験記 | `references/blog-essay.md` |
| 議事録 | `references/doctypes/minutes.md` |
| 調査・分析レポート | `references/doctypes/report.md` |
| 社内ガイド・マニュアル | `references/doctypes/guide.md` |
| リサーチメモ・企画書・提案書・報告書・メール | `references/doctypes/memo.md` |
| スライド構成 | `references/doctypes/slide.md` |
| ビジネス文書全般の構成原則（PREP・ピラミッド）、公用文・やさしい日本語 | `references/genre-notes.md` |
| 下書き前の制約（結論先行・濃淡・箇条書き・用語の導入順など12条） | `references/writing-constitution.md` |
| AI臭の構造パターン（false agency、壮大化、命題見出し、両論併記など） | `references/ai-slop-structures.md` |
| AI臭の語彙・定型句・記号 | `references/ai-slop-phrases.md` |
| 英語直訳調の統語（無生物主語、「することができる」など） | `references/translationese.md` |
| 語順・読点・一文一義などの一般原則と悪文パターン | `references/readability-principles.md`、`references/readability-antipatterns.md` |
| 推敲の進め方（クイック/フル、判断台帳、収束） | `references/revision-guide.md` |
| 公開前チェック、lint が使えないときの点検 | `references/checklist.md` |
| 書き換えずに診断・採点だけ | `references/diagnose.md` |
| AI版/人間版の対比例 | `references/examples.md` |
| 機械検査（任意、`uv` が必要） | `references/lint.md` |
| 自分の文体を学ばせたい | `assets/style-profile-template.md` |

## 工程

1. **設計**: 読者・目的・ジャンルを決める。不明ならユーザーに聞く。主メッセージを一文で書き、長い文書なら見出しスケルトンを先に作る。
2. **執筆**: ジャンルのファイルと核の規則の範囲で書き切る。細部は次の検査で拾う。
3. **検査**: `uv` があれば `scripts/lint.py` を1回実行する（`references/lint.md`）。なければ `references/checklist.md` を当てる。構造（スケルトン通読）と読みやすさは目で見る。finding は全部直す指示ではなく、直すか残すかを文脈で判断して理由を残す。
4. **仕上げ**: 通読して違和感がなくなったら終える。中間ファイルはユーザーのプロジェクトに残さない。

診断だけを頼まれたら書き換えず、`references/diagnose.md` の形式で返し、直すかどうかを聞く。

## NOTICE

- `references/ai-slop-structures.md`・`ai-slop-phrases.md`・`blog-essay.md`・`checklist.md`・`examples.md`（例1〜17）・`diagnose.md`（5軸採点）: stop-ai-slop-jp v0.1.1（Copyright 2026 Daichi Nagashima, https://genshi.ai/ ／ MIT ／ 着想元 hardikpandya/stop-slop）を基にした改変。`LICENSES/stop-ai-slop-jp-MIT.txt`
- `scripts/`・`assets/`・`references/doctypes/`・`writing-constitution.md`・`translationese.md`・`genre-notes.md`・`readability-*.md`・`revision-guide.md`・`diagnose.md`・`examples.md`（例18〜20）: coji/natural-japanese v1.3.0（Copyright 2026 coji ／ MIT）を基にした改変。`LICENSES/natural-japanese-MIT.txt`
- `references/tech-writing.md`: ユーザー自作の japanese-tech-writing。k16shikano の日本語技術文書規範 gist（https://gist.github.com/k16shikano/fd287c3133457c4fd8f5601d34aa817d ／ Unlicense）が元になっている
