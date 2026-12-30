import base64
import difflib
import io
import json
import os
import re
import subprocess
import tempfile
import urllib.request
from typing import Any

from PIL import Image, ImageEnhance, ImageOps

SKIP_PATTERNS = [
    re.compile(r"\b(sub\s*total|subtotal|total|tax|sales\s*tax|balance|change|cash|tender)\b", re.I),
    re.compile(r"\b(visa|mastercard|amex|discover|debit|credit|eft|chip|auth|approval|aid|tvr|tsi)\b", re.I),
    re.compile(r"\b(thank\s*you|welcome|store\s*#?\s*\d+|cashier|register|terminal|trans|receipt|member|rewards|savings|you\s*saved)\b", re.I),
    re.compile(r"\b(return\s*policy|survey|www\.|http|\.com|tel:|phone|fax)\b", re.I),
    re.compile(r"^\s*[\d\s\-/:\.#*]+$"),
    re.compile(r"\d{1,2}/\d{1,2}/\d{2,4}"),
    re.compile(r"\d{1,2}:\d{2}\s*(am|pm)?", re.I),
    re.compile(r"x{4,}|\*{4,}", re.I),
]

PRICE_TAIL_RE = re.compile(r"^(.*?)\s+\$?\s*(-?\d+\.\d{2})\s*[A-Za-z]?\s*$")
QTY_PREFIX_RE = re.compile(r"^\s*(\d+)\s*(?:x|X|@|\*)\s+(.+)$")
QTY_AT_RE = re.compile(r"(\d+)\s*@\s*\$?\d+\.\d{2}")
UNIT_PRICE_RE = re.compile(r"^[^A-Za-z]{1,8}\s+\$?(\d+\.\d{2})\s*$")
LEADING_SKU_RE = re.compile(r"^\s*\d{4,14}\s+")

VISION_PROMPT = """You are reading a store receipt photo for a household inventory app.
Extract EVERY purchased product from the receipt.
Rules:
1. Keep distinct flavors, varieties, or sizes as separate entries (for example, 3 different flavors of Red Bull must be 3 separate items with their flavor/variety names expanded clearly).
2. Expand obvious receipt abbreviations into readable product names when clear (e.g. "RB SF 12OZ" -> "Red Bull Sugarfree 12oz", "GV MLK 2%" -> "Milk 2%").
3. If the exact same item appears multiple times or has a multiplier like "2 @ 2.50", set quantity accordingly.
4. Ignore store name, address, phone, date, cashier, subtotal, tax, total, savings/coupons, change, and payment lines.
5. Return ONLY a valid JSON array with no markdown or extra text:
[{"name": "Product Name", "quantity": 1, "price": 3.49}]"""


def preprocess_for_vision(image_bytes: bytes) -> bytes:
    img = Image.open(io.BytesIO(image_bytes))
    img = ImageOps.exif_transpose(img).convert("RGB")
    max_side = 1600
    w, h = img.size
    if max(w, h) > max_side:
        scale = max_side / float(max(w, h))
        img = img.resize((int(w * scale), int(h * scale)), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=88)
    return buf.getvalue()


def parse_with_vision_llm(image_bytes: bytes, catalog: list[dict[str, Any]]) -> dict[str, Any] | None:
    base_url = os.environ.get("PANTRY_VISION_URL", "").strip().rstrip("/")
    model = os.environ.get("PANTRY_VISION_MODEL", "").strip()
    api_key = os.environ.get("PANTRY_VISION_API_KEY", "").strip()
    if not base_url or not model:
        return None

    jpeg = preprocess_for_vision(image_bytes)
    b64 = base64.b64encode(jpeg).decode("ascii")

    payload = {
        "model": model,
        "temperature": 0.1,
        "max_tokens": 2048,
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": VISION_PROMPT},
                    {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64}"}},
                ],
            }
        ],
    }

    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    req = urllib.request.Request(
        f"{base_url}/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers=headers,
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=90) as resp:
        data = json.loads(resp.read().decode("utf-8"))

    content = data["choices"][0]["message"]["content"]
    if isinstance(content, list):
        content = "".join(part.get("text", "") for part in content if isinstance(part, dict))
    text = str(content).strip()

    text = re.sub(r"<think>.*?</think>", "", text, flags=re.S).strip()
    m = re.search(r"\[.*\]", text, flags=re.S)
    if not m:
        return None

    raw_items = json.loads(m.group(0))
    if not isinstance(raw_items, list):
        return None

    parsed: list[dict[str, Any]] = []
    for entry in raw_items:
        if not isinstance(entry, dict):
            continue
        name = str(entry.get("name", "")).strip()
        if not name:
            continue
        try:
            qty = max(1, min(int(entry.get("quantity", 1)), 99))
        except (TypeError, ValueError):
            qty = 1
        price = entry.get("price")
        try:
            price = float(price) if price is not None else None
        except (TypeError, ValueError):
            price = None
        matched, conf = match_catalog(name, catalog)
        parsed.append(
            {
                "raw_line": name,
                "name": name,
                "quantity": qty,
                "price": price,
                "matched_item_id": matched["id"] if matched else None,
                "matched_item_name": matched["name"] if matched else None,
                "confidence": conf,
            }
        )
    return {"engine": "vision", "raw_text": text, "items": parsed}


def preprocess_image(image_bytes: bytes) -> Image.Image:
    img = Image.open(io.BytesIO(image_bytes))
    img = ImageOps.exif_transpose(img)
    img = img.convert("L")
    w, h = img.size
    if w < 1400:
        scale = min(2.5, 1600 / max(w, 1))
        img = img.resize((int(w * scale), int(h * scale)), Image.Resampling.LANCZOS)
    img = ImageOps.autocontrast(img, cutoff=2)
    img = ImageEnhance.Contrast(img).enhance(1.6)
    img = ImageEnhance.Sharpness(img).enhance(1.5)
    return img


def run_tesseract(img: Image.Image) -> str:
    with tempfile.NamedTemporaryFile(suffix=".png", delete=True) as tmp:
        img.save(tmp.name, format="PNG")
        res = subprocess.run(
            ["tesseract", tmp.name, "stdout", "--psm", "6", "-l", "eng"],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if res.returncode != 0:
            raise RuntimeError(res.stderr.strip() or "tesseract failed")
        return res.stdout


def clean_item_name(raw: str) -> str:
    s = LEADING_SKU_RE.sub("", raw)
    s = re.sub(r"\b\d{6,14}\b", "", s)
    s = re.sub(r"[^A-Za-z0-9\s&'/%.-]", " ", s)
    s = re.sub(r"\s+", " ", s).strip(" .-")
    if s.isupper() and len(s) > 3:
        s = s.title()
    return s


def match_catalog(name: str, catalog: list[dict[str, Any]]) -> tuple[dict[str, Any] | None, float]:
    if not name or not catalog:
        return None, 0.0
    q = name.lower()
    q_tokens = set(re.findall(r"[a-z0-9]+", q))
    best_item = None
    best_score = 0.0

    for item in catalog:
        cand = item["name"].lower()
        c_tokens = set(re.findall(r"[a-z0-9]+", cand))
        seq = difflib.SequenceMatcher(None, q, cand).ratio()
        overlap = (len(q_tokens & c_tokens) / max(len(q_tokens | c_tokens), 1)) if q_tokens else 0.0
        substr_bonus = 0.15 if (q in cand or cand in q) and min(len(q), len(cand)) >= 4 else 0.0
        list_bonus = 0.08 if item.get("on_list") else 0.0
        score = max(seq, overlap * 0.95) + substr_bonus + list_bonus
        if score > best_score:
            best_score = score
            best_item = item

    if best_score >= 0.48 and best_item is not None:
        return best_item, round(min(best_score, 1.0), 2)
    return None, 0.0


def parse_receipt_text(raw_text: str, catalog: list[dict[str, Any]]) -> list[dict[str, Any]]:
    lines = [ln.strip() for ln in raw_text.splitlines() if ln.strip()]
    items: list[dict[str, Any]] = []
    pending_qty: int | None = None

    for ln in lines:
        if len(ln) < 3:
            continue
        # OCR often garbles the "@" in "3 @ 2.97" ("30 2.97"). The line total above still
        # gives the count: 8.91 / 2.97 = 3.
        m_unit = UNIT_PRICE_RE.match(ln)
        if m_unit and items and items[-1]["quantity"] == 1 and items[-1]["price"]:
            unit = float(m_unit.group(1))
            count = round(items[-1]["price"] / unit) if unit > 0 else 0
            if 2 <= count <= 99 and abs(count * unit - items[-1]["price"]) < 0.015:
                items[-1]["quantity"] = count
                continue

        if any(p.search(ln) for p in SKIP_PATTERNS):
            continue

        m_at = QTY_AT_RE.search(ln)
        if m_at and len(re.findall(r"[A-Za-z]{3,}", ln)) == 0:
            q_val = int(m_at.group(1))
            if items and items[-1]["quantity"] == 1:
                items[-1]["quantity"] = max(1, min(q_val, 99))
            else:
                pending_qty = max(1, min(q_val, 99))
            continue

        price: float | None = None
        body = ln
        m_price = PRICE_TAIL_RE.match(ln)
        if m_price:
            body = m_price.group(1).strip()
            try:
                price_val = float(m_price.group(2))
                if price_val <= 0:
                    continue
                price = price_val
            except ValueError:
                pass
        else:
            if len(re.findall(r"[A-Za-z]{2,}", ln)) == 0:
                continue

        qty = pending_qty or 1
        pending_qty = None
        m_qty = QTY_PREFIX_RE.match(body)
        if m_qty:
            qty = max(1, min(int(m_qty.group(1)), 99))
            body = m_qty.group(2).strip()

        name = clean_item_name(body)
        if len(name) < 2 or not re.search(r"[A-Za-z]{2,}", name):
            continue

        matched, conf = match_catalog(name, catalog)
        items.append(
            {
                "raw_line": ln,
                "name": name,
                "quantity": qty,
                "price": price,
                "matched_item_id": matched["id"] if matched else None,
                "matched_item_name": matched["name"] if matched else None,
                "confidence": conf,
            }
        )

    # Unpriced lines above the first priced one are the store name and address.
    first = next((i for i, it in enumerate(items) if it["price"] is not None), 0)
    return items[first:]


TEXT_CLEAN_PROMPT = """You are cleaning raw OCR lines from a store receipt for a household inventory app.
Extract EVERY purchased product line.
Rules:
1. Keep distinct flavors, varieties, or sizes as separate items.
2. Fix obvious OCR typos (like "Wil0" -> "Wild", "Sugar Fee" -> "Sugar Free") and expand clear receipt abbreviations ("RB" -> "Red Bull", "SGR" -> "Sugar", "WNTR" -> "Winter").
3. Preserve any leading 6-14 digit UPC/SKU barcode on the line in the "barcode" field (digits only, or "" if none).
4. Ignore store name, headers, subtotal, tax, total (even if misspelled like "Totel"), discounts/sale savings, points, payment, and change.
5. Return ONLY a JSON array:
[{"name": "Red Bull Pink Wild", "quantity": 1, "barcode": "611269000312"}]"""


def clean_receipt_lines(lines: list[str], catalog: list[dict[str, Any]]) -> dict[str, Any]:
    base_url = (os.environ.get("PANTRY_LLM_URL") or os.environ.get("PANTRY_VISION_URL") or "").strip().rstrip("/")
    model = (os.environ.get("PANTRY_LLM_MODEL") or os.environ.get("PANTRY_VISION_MODEL") or "").strip()
    api_key = (os.environ.get("PANTRY_LLM_API_KEY") or os.environ.get("PANTRY_VISION_API_KEY") or "").strip()
    if not base_url or not model or not lines:
        return {"engine": "none", "items": []}

    payload = {
        "model": model,
        "temperature": 0.0,
        "max_tokens": 1024,
        "messages": [
            {"role": "system", "content": TEXT_CLEAN_PROMPT},
            {"role": "user", "content": "\n".join(lines)},
        ],
    }
    headers = {"Content-Type": "application/json"}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    try:
        req = urllib.request.Request(
            f"{base_url}/chat/completions",
            data=json.dumps(payload).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=35) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        content = data["choices"][0]["message"]["content"]
        text = re.sub(r"<think>.*?</think>", "", str(content), flags=re.S).strip()
        m = re.search(r"\[.*\]", text, flags=re.S)
        if not m:
            return {"engine": "none", "items": []}
        raw_items = json.loads(m.group(0))
        if not isinstance(raw_items, list):
            return {"engine": "none", "items": []}

        by_barcode = {it["barcode"]: it for it in catalog if it.get("barcode")}
        parsed: list[dict[str, Any]] = []
        for entry in raw_items:
            if not isinstance(entry, dict):
                continue
            name = str(entry.get("name", "")).strip()
            if not name:
                continue
            bc = re.sub(r"\D", "", str(entry.get("barcode", "") or ""))
            if len(bc) < 6 or len(bc) > 14:
                bc = ""
            try:
                qty = max(1, min(int(entry.get("quantity", 1)), 99))
            except (TypeError, ValueError):
                qty = 1
            matched = by_barcode.get(bc) if bc else None
            conf = 1.0 if matched else 0.0
            if not matched:
                matched, conf = match_catalog(name, catalog)
            parsed.append(
                {
                    "name": matched["name"] if matched else name,
                    "quantity": qty,
                    "barcode": bc,
                    "matched_item_id": matched["id"] if matched else None,
                    "matched_item_name": matched["name"] if matched else None,
                    "confidence": conf,
                }
            )
        return {"engine": "llm-text", "items": parsed}
    except Exception:
        return {"engine": "none", "items": []}


def parse_receipt_image(image_bytes: bytes, catalog: list[dict[str, Any]]) -> dict[str, Any]:
    try:
        vision_res = parse_with_vision_llm(image_bytes, catalog)
        if vision_res is not None:
            return vision_res
    except Exception:
        pass

    img = preprocess_image(image_bytes)
    raw_text = run_tesseract(img)
    parsed = parse_receipt_text(raw_text, catalog)
    return {"engine": "tesseract", "raw_text": raw_text, "items": parsed}
