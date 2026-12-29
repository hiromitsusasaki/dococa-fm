---
name: jp-web-type
description: 日本語の Web ページを作る・直す・検査するときに、ほかのデザイン skill と重ねて使う組版の決まりと検査。書体、行間、字間、改行、和欧混植を扱う。日本語の文章が画面に出る HTML・CSS・UI を書いたら、終える前に検査を流す。
---

# 日本語 Web 組版

配色、構図、部品はほかの skill が決める。ここは日本語の文字の組み方だけを決め、食い違ったら日本語の文字についてはこちらを優先する。英語圏の skill の数字（行間 1.5、1 行 65〜75 文字、見出しの字間 -0.04em、行間 1.0〜1.1）は、日本語には当てはめない。

## 決まり

- **書体**: ゴシック体。明朝体は本人が明示したときだけ。`<html lang="ja">` を必ず付ける。システムの書体なら `"Hiragino Sans", "Noto Sans CJK JP", "Noto Sans JP", "Yu Gothic UI", sans-serif` の順。欧文書体を先に置くときも、和文の書体名を必ず続ける（`sans-serif` だけだと Linux で中国語の字形になることがある）。
- **飾りの強い書体**: 極太やデザイン書体は、短い見出しとロゴだけ。記事の題名のように、読んで選ぶ文字には使わない。
- **太さ**: 使う太さが本当にある書体を選ぶ。Web フォントで読むなら、使う太さだけにする。
- **本文**: 16px 以上（補足は 13px 以上、下限 12px）。行間 1.7〜2.0。1 行は全角 25〜40 字（`max-width: 38em` 前後）。両端揃えにしない。
- **見出し**: 行間 1.3〜1.5。詰めるのは大きい見出しだけで、-0.03em まで。本文は詰めない。`font-feature-settings: "palt"` は見出しだけ。
- **改行**: 本文は `line-break: strict; overflow-wrap: break-word; text-wrap: pretty`。見出しは `word-break: auto-phrase; text-wrap: balance`。`overflow-wrap: anywhere` は長い URL の入る所だけに付ける（全体に付けると、flex や grid の中で「Studio」のような英単語が途中で割れる）。`auto-phrase` が効かないブラウザのために、切れてほしくない語句は `<span style="display:inline-block">` か `<wbr>` で守る。`<br>` は 390px でも崩れない所だけ。
- **和欧混植**: `text-autospace: normal`。半角スペースを手で足したり消したりして原稿を変えない。
- **しないこと**: 和文の斜体、全部大文字を前提にした飾りラベル、縦に 1 文字ずつ並ぶ幅。
- **強弱**: 日本語は大文字と小文字の差が無い。差は、大きさ、太さ、余白で付ける。

## 検査

リポジトリの一番上で流す（`DESIGN.md` と `design/kept.json` をそこで探す）。1 つの命令で全部流れる。

```sh
# 組み立てたフォルダを、検査のあいだだけ配る
node <この skill>/scripts/design-check.mjs --serve dist / /about --out <画像の置き場>
# もう配っているなら URL を渡す
node <この skill>/scripts/design-check.mjs http://localhost:PORT/ --out <画像の置き場>
```

- 流すもの: 日本語の組版と崩れ（`jp-check.mjs`）、`impeccable detect`、`DESIGN.md` の lint、消えたリンクと見出しの照合（`kept.mjs`）。後ろの 2 つは、ファイルが無ければ「見ていない」と出る。
- 幅 1440 と 390 は画像も撮る。320、768、1024 は崩れだけを見る。並んだ見出しは、長い題に替えても崩れないかを見る。
- `FAIL` は全部直す。`WARN` は画像で見て、直すか、残す理由を書く。終了コード 2 は「検査できなかった」で、合格ではない。明朝体を本人が明示したときは `--allow-mincho` を付ける。
- 作り直しでは、手を付ける前に今のサイトを記録する: `node …/kept.mjs record https://今のサイト/ / /about`。意図して消すものは `design/kept-allow.json` に理由と一緒に書く。
- 空の一覧、1 件だけ、大きな数、画像なしは、ページのもとのデータを替えて表示し、同じ命令を流す。検査は自動では作らない。

読みやすさ、強弱、美しさ、画像の上の文字の濃さは見ない。画像を見て判断する。
