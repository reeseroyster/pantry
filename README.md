<p align="center">
  <img src="docs/banner.svg" alt="Pantry: Self-hosted household inventory and shopping list" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/reeseroyster/pantry/releases/latest">
    <img src="https://img.shields.io/badge/Android-Download_APK-34d399?style=for-the-badge&logo=android&logoColor=062117" alt="Download Android APK" />
  </a>
  <img src="https://img.shields.io/badge/License-MIT-60a5fa?style=for-the-badge" alt="MIT License" />
  <img src="https://img.shields.io/badge/Self--Hosted-SQLite_+_FastAPI-1f2630?style=for-the-badge" alt="Self-Hosted" />
</p>

Self-hosted household inventory and shopping list app. Track groceries and toiletries, mark items out when you finish them, and restock by barcode or receipt scan. Runs on your own server or offline on a phone, with live family sync and no external services.

## Screenshots

| Inventory (Desktop) | Shopping List (Desktop) |
| :---: | :---: |
| ![Inventory](docs/screenshots/inventory.png) | ![Shopping List](docs/screenshots/shopping.png) |

| Inventory (Mobile) | Shopping List (Mobile) | Barcode & Receipt Scanner |
| :---: | :---: | :---: |
| <img src="docs/screenshots/mobile-inventory.png" width="230" alt="Mobile Inventory" /> | <img src="docs/screenshots/mobile-shopping.png" width="230" alt="Mobile Shopping List" /> | ![Scanner](docs/screenshots/scan.png) |

## How it works

- **Inventory to shopping list**: Every item has a current quantity and a minimum threshold (default `1`). Tap `-` or **Out** when you use something up. When stock drops below the threshold, the item moves onto the shopping list automatically with the needed quantity.
- **Shopping cart**: Tap items as you put them in your cart, then hit **Finish Trip & Restock** to add them back into inventory and clear the list.
- **Barcode scanning**: Uses your phone camera (`html5-qrcode`, bundled locally) in three modes: add to cart, restock `+1`, or mark used `-1`. Scanning an unknown barcode opens a save form once and matches it automatically afterward.
- **Receipt batch scan**: Snap or upload a receipt photo. Local Tesseract OCR extracts the line items, fuzzy-matches them against your catalog, and shows a review checklist before restocking the batch.
- **Family sharing**: Create household logins with plain usernames (no email required) or generate a 7-day invite link. Updates sync live across connected devices over Server-Sent Events.
- **Mobile modes**: The Android and iOS apps can connect to any self-hosted Pantry server or run completely offline on the phone.

## Run the server

### Python

Requires Python 3.11+ and `tesseract` (optional, only needed for receipt OCR).

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
uvicorn app:app --host 0.0.0.0 --port 8080
```

Open `http://localhost:8080` to create your household admin account.

Environment variables:
- `PANTRY_DATA`: SQLite database directory (default `~/.local/share/pantry`)
- `PANTRY_APP_NAME`: Optional title override (default `Pantry`)

Note: Phone camera barcode scanning in a browser requires HTTPS (for example via a reverse proxy, Tailscale Serve/Funnel, or Cloudflare Tunnel).

### Docker / Podman

```bash
docker build -t pantry .
docker run -d --name pantry -p 8080:8080 -v pantry_data:/data pantry
```

## Mobile apps

### Android

Download the prebuilt APK from [Releases](https://github.com/reeseroyster/pantry/releases/latest), or build from source (requires JDK 17+ and Android SDK):

```bash
cd mobile/android
./gradlew :app:assembleDebug
```

The APK lands at `mobile/android/app/build/outputs/apk/debug/app-debug.apk`.

### iOS

Located in `mobile/ios/` as a SwiftUI `WKWebView` package (`Package.swift` + `xtool.yml`).

```bash
./mobile/ios/sync-assets.sh
```

Build with Xcode on macOS or [omarchy-apple-dev](https://github.com/joshuaswarren/omarchy-apple-dev) / `xtool` on Linux.

## License

MIT
