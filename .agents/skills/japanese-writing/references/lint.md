# 機械検査（任意）

> 出典: `scripts/` は coji/natural-japanese v1.3.0 の `lint.py` / `textcore.py` / `outline.py` / `terms.py` をそのまま同梱（MIT, `scripts/LICENSE`）。`calibrate.py`（コーパス校正用）と `semantic.py`（torch 依存・初回約1GBのモデル取得）は同梱していない。

「検出は機械、判断はAI」。AIは自分の癖を認識しにくいので、疑いの検出を機械に任せ、直すかどうかは文脈で判断する。finding は指示ではなく疑いの提示。

## 前提

- `uv` が必要（依存の sudachipy / sudachidict-core は各スクリプト冒頭の PEP 723 メタデータから `uv run` が自動で入れる。初回のみ数十秒）
- `uv` がない環境（claude.ai など）では `checklist.md` を目で当てる

## コマンド

スキルのディレクトリを `$SKILL`（例: `~/.claude/skills/japanese-writing`）とする。

```bash
uv run $SKILL/scripts/lint.py --json <file>                       # 疑いの検出（exit code は常に0）
uv run $SKILL/scripts/lint.py --genre essay|tech|business <file>   # ジャンル別に校正した閾値
uv run $SKILL/scripts/lint.py --json --baseline prev.json <file>  # 前回との差分（resolved/new/persisting）
uv run $SKILL/scripts/outline.py <file>                           # 見出し・段落先頭文の抽出（構造レビュー用）
uv run $SKILL/scripts/terms.py <file>                             # 専門用語の初出と説明有無の一覧
```

`--json` の出力や台帳を保存するならスクラッチパッドか `mktemp -d` に置き、終わったら消す。ユーザーのプロジェクトには残さない。

## 読み方

カテゴリごとの対応方針は `revision-guide.md`「lint 出力（カテゴリ）ごとの対応方針」。要点:

- `low_burstiness`（文長のメリハリ不足）は弁別力が高いので優先して見る
- `nominal_ending` は「体言止めがゼロ」を疑う検出器（多用ではない）
- `repeated_sentence_lead` は info。人間の意図的な反復と区別できない
- `low_specificity` は素材不足のサイン。言い回しでなく情報集めに戻る
- lint は tech-writing.md の整形規範（一文一行、太字と「」の使い分け、ダッシュ禁止）を見ない。そこは目で確認する

## 動作確認

```bash
uv run $SKILL/scripts/lint.py $SKILL/scripts/fixtures/ai-smelly.md   # 多数の finding が出る
uv run $SKILL/scripts/lint.py $SKILL/scripts/fixtures/natural.md     # ほぼ出ない
```
