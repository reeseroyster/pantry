import difflib
import io
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any

from PIL import Image, ImageEnhance, ImageOps

SKIP_PATTERNS = [
    re.compile(r"\b(sub\s*total|subtotal|total|tax|sales\s*tax|balance|change|cash|tender)\b", re.I),
    re.compile(r"\b(visa|mastercard|amex|discover|debit|credit|eft|chip|auth|approval|aid|tvr|tsi)\b", re.I),
    re.compile(r"\b(thank\s*you|welcome|store\s*#|cashier|register|terminal|trans|receipt|member|rewards|savings|you\s*saved)\b", re.I),
    re.compile(r"\b(return\s*policy|survey|www\.|http|\.com|tel:|phone|fax)\b", re.I),
    re.compile(r"^\s*[\d\s\-/:\.#*]+$"),
    re.compile(r"\d{1,2}/\d{1,2}/\d{2,4}"),
    re.compile(r"\d{1,2}:\d{2}\s*(am|pm)?", re.I),
    re.compile(r"x{4,}|\*{4,}", re.I),
]

PRICE_TAIL_RE = re.compile(r"^(.*?)\s+\$?\s*(-?\d+\.\d{2})\s*[A-Za-z]?\s*$")
QTY_PREFIX_RE = re.compile(r"^\s*(\d+)\s*(?:x|X|@|\*)\s+(.+)$")
QTY_AT_RE = re.compile(r"(\d+)\s*@\s*\$?\d+\.\d{2}")
LEADING_SKU_RE = re.compile(r"^\s*\d{4,14}\s+")


def preprocess_image(image_bytes: bytes) -> Image.Image:
    img = Image.open(io.BytesIO(image_bytes))
    img = ImageOps.exif_transpose(img)
    img = img.convert("L")
    w, h = img.size
    # Upscale narrow phone/cropped receipts so tesseract reads small thermal fonts cleanly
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
        if any(p.search(ln) for p in SKIP_PATTERNS):
            continue

        # Handle standalone "2 @ 3.49" line that applies to the previous or next item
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
                    # Discount / coupon line
                    continue
                price = price_val
            except ValueError:
                pass
        else:
            # Skip lines without a price unless they look like a clear item name with letters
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

    return items


def parse_receipt_image(image_bytes: bytes, catalog: list[dict[str, Any]]) -> dict[str, Any]:
    img = preprocess_image(image_bytes)
    raw_text = run_tesseract(img)
    parsed = parse_receipt_text(raw_text, catalog)
    return {"raw_text": raw_text, "items": parsed}
