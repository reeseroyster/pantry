<p align="center">
  <img src="docs/banner.svg" alt="Pantry: Self-hosted household inventory and shopping list" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/reeseroyster/pantry/releases/latest/download/pantry-android.apk">
    <img src="https://img.shields.io/badge/Android-Download_APK-34d399?style=for-the-badge&logo=android&logoColor=062117" alt="Download Android APK" />
  </a>
  <a href="https://apps.obtainium.imranr.dev/redirect?r=obtainium://add/https://github.com/reeseroyster/pantry">
    <img src="https://img.shields.io/badge/Obtainium-Auto_Updates-8b5cf6?style=for-the-badge&logo=android&logoColor=ffffff" alt="Get it on Obtainium" />
  </a>
  <a href="https://github.com/reeseroyster/pantry/releases/latest">
    <img src="https://img.shields.io/badge/Linux-AppImage_%2F_DEB_%2F_RPM-f59e0b?style=for-the-badge&logo=linux&logoColor=062117" alt="Download for Linux" />
  </a>
  <a href="https://github.com/reeseroyster/pantry/releases/latest">
    <img src="https://img.shields.io/badge/macOS-Universal_DMG-e6edf3?style=for-the-badge&logo=apple&logoColor=0d1117" alt="Download for macOS" />
  </a>
  <a href="https://github.com/reeseroyster/pantry/releases/latest">
    <img src="https://img.shields.io/badge/Windows-EXE_%2F_MSI-60a5fa?style=for-the-badge&logo=windows&logoColor=062117" alt="Download for Windows" />
  </a>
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

- **Inventory to shopping list**: Every item tracks quantity and a minimum threshold (default `1`). Tap **Low** when something like a jug of milk is running low, or tap **Out** when it is gone. The Shopping tab splits items into **Out of Stock** on top and **Running Low** below, with dynamic filter chips and a `− N +` needed stepper.
- **Shopping cart**: Tap anywhere on a shopping card to check it into your cart, then hit **Finish Trip & Restock** in the floating bottom bar to add everything back into inventory.
- **Gestures & organization**: Long-press any item on Inventory or Shopping to enter Select Mode (`Select All`, `Delete`/`Remove`, and smooth drag-to-reorder). Swipe left on any card to delete or remove it. Tap the gear icon (`⚙`) to edit item settings.
- **Barcode scanning**: Android uses native CameraX + offline Google ML Kit for instant barcode scanning with Flash toggle. Browser/PWA uses local `html5-qrcode`.
- **Receipt Scan**: Snap or pick a receipt photo. On Android, offline ML Kit reads the receipt (including sideways or tilted photos), extracts printed UPC barcodes to match and learn items automatically, stops cleanly at totals, and opens a review checklist.
- **Family sharing**: Create household logins with plain usernames and strong passwords (10+ characters) or generate a 7-day invite link. Updates sync live over Server-Sent Events.
- **Mobile modes**: The Android and iOS apps connect to any self-hosted Pantry server or run completely offline on the phone.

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

## Desktop & mobile apps

### Desktop (Linux, Windows, macOS)

Download the prebuilt installer for Linux (`.AppImage`, `.deb`, `.rpm`), Windows (`.exe`, `.msi`), or macOS (`.dmg`) from [Releases](https://github.com/reeseroyster/pantry/releases/latest), or build from source with Rust + Node:

```bash
cd desktop
npm install
npx tauri build
```

### Android

Download `pantry-android.apk` from [Releases](https://github.com/reeseroyster/pantry/releases/latest), or track automatic updates with [Obtainium](https://github.com/ImranR98/Obtainium) by adding `https://github.com/reeseroyster/pantry`.

To build from source (requires JDK 17+ and Android SDK):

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
