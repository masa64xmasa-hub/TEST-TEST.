#!/usr/bin/env python3
"""TEST-TEST. チケット発行用スクリプト（運営用・ローカルで実行）

使い方の例（15枚セットを20個）:
  python3 generate_tickets.py --sets 20 --tickets 15 --expires 2027-06-30
できるファイル:
  tickets_kv.json   … wrangler kv bulk put にそのまま渡すJSON（KVへ一括登録）
  tickets_list.csv  … 販売用の控え（コード・枚数・有効期限）。BOOTH・noteでお客様へ渡すとき使う
登録のしかた:
  npx wrangler kv bulk put tickets_kv.json --binding TICKETS_KV --remote
  （wranglerの版によって、--remote が必要・不要が違います。--help で確かめてください）
注意：このファイルと tickets_*.* は、コードそのものです。公開リポジトリには置かないでください。
"""
import argparse, csv, json, re, secrets, sys

ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"   # 0/O・1/I/L など、紛らわしい文字を除く（31文字）

def make_code(prefix, groups, size):
    body = "-".join("".join(secrets.choice(ALPHABET) for _ in range(size)) for _ in range(groups))
    return f"{prefix}-{body}" if prefix else body

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sets", type=int, required=True, help="作るコードの数（例：20）")
    ap.add_argument("--tickets", type=int, required=True, help="1コードあたりのチケット枚数（例：15）")
    ap.add_argument("--expires", required=True, help="有効期限 YYYY-MM-DD（日本時間のその日の終わりまで）")
    ap.add_argument("--prefix", default="TT")
    ap.add_argument("--groups", type=int, default=2, help="4文字ずつの区切りの数（既定2：TT-XXXX-XXXX）")
    ap.add_argument("--existing", help="すでに発行したコードの一覧（1行に1つ。重複を避けるため）")
    ap.add_argument("--out", default="tickets")
    a = ap.parse_args()
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", a.expires): sys.exit("--expires は YYYY-MM-DD の形で指定してください")
    if a.sets < 1 or a.tickets < 1: sys.exit("--sets と --tickets は1以上にしてください")
    if a.sets > 900: sys.exit("KVの無料枠は、書き込みが1日1,000回までです。1回の発行は900個以内にしてください")
    used = set()
    if a.existing:
        used = {l.strip().upper() for l in open(a.existing, encoding="utf-8") if l.strip()}
    codes = []
    while len(codes) < a.sets:
        c = make_code(a.prefix, a.groups, 4)
        if c not in used:
            used.add(c); codes.append(c)
    value = json.dumps({"remaining": a.tickets, "expiresAt": a.expires}, separators=(",", ":"))
    with open(f"{a.out}_kv.json", "w", encoding="utf-8") as f:
        json.dump([{"key": c, "value": value} for c in codes], f, ensure_ascii=False, indent=1)
    with open(f"{a.out}_list.csv", "w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f); w.writerow(["番号", "アクセスコード", "チケット枚数", "有効期限"])
        for i, c in enumerate(codes, 1): w.writerow([i, c, a.tickets, a.expires])
    print(f"{len(codes)}個のコードを作りました → {a.out}_kv.json / {a.out}_list.csv")

if __name__ == "__main__":
    main()
